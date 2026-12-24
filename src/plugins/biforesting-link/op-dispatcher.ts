import { eventBus } from '../../core/event-bus/index.js';
import { logger } from '../../core/logger/index.js';
import { encodeJsonPayload, encodeJsonPayloadWithBlob } from './decoders.js';
import { catalogEntry } from '../../domains/biforesting/ops-catalog.js';
import { getSnapshot } from './inv-store.js';
import { getPolicy, FEATURE_BITS } from './policy-store.js';
import { issueUploadGrant, profileUploadUrl, UPLOAD_GRACE_MS } from './profile-store.js';
import { SERVER_STOPPING, type OpsStore } from './ops-store.js';
import type { SyncSnapshotDoc } from './sync-snapshot-store.js';
import type { OpDoc, OpResMsg, OpSession, OpTarget, PresenceMsg } from './types.js';

export const OP_CHANNEL = 'biforesting:op';
const CAP_OPS = FEATURE_BITS['ops']!;

/** The target the mod gets. The stored op keeps the name, see `targetById` in the catalog. */
function wireTarget(op: OpDoc): OpTarget | null {
  const uuid = op.target?.uuid;
  return uuid && catalogEntry(op.type)?.targetById ? { uuid: uuid.toLowerCase() } : op.target;
}

/**
 * The offline edit of the mod answers with the target as `player`, so with the uuid when the name
 * did not go out. Staff read the name of the op there.
 */
function withTargetName(op: OpDoc, result: unknown): unknown {
  const player = (result as { player?: unknown } | null | undefined)?.player;
  const { uuid, name } = op.target ?? {};
  if (!uuid || !name || typeof player !== 'string' || player.toLowerCase() !== uuid.toLowerCase()) return result ?? null;
  return { ...(result as object), player: name };
}

/** How the dispatcher reaches a live link session (implemented by the link manager). */
export interface OpSendPort {
  /**
   * The live, writable session of exactly this instanceKey that takes ops, or null. A tag never
   * matches. A session takes ops once its reg_ack granted them, and until it stops.
   */
  sessionFor(instanceKey: string): OpSession | null;
  /** True + written when that session still takes ops. */
  sendDown(sessionId: string, channel: string, payload: Buffer): boolean;
  /** instanceKeys of all live sessions that take ops (for the sweep). */
  liveInstanceKeys(): string[];
  /** The serverId the live session registered with. Profile upload URLs carry it. */
  linkServerIdFor?(instanceKey: string): string | null;
}

/** Where `sync_apply` and `quests_import_party` blobs come from (the player sync snapshot store). */
export interface SyncSnapshotSource {
  get(id: string): Promise<SyncSnapshotDoc | null>;
}

/**
 * Drives `biforesting_ops` through its state machine: dispatches pending ops DOWN live links,
 * applies `op_res` acks/results, parks/wakes `waiting_player` ops on presence, and runs the
 * recovery sweep (dispatch/exec timeouts, expiry). At-least-once by design — the mod's opId
 * journal makes re-dispatch safe.
 *
 * Every state change emits `biforesting.op.updated` on the event bus (WS broadcast + VU).
 */
export class OpDispatcher {
  private sweepTimer: NodeJS.Timeout | null = null;
  private onUpdated: ((op: OpDoc) => Promise<void>) | null = null;
  private syncSnapshots: SyncSnapshotSource | null = null;

  constructor(
    private readonly store: OpsStore,
    private readonly port: OpSendPort,
    private readonly sweepIntervalMs = 15_000,
  ) {}

  /** Compound orchestration hook — fired (fire-and-forget) on every emitted op update. */
  setUpdateHook(hook: (op: OpDoc) => Promise<void>): void {
    this.onUpdated = hook;
  }

  /** Wire the player sync snapshot store. Without it a `sync_apply` or `quests_import_party` fails at dispatch. */
  setSyncSnapshots(source: SyncSnapshotSource | null): void {
    this.syncSnapshots = source;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    await this.store.bootReset();
    this.sweepTimer = setInterval(() => {
      void this.sweep().catch((err) => logger.warn({ err }, 'biforesting-ops: sweep failed'));
    }, this.sweepIntervalMs);
    this.sweepTimer.unref();
  }

  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  // ── Dispatch ───────────────────────────────────────────────────────────────

