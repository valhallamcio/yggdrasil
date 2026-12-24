import type { Request, Response } from 'express';
import { biforestingLinkManager } from '../../plugins/biforesting-link/link-manager.js';
import { encodeQuestDown, encodeChunksDown } from '../../plugins/biforesting-link/decoders.js';
import { resolvePolicy, setPolicy, maskForFeatures, featureNamesForMask, normalizeFixIds, inheritedKey } from '../../plugins/biforesting-link/policy-store.js';
import { opDispatcher, opsStore, compoundOps, fanOutOpUpdate } from '../../plugins/biforesting-link/ops-runtime.js';
import { COMPOUND_TYPES } from '../../plugins/biforesting-link/compound-ops.js';
import { latestSnapshot, listSnapshots, getSnapshot } from '../../plugins/biforesting-link/inv-store.js';
import { uuidsWithName } from '../../plugins/biforesting-link/player-names.js';
import { searchQuests, questRegistryInfo } from '../../plugins/biforesting-link/quest-registry-store.js';
import { searchItems, itemRegistryInfo } from '../../plugins/biforesting-link/item-registry-store.js';
import { savePackLang } from '../../plugins/biforesting-link/pack-lang-store.js';
import { saveIcons, getIcon, iconInfo } from '../../plugins/biforesting-link/icon-store.js';
import { latestStored, rawHistory, hourlyHistory } from '../../plugins/biforesting-link/metrics-history.js';
import { serverResolver } from '../../plugins/biforesting-link/server-resolver.js';
import { NotFoundError, ValidationError } from '../../shared/errors/index.js';
import { catalogEntry, dryRunConfirmError, OPS_CATALOG } from './ops-catalog.js';
import { restoreTarget } from './restore-target.js';
import { settlePreApplySnapshot } from './settle-snapshot.js';
import { assertFeatureGranted, assertOneInstance, assertProfileBudget } from './profiles.controller.js';
import { PROFILE_FETCH_EXEC_TIMEOUT_MS, profileCaptureExecTimeoutMs } from './profile-budget.js';
import type { OpTarget } from '../../plugins/biforesting-link/types.js';
import type { LinkServerParams, PolicyPutBody, QuestDownBody, ChunksDownBody, OpCreateBody, OpIdParams, OpListQuery, MetricsHistoryQuery, PlayerInvParams, SnapshotIdParams, QuestSearchQuery, ItemSearchQuery, PackParams, PackIconParams, PackLangBody, IconsUploadBody } from './biforesting.schema.js';

const QUEST_CHANNEL = 'biforesting:quest';
const CHUNKS_CHANNEL = 'biforesting:chunks';


export class BiforestingController {
  /** Observability: snapshot of all live link sessions. */
  getLink = (_req: Request, res: Response): void => {
    res.json({ data: biforestingLinkManager.getSnapshot() });
  };

  /** Observability: one session by server identifier. */
  getLinkOne = (req: Request, res: Response): void => {
    const { server } = req.params as unknown as LinkServerParams;
    const session = biforestingLinkManager.getSessionSnapshot(server);
    if (!session) throw new NotFoundError('Link session', server);
    res.json({ data: session });
  };

