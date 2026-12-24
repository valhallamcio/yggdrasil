import { eventBus } from '../../core/event-bus/index.js';
import { logger } from '../../core/logger/index.js';
import { getAuthKey } from './auth-key.js';
import { encodeFrames, encodeOuterUnit } from './frame-codec.js';
import { decodeMetrics, decodeItemRegistry, decodeQuest, decodeChunks, decodeRegister, decodeOpRes, decodePresence, decodeInvSnap, decodeQuestReg, decodeSyncSnap, encodeRegAck } from './decoders.js';
import { saveInvSnapshot } from './inv-store.js';
import { saveQuestRegistry } from './quest-registry-store.js';
import { saveMetrics } from './metrics-history.js';
import { saveQuests, saveChunks } from './persistence.js';
import { saveItemRegistry } from './item-registry-store.js';
import { decodeSpike } from './profile-spike.js';
import { storeSpikeReport } from './profile-store.js';
import { FEATURE_BITS, inheritedKey, readPolicy, ZERO_POLICY } from './policy-store.js';
import { ReadFailureLog, retryPauseMs, type AckRetry } from './reg-ack-retry.js';
import { serverResolver, unresolvedIdentity } from './server-resolver.js';
import { SERVER_STOPPING } from './ops-store.js';
import {
  LIVE_CHANNEL,
  LIVE_FEATURE_BIT,
  LIVE_MAX_PAYLOAD,
  LIVE_UP_BURST,
  LIVE_UP_RATE_PER_SEC,
  TokenBucket,
  decodeLive,
  emptyLiveStats,
  encodeLive,
  parseLiveDown,
  type LiveDropReason,
  type LiveMsg,
  type LiveStats,
  type LiveUpMsg,
} from './live.js';
import type { DecodedSyncSnap, LinkIdentity, LinkMetrics, LinkSnapshot, LinkSessionSnapshot, OpResMsg, OpSession, PresenceMsg, RegisterInfo, RegisterSync } from './types.js';

const HELLO = 'biforesting:hello';
const REGISTER = 'biforesting:register';
const REG_ACK = 'biforesting:reg_ack';
const METRICS = 'biforesting:metrics';
const REGISTRY = 'biforesting:registry';
const QUEST = 'biforesting:quest';
const CHUNKS = 'biforesting:chunks';
const OP_RES = 'biforesting:op_res';
const PRESENCE = 'biforesting:presence';
const INVSNAP = 'biforesting:invsnap';
const QUESTREG = 'biforesting:questreg';
const SPIKE = 'biforesting:spike';
const SYNCSNAP = 'biforesting:syncsnap';
const OPS_BIT = FEATURE_BITS['ops']!;

/**
 * Where op_res/presence messages and link-up notifications go (the op dispatcher). Wired by the
 * plugin's init via {@link BiforestingLinkManager.setOpSink} — keeps this module free of an
 * import cycle with the ops runtime.
 */
export interface OpSink {
  /** `from` is the link session the answer came on. */
  onOpRes(instanceKey: string, msg: OpResMsg, from?: OpSession): Promise<void>;
  onPresence(instanceKey: string, msg: PresenceMsg): Promise<void>;
  onLinkUp(instanceKey: string): Promise<void>;
}

/** Where player sync input goes (the sync service). Wired by the plugin's init like {@link OpSink}. */
export interface SyncSink {
  onPresence(identity: LinkIdentity, msg: PresenceMsg): Promise<void>;
  onSyncSnap(identity: LinkIdentity, snap: DecodedSyncSnap): Promise<void>;
  /** A resolved session registered, or got a re-sent reg_ack after a policy change. */
  onLinkUp(identity: LinkIdentity): Promise<void>;
}

/** Highest link semantics version this Yggdrasil speaks. */
const LINK_PROTOCOL_VERSION = 2;

/**
 * Transport-agnostic handle for a single live link session. Lets the manager drive DOWN
 * sends/closes without knowing whether the backend dialed in over raw TCP (`socket.write`)
 * or over a `/biforesting/` WebSocket (`ws.send`). Each method takes/returns a fully-framed
 * outer unit (`[uint16 chanLen][channel][int32 frameLen][frame]`).
 */
export interface LinkTransport {
  /** True while the underlying connection can still accept a DOWN write. */
  writable(): boolean;
  /** Write one complete outer unit to the backend. */
  send(outerUnit: Buffer): void;
  /** Tear the connection down (graceful shutdown / duplicate eviction). */
  close(): void;
}

/**
 * What became of one reg_ack: written, not written because the socket is gone, dropped because a
 * newer read went out first, waiting for a read that works, or dropped because the session ended.
 */
type AckOutcome = 'sent' | 'unwritten' | 'overtaken' | 'waiting' | 'ended';