  /**
   * Push every dispatchable pending op for an instance DOWN its live link. Gated on the stored
   * policy's `ops` bit — the named rollback lever: with the bit off, ops queue durably but are
   * NEVER dispatched (no redeploy needed to stop the flow).
   */
  async dispatchPendingFor(instanceKey: string): Promise<number> {
    if (!(await this.opsEnabled(instanceKey))) return 0;
    const ops = await this.store.findDispatchable(instanceKey);
    let sent = 0;
    for (const op of ops) {
      if (await this.dispatchOne(op)) sent++;
    }
    return sent;
  }

  private async opsEnabled(instanceKey: string): Promise<boolean> {
    const policy = await getPolicy(instanceKey);
    return (policy.enabledFeatures & CAP_OPS) !== 0;
  }

  /**
   * Dispatch a single op: pick the session, CAS pending→dispatched with that session's id and
   * bootNonce, then write to that session. With no usable session the op stays `pending`
   * untouched. If the write fails (link died or began to stop since the pick) the op is eagerly
   * rolled back to `pending`.
   * Left as `dispatched` it would ALSO miss the link-up redispatch (which only considers `pending`)
   * and sit until the sweep (observed live: op created while gtnh was down showed `dispatched`).
   */
  private async dispatchOne(op: OpDoc): Promise<boolean> {
    // Gate BEFORE the pending→dispatched CAS: with the ops bit off the op must stay `pending`
    // untouched (not burn attempts in a dispatch/timeout loop).
    const policy = await getPolicy(op.instanceKey);
    if ((policy.enabledFeatures & CAP_OPS) === 0) return false;
    // A per-type feature bit is a kill switch for that op type. A revoked bit fails the op, so a
    // later grant does not fire a stale request. Code `feature_off` tells callers the mod never saw it.
    const feature = catalogEntry(op.type)?.requiresFeature;
    if (feature && (policy.enabledFeatures & (FEATURE_BITS[feature] ?? 0)) === 0) {
      const error = `feature '${feature}' is not granted for ${op.instanceKey}`;
      const failed = await this.store.markFailed(op._id, error, { ok: false, error, code: 'feature_off' });
      if (failed) this.emitUpdated(failed);
      return false;
    }
    const session = this.port.sessionFor(op.instanceKey);
    if (!session) return false;
    const dispatched = await this.store.markDispatched(op._id, session);
    if (!dispatched) return false; // raced by cancel/expiry/another dispatch
    this.emitUpdated(dispatched);

    // restore_inventory carries only a snapshotId on the doc; the opaque gz blob is attached
    // HERE so the stored op stays small and a re-dispatch always re-reads the live snapshot.
    let params = dispatched.params;
    let target = wireTarget(dispatched);
    let blob: Buffer | null = null;
    if (dispatched.type === 'restore_inventory') {
      const hydrated = await this.hydrateRestore(dispatched);
      if (!hydrated) return false; // already marked failed with the reason
      params = hydrated.params;
      target = hydrated.target;
      blob = hydrated.blob;
    } else if (dispatched.type === 'sync_apply' || dispatched.type === 'quests_import_party') {
      const hydrated = await this.hydrateSyncBlob(dispatched);
      if (!hydrated) return false; // already marked failed with the reason
      params = hydrated.params;
      blob = hydrated.blob;
    } else if (dispatched.type === 'profile_capture' || dispatched.type === 'profile_fetch') {
      const hydrated = await this.hydrateProfileUpload(dispatched);
      if (!hydrated) return false; // already marked failed with the reason
      params = hydrated;
    }

    const wire = JSON.stringify({
      opId: dispatched._id,
      type: dispatched.type,
      params,
      target,
      flags: dispatched.flags,
      execTimeoutMs: dispatched.execTimeoutMs,
      expiresAt: dispatched.expiresAt.getTime(),
    });
    const payload = blob ? encodeJsonPayloadWithBlob(wire, blob) : encodeJsonPayload(wire);
    const ok = this.port.sendDown(session.sessionId, OP_CHANNEL, payload);
    if (!ok) {
      const requeued = await this.store.requeueUnwritable(dispatched._id);
      if (requeued) this.emitUpdated(requeued);
      logger.debug({ opId: op._id, instanceKey: op.instanceKey }, 'biforesting-ops: link gone mid-dispatch — eagerly requeued');
    }
    return ok;
  }