  /**
   * The player's inventory NOW when the backend is linked (inspect_inventory op, ~8 s
   * long-poll), else the newest stored snapshot marked {@code stale:true}. Transparent to the
   * caller. No online/offline mode flag (plan D6 spirit). Linked means a session takes ops: a
   * stopping server answers from the snapshot at once and leaves no op behind.
   */
  getPlayerInventory = async (req: Request, res: Response): Promise<void> => {
    const { server, player } = req.params as unknown as PlayerInvParams;
    const identity = await serverResolver.resolve(server);
    if (!identity.resolved) {
      throw new ValidationError(`Unknown server '${server}'`);
    }
    assertOneInstance(identity, server);
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(player);
    const target = isUuid ? { uuid: player } : { name: player };

    if (biforestingLinkManager.opSessionFor(identity.instanceKey)) {
      const { op } = await opsStore.create({
        instanceKey: identity.instanceKey,
        serverTag: identity.tag,
        type: 'inspect_inventory',
        params: {},
        target,
        createdBy: 'api:inventory',
      });
      await opDispatcher.onOpCreated(op);
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const doc = await opsStore.get(op._id);
        if (!doc) break;
        if (doc.state === 'completed') {
          const result = doc.result as { data?: unknown } | null;
          res.json({ data: { instanceKey: identity.instanceKey, source: 'live', stale: false, inventory: result?.data ?? null } });
          return;
        }
        if (doc.state === 'waiting_player') {
          await opsStore.cancel(op._id, 'api:inventory snapshot-fallback');
          break;
        }
        if (doc.state === 'failed' || doc.state === 'expired' || doc.state === 'cancelled') {
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    const snap = await latestSnapshot(identity.instanceKey, player);
    if (!snap) throw new NotFoundError('Inventory', `${player} on ${identity.instanceKey}`);
    res.json({ data: { instanceKey: identity.instanceKey, source: 'snapshot', stale: true, snapshot: snap } });
  };

  /** Newest-first snapshot headers for a player (no NBT blobs). */
  listPlayerSnapshots = async (req: Request, res: Response): Promise<void> => {
    const { server, player } = req.params as unknown as PlayerInvParams;
    const identity = await serverResolver.resolve(server);
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(player);
    let uuid = player;
    if (!isUuid) {
      const newest = await latestSnapshot(identity.instanceKey, player);
      if (!newest) throw new NotFoundError('Snapshots', `${player} on ${identity.instanceKey}`);
      uuid = newest.uuid;
    }
    const snapshots = await listSnapshots(identity.instanceKey, uuid);
    res.json({ data: { instanceKey: identity.instanceKey, uuid, count: snapshots.length, snapshots } });
  };

  /** One snapshot incl. the full-fidelity NBT gz blob (base64) — display uses `items`, restore uses `gz`. */
  getInventorySnapshot = async (req: Request, res: Response): Promise<void> => {
    const { id } = req.params as unknown as SnapshotIdParams;
    const snap = await getSnapshot(id);
    if (!snap) throw new NotFoundError('Snapshot', id);
    const { gz, ...rest } = snap;
    res.json({ data: { ...rest, gzBase64: binaryToBuffer(gz)?.toString('base64') ?? null } });
  };

  /**
   * Quest registry search (phase 6) — the "I don't know the quest ID" endpoint. Exact-id hit
   * wins, then $text relevance, then substring fallback; no `search` lists in chapter order.
   */
  searchQuests = async (req: Request, res: Response): Promise<void> => {
    const { server } = req.params as unknown as LinkServerParams;
    const { search, limit } = req.query as unknown as QuestSearchQuery;
    const identity = await serverResolver.resolve(server);
    if (!identity.resolved) {
      throw new ValidationError(`Unknown server '${server}'`);
    }
    const info = await questRegistryInfo(identity.instanceKey);
    const quests = await searchQuests(identity.instanceKey, search, limit);
    res.json({
      data: {
        instanceKey: identity.instanceKey,
        source: info.source,
        registryCount: info.count,
        dumpedAt: info.dumpedAt,
        count: quests.length,
        quests,
      },
    });
  };

  /**
   * Item registry search (phase 8) — feeds VU's /give-item autocomplete. Exact-id hit wins, then
   * a `mod:` prefix lists a mod's items, then $text relevance, then substring; no `search` lists
   * id-sorted. `complete:false` on the meta = a best-effort (1.7.10) list, not exhaustive.
   */
  searchItems = async (req: Request, res: Response): Promise<void> => {
    const { server } = req.params as unknown as LinkServerParams;
    const { search, limit } = req.query as unknown as ItemSearchQuery;
    const identity = await serverResolver.resolve(server);
    if (!identity.resolved) {
      throw new ValidationError(`Unknown server '${server}'`);
    }
    const info = await itemRegistryInfo(identity.instanceKey);
    const items = await searchItems(identity.instanceKey, search, limit);
    res.json({
      data: {
        instanceKey: identity.instanceKey,
        source: info.source,
        registryCount: info.count,
        dumpedAt: info.dumpedAt,
        count: items.length,
        items,
      },
    });
  };

  /**
   * Upload a pack's `en_us` lang map (phase 8, R2). Resolves lang-key quest/item titles at the
   * NEXT dump — after uploading, re-trigger `pull_item_registry`/`pull_quest_registry` (or wait
   * for the grant-time re-dump) so search picks up the real words. Keyed by pack (== server tag).
   */
  putPackLang = async (req: Request, res: Response): Promise<void> => {
    const { pack } = req.params as unknown as PackParams;
    const { lang } = req.body as PackLangBody;
    const count = await savePackLang(pack, lang);

    // Lang resolution happens at INGEST, so an already-dumped registry keeps raw keys until a
    // re-dump — silently. Two guards: warn when the pack tag matches no known server (typo'd
    // uploads used to vanish into a never-read doc), and auto-enqueue registry pulls on every
    // live-linked instance of this pack so search refreshes without a manual step.
    const knownTag = (await serverResolver.resolve(pack)).resolved;
    const live = biforestingLinkManager
      .getSnapshot()
      .sessions.filter((s) => s.identity?.tag === pack)
      .map((s) => s.identity!);
    const refreshedInstances: string[] = [];
    for (const identity of live) {
      if (refreshedInstances.includes(identity.instanceKey)) continue;
      for (const type of ['pull_item_registry', 'pull_quest_registry'] as const) {
        const { op } = await opsStore.create({
          instanceKey: identity.instanceKey,
          serverTag: identity.tag,
          type,
          params: {},
          target: null,
          createdBy: 'auto:lang-refresh',
        });
        void opDispatcher.onOpCreated(op);
      }
      refreshedInstances.push(identity.instanceKey);
    }
    res.json({
      data: {
        pack,
        entries: count,
        knownTag,
        refreshedInstances,
        reDumpRequired: refreshedInstances.length === 0,
        ...(knownTag ? {} : { warning: `no known server has tag '${pack}' — lang is stored but will never apply until one does` }),
      },
    });
  };

  /** Upload a batch of item-icon PNGs for a pack (auditable; sha-deduped in GridFS). */
  postPackIcons = async (req: Request, res: Response): Promise<void> => {
    const { pack } = req.params as unknown as PackParams;
    const { icons } = req.body as IconsUploadBody;
    const uploads = icons.map((i) => ({ id: i.id, png: Buffer.from(i.pngBase64, 'base64') }));
    const result = await saveIcons(pack, uploads);
    res.json({ data: { pack, ...result } });
  };

  /** Coverage summary for a pack's icons. */
  getPackIconInfo = async (req: Request, res: Response): Promise<void> => {
    const { pack } = req.params as unknown as PackParams;
    res.json({ data: { pack, ...(await iconInfo(pack)) } });
  };

  /** Serve one item icon PNG (pack + id). 404 when unmapped. */
  getPackIcon = async (req: Request, res: Response): Promise<void> => {
    const { pack, id } = req.params as unknown as PackIconParams;
    const png = await getIcon(pack, id);
    if (!png) throw new NotFoundError('Icon', `${pack}/${id}`);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(png);
  };

  /** Metrics v2: the live session's last sample, else the newest stored raw sample. */
  getMetricsLatest = async (req: Request, res: Response): Promise<void> => {
    const { server } = req.params as unknown as LinkServerParams;
    const identity = await serverResolver.resolve(server);
    const session = biforestingLinkManager.getSessionByServer(server);
    if (session?.metrics) {
      res.json({
        data: { instanceKey: identity.instanceKey, source: 'live', at: new Date().toISOString(), metrics: session.metrics },
      });
      return;
    }
    const stored = await latestStored(identity.instanceKey);
    if (!stored) throw new NotFoundError('Metrics', identity.instanceKey);
    res.json({
      data: { instanceKey: identity.instanceKey, source: 'stored', at: stored.at.toISOString(), metrics: stored.metrics },
    });
  };

  /** Metrics v2 history: raw (72 h TTL) or hourly downsample (30 d TTL). */
  getMetricsHistory = async (req: Request, res: Response): Promise<void> => {
    const { server } = req.params as unknown as LinkServerParams;
    const query = req.query as unknown as MetricsHistoryQuery;
    const identity = await serverResolver.resolve(server);
    if (query.res === 'hourly') {
      const points = await hourlyHistory(identity.instanceKey, query.sinceHours ?? 168);
      res.json({ data: { instanceKey: identity.instanceKey, res: 'hourly', count: points.length, points } });
      return;
    }
    const points = await rawHistory(identity.instanceKey, query.sinceHours ?? 6);
    res.json({ data: { instanceKey: identity.instanceKey, res: 'raw', count: points.length, points } });
  };

  /**
   * The link policy a server runs (ZERO for unknown — features default off). `inheritedFrom`
   * names the tag doc when a `tag:serverId` key has no doc of its own.
   */
  getPolicy = async (req: Request, res: Response): Promise<void> => {
    const { server } = req.params as unknown as LinkServerParams;
    const identity = await serverResolver.resolve(server);
    const { policy, sourceKey } = await resolvePolicy(identity.instanceKey);
    res.json({
      data: {
        instanceKey: identity.instanceKey,
        resolved: identity.resolved,
        inheritedFrom: sourceKey !== null && sourceKey !== identity.instanceKey ? sourceKey : null,
        ...policy,
        features: featureNamesForMask(policy.enabledFeatures),
        liveSession: !!biforestingLinkManager.getSessionByServer(server),
      },
    });
  };

  /**
   * Upsert the link policy and, when the backend has a live session, re-send reg_ack so the
   * change applies IMMEDIATELY (per-server kill switch / grant without redeploy or reconnect).
   */
  putPolicy = async (req: Request, res: Response): Promise<void> => {
    const { server } = req.params as unknown as LinkServerParams;
    const body = req.body as PolicyPutBody;

    const identity = await serverResolver.resolve(server);
    if (!identity.resolved) {
      throw new ValidationError(`Unknown server '${server}' — policy must target a resolvable server`);
    }

    const fields: {
      enabledFeatures?: number;
      metricsHz?: number;
      questHz?: number;
      chunkHz?: number;
      enabledFixes?: string[];
    } = {};
    if (body.features !== undefined) fields.enabledFeatures = maskForFeatures(body.features);
    if (body.enabledFeatures !== undefined) fields.enabledFeatures = body.enabledFeatures;
    if (body.metricsHz !== undefined) fields.metricsHz = body.metricsHz;
    if (body.questHz !== undefined) fields.questHz = body.questHz;
    if (body.chunkHz !== undefined) fields.chunkHz = body.chunkHz;
    if (body.enabledFixes !== undefined) fields.enabledFixes = normalizeFixIds(body.enabledFixes);
    if (Object.keys(fields).length === 0) throw new ValidationError('No policy fields to update');

    const actor = (req.headers['x-actor'] as string | undefined) ?? 'api';
    const doc = await setPolicy(identity.instanceKey, fields, actor);
    const reAcked = await biforestingLinkManager.resendRegAck(server);
    // A tag doc also feeds every sibling key that has no doc of its own.
    const reAckedInheriting =
      inheritedKey(identity.instanceKey) === null
        ? await biforestingLinkManager.resendRegAckInheriting(identity.instanceKey)
        : 0;
    res.json({
      data: {
        instanceKey: identity.instanceKey,
        enabledFeatures: doc.enabledFeatures,
        features: featureNamesForMask(doc.enabledFeatures),
        metricsHz: doc.metricsHz,
        questHz: doc.questHz,
        chunkHz: doc.chunkHz,
        enabledFixes: doc.enabledFixes ?? [],
        reAcked,
        reAckedInheriting,
      },
    });
  };

  // ── Durable ops ─────────────────────────────────────────────────────────────

  /**
   * Create a durable op for a backend. Validated against the ops catalog; an `idempotencyKey`
   * replay returns the existing op (201 only for a fresh insert). Dispatches immediately when the
   * backend has a live link; otherwise the op waits durably for link-up.
   */
  createOp = async (req: Request, res: Response): Promise<void> => {
    const { server } = req.params as unknown as LinkServerParams;
    const body = req.body as OpCreateBody;

    const entry = catalogEntry(body.type);
    if (!entry) {
      throw new ValidationError(`Unknown op type '${body.type}' — known: ${Object.keys(OPS_CATALOG).join(', ')}`);
    }
    if (entry.internal) {
      throw new ValidationError(`'${body.type}' is created only by the player sync runner. Use /v1/biforesting/sync.`);
    }
    const parsed = entry.params.safeParse(body.params);
    if (!parsed.success) {
      throw new ValidationError(`Invalid params for '${body.type}': ${parsed.error.issues.map((i) => i.message).join('; ')}`);
    }
    if (!entry.serverGlobal && !body.target) {
      throw new ValidationError(`Op type '${body.type}' requires a target player`);
    }

    const identity = await serverResolver.resolve(server);
    if (!identity.resolved) {
      throw new ValidationError(`Unknown server '${server}' — ops must target a resolvable server`);
    }
    assertOneInstance(identity, server);

    // Dangerous-op guard: creating a requiresConfirm type demands an explicit flags.confirm —
    // the server-side half of the Discord confirmation flow. A raw REST caller with an API key
    // can no longer fire quest_reset/team_reset/inventory_clear/account_reset by accident.
    if (entry.requiresConfirm && body.flags?.confirm !== true) {
      throw new ValidationError(
        `'${body.type}' is a ${entry.risk} op — pass flags.confirm: true to create it (after your own confirmation step)`,
      );
    }

    if (entry.requiresFeature) {
      // A key that already has an op replays it below, even when the bit is gone now. So this
      // refusal proves no op exists under the key, and a caller may read it as "never ran".
      const replays = body.idempotencyKey ? (await opsStore.getByIdempotencyKey(body.idempotencyKey)) !== null : false;
      if (!replays) await assertFeatureGranted(identity.instanceKey, entry.requiresFeature, server);
    }
    // Profiler captures: the tier B budget holds here too, so this path is no bypass.
    let execTimeoutMs = body.execTimeoutMs;
    if (body.type === 'profile_capture') {
      const capture = parsed.data as { seconds: number; level: string };
      await assertProfileBudget(identity.instanceKey, capture, body.flags?.confirm === true);
      execTimeoutMs ??= profileCaptureExecTimeoutMs(capture.seconds);
    } else if (body.type === 'profile_fetch') {
      execTimeoutMs ??= PROFILE_FETCH_EXEC_TIMEOUT_MS;
    }

    const target =
      body.type === 'restore_inventory' && body.target
        ? await this.restoreInventoryTarget(identity.instanceKey, String(body.params['snapshotId']), body.target, body)
        : (body.target ?? null);

    // Destructive-apply guard (phase 5): a non-dry-run of a requiresDryRunConfirm type must
    // reference a FRESH completed dry-run of the same type+target on the same instance.
    if (entry.requiresDryRunConfirm && !body.flags?.dryRun) {
      if (!body.confirmedFromDryRun) {
        throw new ValidationError(`'${body.type}' apply requires confirmedFromDryRun (id of a completed dry-run)`);
      }
      const dry = await opsStore.get(body.confirmedFromDryRun);
      const reason = dryRunConfirmError(dry, {
        type: body.type,
        instanceKey: identity.instanceKey,
        target,
      });
      if (reason) {
        throw new ValidationError(`confirmedFromDryRun rejected: ${reason}`);
      }
    }

    // Auto-prepended pre-apply snapshot (best-effort restore point, plan D12) — for dry-run-
    // confirmed applies AND autoSnapshot types (standalone inventory_clear). Compound children
    // never pass through here (account_reset's chain snapshots as child 0), so no double-snapshot.
    if ((entry.requiresDryRunConfirm || entry.autoSnapshot) && !body.flags?.dryRun && target) {
      const { op: snap } = await opsStore.create({
        instanceKey: identity.instanceKey,
        serverTag: identity.tag,
        type: 'inspect_inventory',
        params: {},
        target,
        createdBy: 'auto:pre-apply-snapshot',
      });
      // Must SETTLE before the apply is created, not just be dispatched. On the mod's offline
      // path the snapshot and the apply both claim OfflineEditGuard for the same uuid, so a
      // concurrent dispatch made the apply lose a ~6 ms race and fail with "another offline
      // edit is running" — intermittently, which is why tests never caught it (found on the
      // mce2 canary 2026-08-01). Best-effort: a failed or slow snapshot must not block the
      // apply, so we proceed once it leaves flight or the budget expires.
      await opDispatcher.onOpCreated(snap);
      await settlePreApplySnapshot(snap._id, opsStore);
    }

    const compound = body.type in COMPOUND_TYPES;
    const createdBy = (req.headers['x-actor'] as string | undefined) ?? 'api';
    const { op, replayed } = await opsStore.create({
      instanceKey: identity.instanceKey,
      serverTag: identity.tag,
      type: body.type,
      params: parsed.data as Record<string, unknown>,
      target,
      flags: { ...(body.flags ?? {}), ...(compound ? { compound: true } : {}) },
      ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}),
      notBefore: body.notBefore ?? null,
      ...(body.expiresInMs !== undefined ? { expiresInMs: body.expiresInMs } : {}),
      ...(body.maxAttempts !== undefined ? { maxAttempts: body.maxAttempts } : {}),
      ...(body.dispatchTimeoutMs !== undefined ? { dispatchTimeoutMs: body.dispatchTimeoutMs } : {}),
      ...(execTimeoutMs !== undefined ? { execTimeoutMs } : {}),
      createdBy,
    });

    if (!replayed) {
      if (compound) {
        await compoundOps.expand(op); // parent never wire-dispatches; child 0 carries the work
      } else {
        await opDispatcher.onOpCreated(op);
      }
    }
    const current = (await opsStore.get(op._id)) ?? op;
    res.status(replayed ? 200 : 201).json({ data: { op: current, replayed } });
  };