interface Session {
  sessionId: string;
  /** Counts up with every connection. Of two sessions of one server the higher one is the live one. */
  connection: number;
  transport: LinkTransport;
  remote: string;
  identity: LinkIdentity | null;
  /** The raw id that still has to be looked up. `identity` is a placeholder until then. */
  lookupId: string | null;
  connectedAt: number;
  lastFrameAt: number | null;
  bytesIn: number;
  framesAccepted: number;
  framesRejected: number;
  metrics: LinkMetrics | null;
  registryCount: number;
  questTeams: number;
  chunkTeams: number;
  lastDataVersion: number | null;
  /** Metadata from the `biforesting:register` handshake, if the mod sent one. */
  register: RegisterInfo | null;
  /** Bits granted in the last reg_ack (policy ∩ capabilities). 0 until the first reg_ack. */
  granted: number;
  /** The rest of a register that waits for its reg_ack. Null once it ran. */
  registerWork: { duplicate: boolean } | null;
  /** Reads for a reg_ack, numbered as they start: the last one, the newest sent, the newest failed. */
  ackReads: { last: number; sent: number; failed: number };
  /** The one retry of a session whose reg_ack could not be read. */
  ackRetry: AckRetry | null;
  /**
   * Set when the server answered an op `deferred`: it stops, so ops skip this session. It ends
   * with the session. The next JVM links as a new session.
   */
  stopping: boolean;
  liveBucket: TokenBucket;
  liveUp: number;
  liveDown: number;
  liveDropped: number;
  /** Per-session serialization tail: ensures `hello` resolves identity before later channels run. */
  tail: Promise<void>;
}

/** Where `live.up` goes (the Bifrost proxy socket). False when no proxy is connected. */
export type LiveUpSink = (msg: LiveUpMsg) => boolean;

/**
 * Singleton tracking all live play-phase link sessions (the `bifrost/state-manager.ts` analog for
 * the raw-TCP link). The TCP plugin owns the sockets + codec; this owns session state, channel
 * dispatch, persistence, DOWN sends, and the observability snapshot read by the REST router.
 */
class BiforestingLinkManager {
  private readonly sessions = new Map<string, Session>();
  /**
   * Stopping sessions that the next JVM's register replaced. Their JVM may still answer ops it
   * held (`deferred`), so their op answers are read until they close. Nothing else of theirs is.
   */
  private readonly draining = new Map<string, Session>();
  listening = false;
  private readonly readFailures = new ReadFailureLog();
  private connections = 0;
  private downSeq = 0;
  private opSink: OpSink | null = null;
  private syncSink: SyncSink | null = null;
  private liveUpSink: LiveUpSink | null = null;
  private liveStats: LiveStats = emptyLiveStats();

  /** Wire the op dispatcher (plugin init). */
  setOpSink(sink: OpSink | null): void {
    this.opSink = sink;
  }

  /** Wire the player sync service (plugin init). */
  setSyncSink(sink: SyncSink | null): void {
    this.syncSink = sink;
  }

  /** Wire the `live.up` target (websocket plugin init). */
  setLiveUpSink(sink: LiveUpSink | null): void {
    this.liveUpSink = sink;
  }

  /** instanceKeys of all live, identity-resolved sessions that take ops (op dispatch sweep). */
  liveInstanceKeys(): string[] {
    const keys: string[] = [];
    for (const s of this.sessions.values()) {
      if (this.takesOps(s)) keys.push(s.identity.instanceKey);
    }
    return keys;
  }

  /** The session that takes ops for exactly this instanceKey, or null. A tag never matches. */
  opSessionFor(instanceKey: string): OpSession | null {
    for (const s of this.sessions.values()) {
      if (this.takesOps(s) && s.identity.instanceKey === instanceKey) return this.opSessionOf(s);
    }
    return null;
  }