  /**
   * Attach the snapshot's opaque gz blob to a `restore_inventory` dispatch. The blob is NEVER
   * parsed here (same rule as ingest — restore tooling is mod-side); Node only base64s it.
   * Returns null after marking the op failed when the snapshot can't legitimately be applied.
   */
  private async hydrateRestore(op: OpDoc): Promise<{ params: Record<string, unknown>; target: OpTarget; blob: Buffer } | null> {
    const snapshotId = String(op.params['snapshotId'] ?? '');
    const fail = async (reason: string): Promise<null> => {
      const failed = await this.store.markFailed(op._id, reason);
      if (failed) this.emitUpdated(failed);
      logger.warn({ opId: op._id, snapshotId, reason }, 'biforesting-ops: restore_inventory rejected');
      return null;
    };

    const snap = await getSnapshot(snapshotId);
    if (!snap) return fail(`snapshot ${snapshotId} not found (ring may have rolled over)`);
    if (snap.instanceKey !== op.instanceKey) {
      return fail(`snapshot belongs to ${snap.instanceKey}, not ${op.instanceKey}`);
    }
    // Another player than the snapshot's only gets it when the caller named that one as its owner.
    // An op without a uuid was stored before createOp put it in: it goes to the snapshot's.
    const t = op.target;
    const owner = snap.uuid.toLowerCase();
    const uuid = t?.uuid?.toLowerCase();
    const matches = uuid ? uuid === owner || op.flags.snapshotOwner === owner : t?.name?.toLowerCase() === snap.name.toLowerCase();
    if (!matches) {
      return fail(`snapshot is ${snap.name}'s, but the op targets ${t?.uuid ?? t?.name ?? 'nobody'}`);
    }

    return {
      params: {
        ...op.params,
        dataVersion: snap.dataVersion,
        takenAt: snap.takenAt.getTime(),
        reason: snap.reason,
      },
      target: { uuid: uuid ?? owner },
      blob: Buffer.from(snap.gz.buffer),
    };
  }

  /**
   * Attaches a stored sync snapshot blob to the dispatch. The stored op names the snapshot by
   * `snapshotId`. The wire params drop it, and the gz bytes ride as the v2 blob. The mod checks the
   * sha256 and gunzips.
   * - `sync_apply` (player-sync spec 3.5): the release snapshot of the target player. The wire
   *   params are `{group, moveId, v, sha256, fp}`.
   * - `quests_import_party` (spec 10.8): the `party_export` snapshot of `sourceTeamId` from
   *   `sourceServerId`. The wire params are `{group, uuid, sha256, sourceServerId, sourceTeamId}`.
   * A snapshot that is gone or does not match fails the op with code `not_applied`, because the
   * mod never saw it.
   */
  private async hydrateSyncBlob(op: OpDoc): Promise<{ params: Record<string, unknown>; blob: Buffer } | null> {
    const { snapshotId, ...wire } = op.params as Record<string, unknown> & { snapshotId?: unknown };
    const fail = async (reason: string): Promise<null> => {
      const failed = await this.store.markFailed(op._id, reason, { ok: false, error: reason, code: 'not_applied' });
      if (failed) this.emitUpdated(failed);
      logger.warn({ opId: op._id, snapshotId, reason }, `biforesting-ops: ${op.type} rejected`);
      return null;
    };
    if (!this.syncSnapshots) return fail('the sync snapshot store is not wired');
    if (typeof snapshotId !== 'string') return fail(`${op.type} has no snapshotId`);
    const snap = await this.syncSnapshots.get(snapshotId);
    if (!snap) return fail(`sync snapshot ${snapshotId} not found`);
    if (snap.sha256 !== wire['sha256']) return fail(`sync snapshot ${snapshotId} has another sha256`);
    if (snap.group !== wire['group']) return fail(`sync snapshot ${snapshotId} belongs to group ${snap.group}`);
    if (op.type === 'quests_import_party') {
      if (snap.kind !== 'party_export') return fail(`sync snapshot ${snapshotId} is a ${snap.kind}, not a party_export`);
      const team = String(wire['sourceTeamId']).toLowerCase();
      if (snap.uuid !== team || snap.serverId !== wire['sourceServerId']) {
        return fail(`sync snapshot ${snapshotId} is not the export of team ${team} from ${String(wire['sourceServerId'])}`);
      }
    } else if (op.target?.uuid?.toLowerCase() !== snap.uuid) {
      return fail(`sync snapshot ${snapshotId} is not the target player's`);
    }
    return { params: wire, blob: Buffer.from(snap.gz.buffer.subarray(0, snap.gz.position)) };
  }