  /**
   * The target a `restore_inventory` is stored with: always with a uuid, see {@link restoreTarget}.
   * A key that already has an op replays that op, so its target stands, also when the snapshot is
   * gone by now.
   */
  private async restoreInventoryTarget(
    instanceKey: string,
    snapshotId: string,
    target: OpTarget,
    { idempotencyKey, flags }: Pick<OpCreateBody, 'idempotencyKey' | 'flags'>,
  ): Promise<OpTarget | null> {
    const existing = idempotencyKey ? await opsStore.getByIdempotencyKey(idempotencyKey) : null;
    if (existing) return existing.target;
    const snap = await getSnapshot(snapshotId);
    if (!snap) throw new ValidationError(`snapshot ${snapshotId} not found (ring may have rolled over)`);
    if (snap.instanceKey !== instanceKey) {
      throw new ValidationError(`snapshot ${snapshotId} belongs to ${snap.instanceKey}, not ${instanceKey}`);
    }
    const holders = target.uuid || !target.name ? [] : await uuidsWithName(target.name);
    const resolved = restoreTarget({ id: snapshotId, uuid: snap.uuid, name: snap.name }, target, holders, flags?.snapshotOwner);
    if ('error' in resolved) throw new ValidationError(resolved.error);
    return resolved.target;
  }