  /** Write an op DOWN one session. False when it closed or began to stop since the pick. */
  sendOpDown(sessionId: string, channel: string, payload: Buffer): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || !this.takesOps(s)) return false;
    return this.sendDownToSession(s, channel, payload);
  }

  /**
   * A session takes ops once its reg_ack granted the ops bit, and until it stops. Before the
   * reg_ack the mod refuses every op ("ops disabled"). `sendRegAck` sets `granted` in the same
   * step as the reg_ack write.
   */
  private takesOps(s: Session): s is Session & { identity: LinkIdentity } {
    return !!s.identity?.resolved && (s.granted & OPS_BIT) !== 0 && !s.stopping && s.transport.writable();
  }

  private opSessionOf(s: Session): OpSession {
    return { sessionId: s.sessionId, bootNonce: s.register?.bootNonce ?? null };
  }

  /** The server answered `deferred`, so it stops. Ops skip the session from now on. */
  private markStopping(s: Session, msg: OpResMsg): void {
    if (s.stopping) return;
    s.stopping = true;
    logger.info(
      {
        sessionId: s.sessionId,
        instanceKey: s.identity?.instanceKey ?? null,
        bootNonce: s.register?.bootNonce ?? null,
        opId: msg.opId,
        code: msg.code ?? null,
      },
      'biforesting-link: session answered deferred, its server stops; ops wait for the next session',
    );
  }

  // ── Session lifecycle ──────────────────────────────────────────────────────

  registerSession(sessionId: string, transport: LinkTransport, remote: string): void {
    this.sessions.set(sessionId, {
      sessionId,
      connection: ++this.connections,
      transport,
      remote,
      identity: null,
      lookupId: null,
      connectedAt: Date.now(),
      lastFrameAt: null,
      bytesIn: 0,
      framesAccepted: 0,
      framesRejected: 0,
      metrics: null,
      registryCount: 0,
      questTeams: 0,
      chunkTeams: 0,
      lastDataVersion: null,
      register: null,
      granted: 0,
      registerWork: null,
      ackReads: { last: 0, sent: 0, failed: 0 },
      ackRetry: null,
      stopping: false,
      liveBucket: new TokenBucket(LIVE_UP_RATE_PER_SEC, LIVE_UP_BURST, Date.now()),
      liveUp: 0,
      liveDown: 0,
      liveDropped: 0,
      tail: Promise.resolve(),
    });
  }

  removeSession(sessionId: string): void {
    const replaced = this.draining.get(sessionId);
    if (replaced) {
      // Its disconnect event went out when the next session replaced it.
      this.draining.delete(sessionId);
      logger.info({ sessionId, instanceKey: replaced.identity?.instanceKey ?? null }, 'biforesting-link: replaced stopping session closed');
      return;
    }
    const s = this.sessions.get(sessionId);
    if (!s) return;
    this.sessions.delete(sessionId);
    this.endAckRetry(s, false);
    logger.info(
      { sessionId, instanceKey: s.identity?.instanceKey ?? null, linkServerId: s.identity?.linkServerId ?? null },
      'biforesting-link: session closed',
    );
    this.emitDisconnected(s);
  }

  private emitDisconnected(s: Session): void {
    eventBus.emit('biforesting.link.disconnected', {
      sessionId: s.sessionId,
      linkServerId: s.identity?.linkServerId ?? null,
      instanceKey: s.identity?.instanceKey ?? null,
    });
  }

  noteBytes(sessionId: string, n: number): void {
    const s = this.sessions.get(sessionId);
    if (s) s.bytesIn += n;
  }

  noteAccepted(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (s) {
      s.framesAccepted += 1;
      s.lastFrameAt = Date.now();
    }
  }

  noteRejected(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (s) s.framesRejected += 1;
  }

  // ── Channel dispatch (one reassembled message) ─────────────────────────────

  /**
   * Enqueue a reassembled message. Messages for one session are handled strictly in arrival order
   * (chained on `session.tail`) so `hello` resolves the identity before `registry`/`quest`/`chunks`
   * — which arrive in the same TCP burst — try to persist against it.
   */
  dispatch(sessionId: string, channel: string, payload: Buffer): Promise<void> {
    const s = this.sessions.get(sessionId) ?? this.draining.get(sessionId);
    if (!s) return Promise.resolve();
    return this.enqueue(s, channel, () => this.handle(s, channel, payload));
  }

  private enqueue(s: Session, channel: string, work: () => Promise<void>): Promise<void> {
    s.tail = s.tail
      .then(work)
      .catch((err) => logger.warn({ err, sessionId: s.sessionId, channel }, 'biforesting-link: failed to handle message'));
    return s.tail;
  }

  private async handle(s: Session, channel: string, payload: Buffer): Promise<void> {
    if (channel !== OP_RES && this.draining.has(s.sessionId)) return;
    switch (channel) {
      case HELLO:
        await this.onHello(s, payload.toString('utf8'));
        break;
      case REGISTER:
        await this.onRegister(s, payload);
        break;
      case METRICS:
        this.onMetrics(s, decodeMetrics(payload));
        break;
      case REGISTRY:
        await this.onRegistry(s, payload);
        break;
      case QUEST:
        await this.onQuest(s, payload);
        break;
      case INVSNAP:
        if (s.identity?.resolved) {
          const snap = decodeInvSnap(payload);
          await saveInvSnapshot(s.identity, snap.header, snap.gz);
          eventBus.emit('biforesting.inv.snapshot', {
            instanceKey: s.identity.instanceKey,
            uuid: snap.header.uuid,
            name: snap.header.name,
            reason: snap.header.reason,
            sizeBytes: snap.gz.length,
          });
        }
        break;
      case QUESTREG:
        if (s.identity?.resolved) {
          const reg = decodeQuestReg(payload);
          await saveQuestRegistry(s.identity, reg);
          eventBus.emit('biforesting.questreg.updated', {
            instanceKey: s.identity.instanceKey,
            source: reg.source,
            count: reg.quests.length,
          });
        }
        break;
      case SPIKE:
        if (s.identity?.resolved) await this.onSpike(s.identity, payload);
        break;
      case CHUNKS:
        await this.onChunks(s, payload);
        break;
      case OP_RES:
        if (s.identity?.resolved && this.opSink) {
          const msg = decodeOpRes(payload);
          if (msg.phase === 'result' && msg.status === 'deferred' && msg.code === SERVER_STOPPING) this.markStopping(s, msg);
          await this.opSink.onOpRes(s.identity.instanceKey, msg, this.opSessionOf(s));
        }
        break;
      case PRESENCE:
        if (s.identity?.resolved && (this.opSink || this.syncSink)) {
          const identity = s.identity;
          const msg = decodePresence(payload);
          try {
            if (this.opSink) await this.opSink.onPresence(identity.instanceKey, msg);
          } finally {
            // After the op wake-ups, and still in message order, so join and quit land in order.
            await this.syncPresence(identity, msg);
          }
        }
        break;
      case SYNCSNAP:
        if (s.identity?.resolved) await this.onSyncSnap(s, s.identity, payload);
        break;
      case LIVE_CHANNEL:
        this.onLiveUp(s, payload);
        break;
      default:
        logger.debug({ sessionId: s.sessionId, channel, bytes: payload.length }, 'biforesting-link: unknown channel');
    }
  }

  /** Player sync ledger from presence. A failure logs and goes on; op wake-ups already ran. */
  private async syncPresence(identity: LinkIdentity, msg: PresenceMsg): Promise<void> {
    if (!this.syncSink) return;
    try {
      await this.syncSink.onPresence(identity, msg);
    } catch (err) {
      logger.warn({ err, instanceKey: identity.instanceKey, event: msg.event }, 'biforesting-sync: presence ledger update failed');
    }
  }

  /** `biforesting:syncsnap` (player-sync spec 3.4). A bad or unstorable message logs and drops. */
  private async onSyncSnap(s: Session, identity: LinkIdentity, payload: Buffer): Promise<void> {
    const ctx = { sessionId: s.sessionId, instanceKey: identity.instanceKey, bytes: payload.length };
    if (!this.syncSink) {
      logger.debug(ctx, 'biforesting-sync: syncsnap ignored, sync runtime not wired');
      return;
    }
    let snap: DecodedSyncSnap;
    try {
      snap = decodeSyncSnap(payload);
    } catch (err) {
      logger.warn({ err, ...ctx }, 'biforesting-sync: syncsnap rejected');
      return;
    }
    try {
      await this.syncSink.onSyncSnap(identity, snap);
    } catch (err) {
      logger.warn({ err, ...ctx, uuid: snap.header.uuid, kind: snap.header.kind }, 'biforesting-sync: syncsnap not stored');
    }
  }

  /** `biforesting:spike`: a spike catcher dump's report, stored as a `kind: 'spike'` report doc. */
  private async onSpike(identity: LinkIdentity, payload: Buffer): Promise<void> {
    const doc = await storeSpikeReport({
      serverId: identity.linkServerId,
      instanceKey: identity.instanceKey,
      report: decodeSpike(payload),
    });
    logger.info(
      {
        instanceKey: identity.instanceKey,
        captureId: doc.captureId,
        tickMs: doc.trigger?.['tickMs'] ?? null,
        thresholdMs: doc.trigger?.['thresholdMs'] ?? null,
        bytes: payload.length,
      },
      'biforesting-link: spike report stored',
    );
  }

  private async onHello(s: Session, linkServerId: string): Promise<void> {
    let identity: LinkIdentity;
    try {
      identity = await serverResolver.lookup(linkServerId);
    } catch (err) {
      // The register comes right behind. It asks again, and it retries and logs a failed read.
      s.identity = unresolvedIdentity(linkServerId);
      s.lookupId = linkServerId;
      logger.debug({ err, sessionId: s.sessionId, linkServerId }, 'biforesting-link: hello — server lookup failed');
      return;
    }
    s.identity = identity;
    logger.info(
      {
        sessionId: s.sessionId,
        remote: s.remote,
        linkServerId,
        tag: identity.tag,
        instanceKey: identity.instanceKey,
        name: identity.name,
        resolved: identity.resolved,
      },
      'biforesting-link: hello — link identified',
    );
    eventBus.emit('biforesting.link.connected', {
      sessionId: s.sessionId,
      linkServerId,
      tag: identity.tag,
      instanceKey: identity.instanceKey,
      name: identity.name,
      serverId: identity.serverId,
      resolved: identity.resolved,
      remote: s.remote,
    });
  }

  /**
   * `biforesting:register` — the richer two-way handshake the mod sends right after `hello`.
   * Resolves identity the same way `hello` does, guards against a second live session claiming the
   * same instance, binds the session, then replies with `biforesting:reg_ack` DOWN this same link.
   * When the server or its policy cannot be read, the reg_ack and all that follows it wait for the
   * retry ({@link retryRegAck}).
   */
  private async onRegister(s: Session, payload: Buffer): Promise<void> {
    s.register = decodeRegister(payload, (reason) =>
      logger.warn({ sessionId: s.sessionId, remote: s.remote, reason }, 'biforesting-sync: register sync tail ignored'),
    );
    s.lookupId = s.register.serverId;
    s.registerWork = { duplicate: false };
    const ack = await this.sendRegAck(s);
    if (ack === 'sent' || ack === 'unwritten') await this.finishRegister(s, ack === 'sent');
  }

  /** The part of a register that follows its reg_ack. Runs once per register, on the session tail. */
  private async finishRegister(s: Session, ackSent: boolean): Promise<void> {
    const { register: reg, identity, registerWork: work } = s;
    if (!reg || !identity || !work || !this.isOpen(s)) return;
    s.registerWork = null;

    const canonicalServerId = identity.serverId ?? reg.serverId;
    const friendlyName = identity.name ?? '';
    logger.info(
      {
        sessionId: s.sessionId,
        remote: s.remote,
        linkServerId: reg.serverId,
        canonicalServerId,
        friendlyName,
        capabilities: `0x${reg.capabilities.toString(16)}`,
        node: reg.node,
        gameAddr: reg.gameAddr,
        bootNonce: reg.bootNonce,
        instanceKey: identity.instanceKey,
        accepted: identity.resolved,
        duplicate: work.duplicate,
        ackSent,
        syncFp: reg.sync?.fp ?? null,
      },
      `biforesting-link: registered ${friendlyName || '(unnamed)'} (${canonicalServerId}) ` +
        `caps=0x${reg.capabilities.toString(16)} node=${reg.node}`,
    );

    eventBus.emit('biforesting.link.connected', {
      sessionId: s.sessionId,
      linkServerId: reg.serverId,
      tag: identity.tag,
      instanceKey: identity.instanceKey,
      name: identity.name,
      serverId: identity.serverId,
      resolved: identity.resolved,
      remote: s.remote,
    });

    // Link-up: flush any ops queued while this backend was away (at-least-once; mod journal dedups).
    if (identity.resolved && this.opSink) {
      await this.opSink.onLinkUp(identity.instanceKey);
    }
    // Player sync: a live group member gets its disowns reconciled (spec 6.6).
    if (identity.resolved && this.syncSink) {
      try {
        await this.syncSink.onLinkUp(identity);
      } catch (err) {
        logger.warn({ err, sessionId: s.sessionId, instanceKey: identity.instanceKey }, 'biforesting-sync: link-up work failed');
      }
    }
  }

  private isOpen(s: Session): boolean {
    return this.sessions.get(s.sessionId) === s;
  }

  /**
   * Looks up who a registering session is and evicts the older session of the same server. When
   * the read fails, the session keeps the identity it has, or gets a placeholder under its raw id.
   */
  private async identify(s: Session, linkServerId: string): Promise<void> {
    let identity: LinkIdentity;
    try {
      identity = await serverResolver.lookup(linkServerId);
    } catch (err) {
      if (this.isOpen(s) && s.lookupId !== null) {
        s.identity ??= unresolvedIdentity(linkServerId);
        this.evictOlderSession(s, s.identity);
      }
      throw err;
    }
    // Another read of this session may have been first, or the session is gone.
    if (!this.isOpen(s) || s.lookupId === null) return;
    s.lookupId = null;
    s.identity = identity;
    this.evictOlderSession(s, identity);
  }

  /**
   * Duplicate identity: NEWEST WINS. A restarted server must displace its own half-open
   * zombie session (the old socket often lingers until a TCP timeout). bootNonce tells a
   * restart (different nonce) from a config mistake (two servers, same id — also logged).
   * `s` itself is the older one when its lookup had to wait and the next session came meanwhile.
   */
  private evictOlderSession(s: Session, identity: LinkIdentity): void {
    const other = this.findDuplicateSession(s, identity);
    if (!other) return;
    const [old, kept] = other.connection < s.connection ? [other, s] : [s, other];
    if (kept.registerWork) kept.registerWork.duplicate = true;
    logger.warn(
      {
        sessionId: kept.sessionId,
        evictedSessionId: old.sessionId,
        serverId: identity.serverId ?? identity.linkServerId,
        instanceKey: identity.instanceKey,
        oldBootNonce: old.register?.bootNonce ?? null,
        newBootNonce: kept.register?.bootNonce ?? null,
        oldStopping: old.stopping,
      },
      'biforesting-link: register — evicting older session bound to this identity (newest wins)',
    );
    if (old.stopping) {
      // Its JVM stops and may still answer `deferred` for ops it acked. It closes on its own.
      this.sessions.delete(old.sessionId);
      this.draining.set(old.sessionId, old);
      this.emitDisconnected(old);
    } else {
      try {
        old.transport.close();
      } catch {
        /* already gone */
      }
      this.removeSession(old.sessionId);
    }
  }

  /**
   * Build + send the authoritative reg_ack for a session from the CURRENT stored policy.
   * Unresolved identities and unknown servers get the ZERO policy — features stay off.
   * A failed read sends nothing: the server keeps the policy it has, and the session's retry asks
   * again. Reads can overlap (a retry and a policy change), so an older one never goes out after a
   * newer one.
   */
  private async sendRegAck(s: Session): Promise<AckOutcome> {
    const read = ++s.ackReads.last;
    let policy = ZERO_POLICY;
    try {
      if (s.lookupId !== null) await this.identify(s, s.lookupId);
      if (s.identity?.resolved) policy = (await readPolicy(s.identity.instanceKey)).policy;
    } catch (err) {
      return this.ackReadFailed(s, read, err);
    }
    const identity = s.identity;
    if (!identity || !this.isOpen(s)) return 'ended';
    if (read < s.ackReads.sent) return 'overtaken';
    s.ackReads.sent = read;
    if (read > s.ackReads.failed) this.endAckRetry(s, true);

    // Grant only bits the mod actually advertised: granted = policy ∩ capabilities.
    const caps = s.register?.capabilities ?? 0;
    const negotiatedVersion = Math.min(s.register?.linkProtocolVersion ?? 1, LINK_PROTOCOL_VERSION);
    s.granted = policy.enabledFeatures & caps;
    const ack = encodeRegAck({
      accepted: identity.resolved,
      canonicalServerId: identity.serverId ?? identity.linkServerId,
      friendlyName: identity.name ?? '',
      enabledFeatures: s.granted,
      metricsHz: policy.metricsHz,
      questHz: policy.questHz,
      chunkHz: policy.chunkHz,
      serverTimeMillis: Date.now(),
      negotiatedVersion,
      enabledFixes: policy.enabledFixes,
    });
    return this.sendDownToSession(s, REG_ACK, ack) ? 'sent' : 'unwritten';
  }

  private ackReadFailed(s: Session, read: number, err: unknown): AckOutcome {
    if (read < s.ackReads.sent) return 'overtaken';
    if (!this.mayRetryAck(s)) {
      this.endAckRetry(s, false);
      return 'ended';
    }
    s.ackReads.failed = Math.max(s.ackReads.failed, read);
    this.readFailures.failed(s.sessionId, s.identity?.linkServerId ?? null, err);
    if (!s.ackRetry) {
      s.ackRetry = { pauses: 0, timer: null };
      this.scheduleAckRetry(s, s.ackRetry);
    }
    return 'waiting';
  }

  private mayRetryAck(s: Session): boolean {
    return this.isOpen(s) && !s.stopping && s.transport.writable();
  }

  private scheduleAckRetry(s: Session, retry: AckRetry): void {
    retry.timer = setTimeout(() => void this.retryRegAck(s, retry), retryPauseMs(retry.pauses));
    retry.timer.unref();
    retry.pauses += 1;
  }

  private async retryRegAck(s: Session, retry: AckRetry): Promise<void> {
    retry.timer = null;
    if (!this.mayRetryAck(s)) return this.endAckRetry(s, false);
    try {
      await this.reAck(s);
    } catch (err) {
      logger.warn({ err, sessionId: s.sessionId }, 'biforesting-link: reg_ack retry failed');
    }
    // Still the retry of this session: this read failed, or a newer one did.
    if (s.ackRetry === retry) this.scheduleAckRetry(s, retry);
  }

  private endAckRetry(s: Session, acked: boolean): void {
    const retry = s.ackRetry;
    if (!retry) return;
    s.ackRetry = null;
    if (retry.timer) clearTimeout(retry.timer);
    this.readFailures.done(s.sessionId, acked);
  }

  /**
   * Re-send reg_ack to a live session after a policy change — the mod applies it immediately
   * (live per-server kill switch / grant, no reconnect or redeploy). False if no live session, or
   * if the policy could not be read: then the session's retry sends it.
   */
  async resendRegAck(server: string): Promise<boolean> {
    const s = this.getSessionByServer(server);
    return s ? this.reAck(s) : false;
  }

  /**
   * Re-send reg_ack to every live session that reads the tag doc `tag` (a `tag:serverId` key
   * with no doc of its own). A change of the tag doc changes their grant too. Returns the count.
   */
  async resendRegAckInheriting(tag: string): Promise<number> {
    let sent = 0;
    for (const s of [...this.sessions.values()]) {
      const key = s.identity?.resolved ? s.identity.instanceKey : null;
      if (!key || inheritedKey(key) !== tag) continue;
      // After a failed read the key may inherit, so it gets its reg_ack too, from the retry.
      const sourceKey = await readPolicy(key).then(
        (p) => p.sourceKey,
        () => tag,
      );
      if (sourceKey !== tag) continue;
      if (await this.reAck(s)) sent++;
    }
    return sent;
  }

  private async reAck(s: Session): Promise<boolean> {
    if (!s.identity) return false;
    const ack = await this.sendRegAck(s);
    if (ack !== 'sent') return ack === 'overtaken';
    if (s.registerWork) {
      // The first reg_ack of a register that had to wait.
      void this.enqueue(s, REGISTER, () => this.finishRegister(s, true));
      return true;
    }
    const identity = s.identity;
    // Player sync: a grant of player_sync drives the sync work that waited for it, as a link-up does.
    if (identity.resolved && this.syncSink) {
      try {
        await this.syncSink.onLinkUp(identity);
      } catch (err) {
        logger.warn({ err, sessionId: s.sessionId, instanceKey: identity.instanceKey }, 'biforesting-sync: reg_ack work failed');
      }
    }
    return true;
  }

  /** Find another live session bound to the same resolved identity (instanceKey/serverId) or raw id. */
  private findDuplicateSession(self: Session, identity: LinkIdentity): Session | undefined {
    for (const other of this.sessions.values()) {
      if (other === self || !other.identity) continue;
      const oid = other.identity;
      if (
        oid.linkServerId === identity.linkServerId ||
        oid.instanceKey === identity.instanceKey ||
        (identity.serverId !== null && oid.serverId === identity.serverId)
      ) {
        return other;
      }
    }
    return undefined;
  }

  private onMetrics(s: Session, metrics: LinkMetrics): void {
    s.metrics = metrics;
    if (!s.identity) return;
    eventBus.emit('biforesting.link.metrics', {
      instanceKey: s.identity.instanceKey,
      tag: s.identity.tag,
      serverId: s.identity.serverId,
      ...metrics,
    });
    void saveMetrics(s.identity, metrics); // best-effort history (plan D13)
  }

  private async onRegistry(s: Session, payload: Buffer): Promise<void> {
    // Phase 8: item registry v2 (searchable). v1 senders decode into the same shape.
    const reg = decodeItemRegistry(payload);
    s.registryCount = reg.count;
    if (s.identity?.resolved) {
      await saveItemRegistry(s.identity, reg);
      logger.info(
        { instanceKey: s.identity.instanceKey, count: reg.count, source: reg.source, complete: reg.complete },
        'biforesting-link: item registry ingested',
      );
      this.emitData(s, 'registry', reg.count);
    }
  }

  private async onQuest(s: Session, payload: Buffer): Promise<void> {
    const teams = decodeQuest(payload);
    s.questTeams = teams.length;
    if (teams[0]) s.lastDataVersion = teams[0].dataVersion;
    if (s.identity) {
      await saveQuests(s.identity, teams);
      this.emitData(s, 'quest', teams.length);
    }
  }

  private async onChunks(s: Session, payload: Buffer): Promise<void> {
    const teams = decodeChunks(payload);
    s.chunkTeams = teams.length;
    if (s.identity) {
      await saveChunks(s.identity, teams);
      this.emitData(s, 'chunks', teams.length);
    }
  }

  // ── Live bus (non-durable, no queue) ───────────────────────────────────────

  private dropLive(s: Session | null, reason: LiveDropReason, extra: Record<string, unknown>): void {
    this.liveStats.dropped[reason] += 1;
    if (s) s.liveDropped += 1;
    logger.debug(
      { sessionId: s?.sessionId ?? null, instanceKey: s?.identity?.instanceKey ?? null, reason, ...extra },
      'biforesting-link: live frame dropped',
    );
  }

  /** `biforesting:live` UP: gate, cap, decode, forward to the proxy as `live.up`. */
  private onLiveUp(s: Session, payload: Buffer): void {
    const identity = s.identity;
    if (!identity?.resolved) return this.dropLive(s, 'unresolved', { dir: 'up' });
    if ((s.granted & LIVE_FEATURE_BIT) === 0) return this.dropLive(s, 'bit_off', { dir: 'up' });
    if (payload.length > LIVE_MAX_PAYLOAD) return this.dropLive(s, 'oversize', { dir: 'up', bytes: payload.length });
    if (!s.liveBucket.take(Date.now())) return this.dropLive(s, 'rate', { dir: 'up' });
    let msg: LiveMsg;
    try {
      msg = decodeLive(payload);
    } catch (err) {
      return this.dropLive(s, 'malformed', { dir: 'up', err: (err as Error).message });
    }
    const up: LiveUpMsg = {
      instanceKey: identity.instanceKey,
      serverId: identity.serverId,
      tag: identity.tag,
      topic: msg.topic,
      player: msg.player,
      data: msg.data,
      at: Date.now(),
    };
    if (!this.liveUpSink?.(up)) return this.dropLive(s, 'no_proxy', { dir: 'up', topic: msg.topic });
    s.liveUp += 1;
    this.liveStats.up += 1;
  }

  /**
   * `live.down` from the proxy: `{server, topic, player, data}`. `server` is a serverId,
   * instanceKey or tag, or `"*"` for every live session with the bit. Returns the number of
   * sessions written. Never throws and never queues.
   */
  sendLiveDown(raw: unknown): number {
    const req = parseLiveDown(raw);
    if (!req) {
      this.dropLive(null, 'malformed', { dir: 'down' });
      return 0;
    }
    const payload = encodeLive(req.msg);
    if (payload.length > LIVE_MAX_PAYLOAD) {
      this.dropLive(null, 'oversize', { dir: 'down', server: req.server, bytes: payload.length });
      return 0;
    }

    let targets: Session[];
    if (req.server === '*') {
      targets = [...this.sessions.values()].filter((s) => s.identity?.resolved && (s.granted & LIVE_FEATURE_BIT) !== 0);
    } else {
      const s = this.getSessionByServer(req.server);
      if (!s) {
        this.dropLive(null, 'unknown_server', { dir: 'down', server: req.server, topic: req.msg.topic });
        return 0;
      }
      if (!s.identity?.resolved || (s.granted & LIVE_FEATURE_BIT) === 0) {
        this.dropLive(s, 'bit_off', { dir: 'down', topic: req.msg.topic });
        return 0;
      }
      targets = [s];
    }

    let sent = 0;
    for (const s of targets) {
      try {
        if (this.sendDownToSession(s, LIVE_CHANNEL, payload)) {
          s.liveDown += 1;
          sent += 1;
          continue;
        }
      } catch (err) {
        logger.debug({ err, sessionId: s.sessionId }, 'biforesting-link: live DOWN write failed');
      }
      this.dropLive(s, 'not_writable', { dir: 'down', topic: req.msg.topic });
    }
    this.liveStats.down += sent;
    return sent;
  }

  getLiveStats(): LiveStats {
    return { up: this.liveStats.up, down: this.liveStats.down, dropped: { ...this.liveStats.dropped } };
  }

  private emitData(s: Session, channel: 'registry' | 'quest' | 'chunks', count: number): void {
    if (!s.identity) return;
    eventBus.emit('biforesting.link.data', {
      instanceKey: s.identity.instanceKey,
      tag: s.identity.tag,
      serverId: s.identity.serverId,
      channel,
      count,
    });
  }

  // ── Queries / DOWN ─────────────────────────────────────────────────────────

  /** Match a session by linkServerId, instanceKey, Pterodactyl serverId, or tag. */
  getSessionByServer(server: string): Session | undefined {
    for (const s of this.sessions.values()) {
      const id = s.identity;
      if (!id) continue;
      if (id.linkServerId === server || id.instanceKey === server || id.serverId === server || id.tag === server) {
        return s;
      }
    }
    return undefined;
  }

  /**
   * The live session of one Pterodactyl serverId. Exact match only: a tag or an instanceKey can
   * name another instance of the same group. Live means it takes ops, the same rule as op dispatch.
   */
  liveInstance(serverId: string): { instanceKey: string; capabilities: number; sync: RegisterSync | null } | null {
    for (const s of this.sessions.values()) {
      if (this.takesOps(s) && s.identity.serverId === serverId) {
        return { instanceKey: s.identity.instanceKey, capabilities: s.register?.capabilities ?? 0, sync: s.register?.sync ?? null };
      }
    }
    return null;
  }

  /**
   * True while a resolved, writable session of exactly this serverId is open. Unlike
   * {@link liveInstance} it counts a session without the ops grant and one that stops: that
   * server runs, and its players may be online.
   */
  isConnected(serverId: string): boolean {
    for (const s of this.sessions.values()) {
      if (s.identity?.resolved && s.identity.serverId === serverId && s.transport.writable()) return true;
    }
    return false;
  }

  getLastDataVersion(server: string): number | null {
    return this.getSessionByServer(server)?.lastDataVersion ?? null;
  }

  /** Send an authoritative DOWN message to a session. Returns false if no live writable session. */
  sendDown(server: string, channel: string, payload: Buffer): boolean {
    const s = this.getSessionByServer(server);
    if (!s) return false;
    return this.sendDownToSession(s, channel, payload);
  }

  /**
   * Frame + write a DOWN message to a specific live session (shared by `sendDown` and the
   * register handshake's `reg_ack`). Returns false if the socket is gone. Mirrors the quest/chunks
   * DOWN path: signed `PlayFrameCodec` frames wrapped in the outer `[channel][frameLen][frame]` unit.
   */
  private sendDownToSession(s: Session, channel: string, payload: Buffer): boolean {
    if (!s.transport.writable()) return false;
    const messageId = (this.downSeq = (this.downSeq + 1) & 0x7fffffff);
    const frames = encodeFrames(channel, messageId, payload, Date.now(), getAuthKey());
    for (const frame of frames) {
      s.transport.send(encodeOuterUnit(channel, frame));
    }
    logger[channel === LIVE_CHANNEL ? 'debug' : 'info'](
      { sessionId: s.sessionId, instanceKey: s.identity?.instanceKey ?? null, channel, frames: frames.length, bytes: payload.length },
      'biforesting-link: DOWN sent',
    );
    return true;
  }

  // ── Snapshot ───────────────────────────────────────────────────────────────

  private toSnapshot(s: Session): LinkSessionSnapshot {
    return {
      sessionId: s.sessionId,
      remote: s.remote,
      identity: s.identity,
      connectedAt: new Date(s.connectedAt).toISOString(),
      lastFrameAt: s.lastFrameAt ? new Date(s.lastFrameAt).toISOString() : null,
      bytesIn: s.bytesIn,
      framesAccepted: s.framesAccepted,
      framesRejected: s.framesRejected,
      metrics: s.metrics,
      registryCount: s.registryCount,
      questTeams: s.questTeams,
      chunkTeams: s.chunkTeams,
      lastDataVersion: s.lastDataVersion,
      register: s.register,
      grantedFeatures: s.granted,
      stopping: s.stopping,
      live: { up: s.liveUp, down: s.liveDown, dropped: s.liveDropped },
    };
  }

  getSnapshot(): LinkSnapshot {
    return {
      listening: this.listening,
      sessions: Array.from(this.sessions.values()).map((s) => this.toSnapshot(s)),
      count: this.sessions.size,
      timestamp: new Date().toISOString(),
      live: this.getLiveStats(),
    };
  }

  getSessionSnapshot(server: string): LinkSessionSnapshot | null {
    const s = this.getSessionByServer(server);
    return s ? this.toSnapshot(s) : null;
  }

  /** Close all sockets (graceful shutdown). */
  closeAll(): void {
    for (const s of [...this.sessions.values(), ...this.draining.values()]) {
      this.endAckRetry(s, false);
      try {
        s.transport.close();
      } catch {
        /* ignore */
      }
    }
    this.sessions.clear();
    this.draining.clear();
  }
}

export const biforestingLinkManager = new BiforestingLinkManager();