  /**
   * Adds the artifact upload grant to a `profile_capture` or `profile_fetch` dispatch. The token
   * stays out of the stored op, so GET /ops never shows it. It expires 30 min after the op's result
   * deadline. A fetch token is bound to the requested captureId from the start.
   */
  private async hydrateProfileUpload(op: OpDoc): Promise<Record<string, unknown> | null> {
    const serverId = this.port.linkServerIdFor?.(op.instanceKey) ?? op.instanceKey;
    const deadline = Date.now() + op.dispatchTimeoutMs + op.execTimeoutMs;
    const fetchId = op.type === 'profile_fetch' ? op.params['captureId'] : undefined;
    try {
      const grant = await issueUploadGrant({
        opId: op._id,
        instanceKey: op.instanceKey,
        serverId,
        expiresAt: new Date(deadline + UPLOAD_GRACE_MS),
        ...(typeof fetchId === 'string' ? { captureId: fetchId } : {}),
      });
      return { ...op.params, uploadToken: grant.token, uploadUrl: profileUploadUrl(serverId) };
    } catch (err) {
      logger.warn({ err, opId: op._id }, 'biforesting-ops: profile upload grant failed');
      const failed = await this.store.markFailed(op._id, 'could not issue the profile upload token');
      if (failed) this.emitUpdated(failed);
      return null;
    }
  }

  /** Called by the link manager when a resolved backend registers (link-up). */
  async onLinkUp(instanceKey: string): Promise<void> {
    const sent = await this.dispatchPendingFor(instanceKey);
    if (sent > 0) logger.info({ instanceKey, sent }, 'biforesting-ops: dispatched queued ops on link-up');
  }

  /** Called by the REST controller right after creating an op. */
  async onOpCreated(op: OpDoc): Promise<void> {
    this.emitUpdated(op);
    await this.dispatchOne(op);
  }

  // ── Inbound (link manager routes op_res / presence here) ───────────────────

  /** `from` is the link session the answer came on. Only a `deferred` answer reads it. */
  async onOpRes(instanceKey: string, msg: OpResMsg, from?: OpSession): Promise<void> {
    const op = await this.store.get(msg.opId);
    if (!op) {
      logger.warn({ opId: msg.opId, instanceKey }, 'biforesting-ops: op_res for unknown op');
      return;
    }
    if (op.instanceKey !== instanceKey) {
      logger.warn(
        { opId: msg.opId, opInstance: op.instanceKey, fromInstance: instanceKey },
        'biforesting-ops: op_res from the wrong backend — ignored',
      );
      return;
    }

    let updated: OpDoc | null = null;
    if (msg.phase === 'ack') {
      updated = await this.store.markAcked(msg.opId);
    } else if (msg.status === 'completed') {
      updated = await this.store.markCompleted(msg.opId, {
        ok: true,
        data: withTargetName(op, msg.result),
        ...(msg.durationMs !== undefined ? { durationMs: msg.durationMs } : {}),
      });
    } else if (msg.status === 'failed') {
      // A failed result can carry a body (sync_prepare/sync_release `blocked` lists). Keep it.
      updated = await this.store.markFailed(msg.opId, msg.error ?? 'backend reported failure', {
        ok: false,
        error: msg.error ?? 'backend reported failure',
        ...(msg.result !== undefined && msg.result !== null ? { data: msg.result } : {}),
        ...(msg.code !== undefined ? { code: msg.code } : {}),
        ...(msg.durationMs !== undefined ? { durationMs: msg.durationMs } : {}),
      });
    } else if (msg.status === 'waiting_player') {
      updated = await this.store.markWaitingPlayer(msg.opId);
    } else if (msg.status === 'deferred') {
      await this.onDeferred(op, msg, from);
      return;
    }
    if (updated) this.emitUpdated(updated);
  }