  /** Resume a FAILED compound parent from its checkpoint (fresh child for the first incomplete step). */
  resumeOp = async (req: Request, res: Response): Promise<void> => {
    const { opId } = req.params as unknown as OpIdParams;
    const existing = await opsStore.get(opId);
    if (!existing) throw new NotFoundError('Op', opId);
    const resumed = await compoundOps.resume(opId);
    if (!resumed) {
      throw new ValidationError(`Op ${opId} is not a resumable compound op (state '${existing.state}', compound=${existing.flags?.compound === true})`);
    }
    res.json({ data: resumed });
  };

  getOp = async (req: Request, res: Response): Promise<void> => {
    const { opId } = req.params as unknown as OpIdParams;
    const op = await opsStore.get(opId);
    if (!op) throw new NotFoundError('Op', opId);
    res.json({ data: op });
  };

  listOps = async (req: Request, res: Response): Promise<void> => {
    const { server } = req.params as unknown as LinkServerParams;
    const query = req.query as unknown as OpListQuery;
    const identity = await serverResolver.resolve(server);
    const ops = await opsStore.list(
      { instanceKey: identity.instanceKey, ...(query.state ? { state: query.state } : {}), ...(query.type ? { type: query.type } : {}) },
      query.limit,
    );
    res.json({ data: { instanceKey: identity.instanceKey, ops, count: ops.length } });
  };

  cancelOp = async (req: Request, res: Response): Promise<void> => {
    const { opId } = req.params as unknown as OpIdParams;
    const existing = await opsStore.get(opId);
    if (!existing) throw new NotFoundError('Op', opId);
    const by = (req.headers['x-actor'] as string | undefined) ?? 'api';
    const cancelled = await opsStore.cancel(opId, by);
    if (!cancelled) {
      throw new ValidationError(`Op ${opId} is '${existing.state}' — only pending/dispatched/waiting_player ops can be cancelled`);
    }
    // REST cancel bypasses the dispatcher's update hook — checkpoint the compound parent here
    // (found live: cancelling a parked child left the parent pending forever). The sync runner
    // gets the update the same way.
    await fanOutOpUpdate(cancelled);
    res.json({ data: cancelled });
  };

  /** The op catalog (types, param shapes are internal — expose names, risk, target requirement). */
  getOpsCatalog = (_req: Request, res: Response): void => {
    res.json({
      data: Object.entries(OPS_CATALOG).map(([type, e]) => ({
        type,
        serverGlobal: e.serverGlobal,
        risk: e.risk,
        ...(e.requiresFeature ? { requiresFeature: e.requiresFeature } : {}),
        ...(e.internal ? { internal: true } : {}),
        description: e.description,
      })),
    });
  };