  /**
   * `deferred` with code `server_stopping`: the JVM behind `from` stops and did not run the op.
   * That covers an op it acked whose task never started. The link manager already marked that
   * session stopping, so the redispatch here skips it. It reaches a newer session of the instance
   * at once, else the op waits as `pending` for the next link-up.
   *
   * Only a dispatch that went to the same JVM goes back: the bootNonce of `from` must be the one
   * the dispatch stored. The answer may come on a later connection of that JVM. A JVM that
   * defers an op never runs it, on any of its connections. Another JVM has another bootNonce, so
   * its answer changes nothing.
   */
  private async onDeferred(op: OpDoc, msg: OpResMsg, from: OpSession | undefined): Promise<void> {
    const code = typeof msg.code === 'string' ? msg.code : null;
    const bootNonce = from?.bootNonce ?? null;
    const ctx = { opId: op._id, instanceKey: op.instanceKey, type: op.type, sessionId: from?.sessionId ?? null, bootNonce, code };
    if (code !== SERVER_STOPPING) {
      logger.warn({ ...ctx, state: op.state }, 'biforesting-ops: deferred answer with an unknown code, ignored');
      return;
    }
    const held = op.state === 'dispatched' || op.state === 'acked';
    if (!held || bootNonce === null || op.dispatchBootNonce !== bootNonce) {
      logger.warn(
        { ...ctx, state: op.state, dispatchSessionId: op.dispatchSessionId ?? null, dispatchBootNonce: op.dispatchBootNonce ?? null },
        'biforesting-ops: deferred answer for an op this JVM does not hold, ignored',
      );
      return;
    }
    const updated = await this.store.markDeferred(op, bootNonce, code);
    if (!updated) {
      logger.warn(ctx, 'biforesting-ops: deferred answer lost a race with another change of the op, ignored');
      return;
    }
    this.emitUpdated(updated);
    if (updated.state === 'failed') {
      logger.warn({ ...ctx, deferrals: updated.deferrals }, 'biforesting-ops: op deferred too often, failed');
      return;
    }
    logger.info({ ...ctx, deferrals: updated.deferrals }, 'biforesting-ops: op deferred by a stopping server, pending for its next session');
    await this.dispatchOne(updated);
  }

  async onPresence(instanceKey: string, msg: PresenceMsg): Promise<void> {
    eventBus.emit('biforesting.presence', { instanceKey, ...msg });

    const joined: Array<{ uuid: string; name: string }> =
      msg.event === 'join' && msg.player ? [msg.player] : msg.event === 'snapshot' && msg.online ? msg.online : [];

    for (const p of joined) {
      const waiting = await this.store.findWaitingForPlayer(instanceKey, p.uuid, p.name);
      for (const op of waiting) {
        const requeued = await this.store.requeueWaiting(op._id, `player ${p.name} joined`);
        if (requeued) {
          this.emitUpdated(requeued);
          await this.dispatchOne(requeued);
        }
      }
    }
  }

  // ── Recovery sweep ─────────────────────────────────────────────────────────

  async sweep(now: Date = new Date()): Promise<void> {
    for (const op of await this.store.findExpired(now)) {
      const updated = await this.store.markExpired(op._id);
      if (updated) this.emitUpdated(updated);
    }

    for (const op of await this.store.findStaleDispatched(now)) {
      const updated = await this.store.requeueOrFail(op);
      if (updated) this.emitUpdated(updated);
    }

    for (const op of await this.store.findStaleAcked(now)) {
      const updated = await this.store.failStaleAcked(op);
      if (updated) this.emitUpdated(updated);
    }

    // Anything pending with a live link (requeued above, notBefore reached, missed link-up) goes out now.
    for (const instanceKey of this.port.liveInstanceKeys()) {
      await this.dispatchPendingFor(instanceKey);
    }
  }

  private emitUpdated(op: OpDoc): void {
    eventBus.emit('biforesting.op.updated', {
      opId: op._id,
      instanceKey: op.instanceKey,
      serverTag: op.serverTag,
      type: op.type,
      state: op.state,
      attempts: op.attempts,
      result: op.result,
      parentOpId: op.parentOpId,
      updatedAt: op.updatedAt,
    });
    if (this.onUpdated) {
      void this.onUpdated(op).catch((err) => logger.warn({ err, opId: op._id }, 'biforesting-ops: update hook failed'));
    }
  }
}