  /**
   * DOWN: push authoritative quest progress (full replace per team). Guarded — the mod runs no
   * DataFixerUpper and Node has none, so we only push when every team's dataVersion matches the
   * instance's last-seen UP dataVersion. Caller must DFU the SNBT to that version first.
   */
  pushQuest = (req: Request, res: Response): void => {
    const { server } = req.params as unknown as LinkServerParams;
    const { teams } = req.body as QuestDownBody;

    const target = biforestingLinkManager.getLastDataVersion(server);
    if (target === null) {
      throw new ValidationError(
        'Cannot push quest: no quest dataVersion observed from this server yet (needed to verify SNBT compatibility — Yggdrasil cannot DataFix in Node)',
      );
    }
    const mismatch = teams.find((t) => t.dataVersion !== target);
    if (mismatch) {
      throw new ValidationError(
        `Cannot push quest: team ${mismatch.teamId} dataVersion ${mismatch.dataVersion} != server dataVersion ${target}. DFU the SNBT to ${target} before pushing.`,
      );
    }

    const sent = biforestingLinkManager.sendDown(server, QUEST_CHANNEL, encodeQuestDown(teams));
    if (!sent) throw new NotFoundError('Live link session', server);
    res.json({ data: { sent: true, channel: QUEST_CHANNEL, teams: teams.length, dataVersion: target } });
  };

  /** DOWN: push a desired land-claim set per team (reconcile-to-desired, idempotent). */
  pushChunks = (req: Request, res: Response): void => {
    const { server } = req.params as unknown as LinkServerParams;
    const { teams } = req.body as ChunksDownBody;

    const sent = biforestingLinkManager.sendDown(server, CHUNKS_CHANNEL, encodeChunksDown(teams));
    if (!sent) throw new NotFoundError('Live link session', server);
    const claims = teams.reduce((n, t) => n + t.claims.length, 0);
    res.json({ data: { sent: true, channel: CHUNKS_CHANNEL, teams: teams.length, claims } });
  };
}

/**
 * Exact bytes out of a stored blob regardless of what the driver hands back. A mongo `Binary`'s
 * `.buffer` is an exact-length Uint8Array, but a Node `Buffer`'s `.buffer` is its POOLED
 * ArrayBuffer — `Buffer.from(gz.buffer)` on one of those serialized the whole allocation pool,
 * not the blob.
 */
export function binaryToBuffer(v: unknown): Buffer | null {
  if (v == null) return null;
  if (Buffer.isBuffer(v)) return v;
  const inner = (v as { buffer?: unknown }).buffer;
  if (inner instanceof Uint8Array) return Buffer.from(inner);
  if (inner instanceof ArrayBuffer) return Buffer.from(new Uint8Array(inner));
  return null;
}
