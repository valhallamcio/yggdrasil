import type { ObjectId } from 'mongodb';
import type { LiveStats } from './live.js';

// ── Decoded UP payloads (mirror bifrost-lib/test/ygg_mock.py parsers) ─────────

export interface InvSnapHeader {
  uuid: string;
  name: string;
  reason: string;
  dim: string;
  pos: number[];
  dataVersion: number;
  items: Array<{ slot: number; id: string; count: number }>;
}

/** One quest row from a `biforesting:questreg` dump (phase 6). Ids are opaque strings (FTBQ hex longs / BQ ints). */
export interface QuestRegRow {
  id: string;
  chapter: string;
  chapterTitle: string;
  title: string;
  subtitle: string;
  taskCount: number;
  tasks: string[];
}

export interface QuestRegPayload {
  source: string; // 'ftbq' | 'bq'
  count: number;
  quests: QuestRegRow[];
}

export interface DimMetrics {
  dim: string;
  tickMsAvg: number;
  tickMsMax: number;
  entities: Array<{ type: string; n: number }>;
  totalEntities: number;
  loadedChunks: number;
}

/** One enclosing listener of the ledger block: its own time and the share its units cover. */
export interface LedgerEnclosing {
  name: string;
  ms: number;
  coverage?: number;
}

/** One owner row of the ledger block. The mod sends the top 10 by ms plus one `(other)` row. */
export interface LedgerOwner {
  name: string;
  ms: number;
  maxDivisor?: number;
}

/** Tick budget v2 state of the ledger window. */
export interface LedgerBudget {
  mode?: string;
  msptEma?: number;
  machineMs?: number;
  budgetMs?: number;
  capMs?: number;
  throttledUnits?: number;
  throttledOwners?: number;
  savingMs?: number;
}

/**
 * The `ledger` block of a metrics payload (v1, bifrost-lib `docs/invariants/cost-ledger.md`).
 * At most one payload per 15 s carries it. Units are ms per tick, means over the ledger window.
 * The decoder keeps only well-typed fields, so each scalar can be absent.
 */
export interface LedgerMetrics {
  v?: number;
  windowTicks?: number;
  tickMs?: number;
  coverage?: number;
  /** Source metric name (`be_chunk`, `ae2_service`, ...) to ms. */
  sources: Record<string, number>;
  enclosing: LedgerEnclosing[];
  owners: LedgerOwner[];
  budget?: LedgerBudget;
}

export interface LinkMetrics {
  mspt: number;
  tps: number;
  players: number;
  levels: number;
  loadedChunks: number;
  heapUsed: number;
  heapMax: number;
  /** Metrics v2 extras (absent on v1 senders). `mspt` above = v2 `msptAvg`. */
  v?: number;
  msptMax?: number;
  perDim?: DimMetrics[];
  censusAgeMs?: number;
  /** Cost ledger block. Absent on most payloads (the mod sends it at most every 15 s). */
  ledger?: LedgerMetrics;
}

export interface RegistryEntry {
  id: string;
  numericId: number;
}

export interface RegistryPayload {
  count: number;
  entries: RegistryEntry[];
}

/** One metaitem variant of an {@link ItemRegRow} (legacy `item:meta`); absent on modern items. */
export interface ItemVariant {
  meta: number;
  display: string;
}

/** One item row from a `biforesting:registry` v2 dump (phase 8). */
export interface ItemRegRow {
  id: string;
  num: number; // legacy numeric id (0 on modern, where ids are strings)
  mod: string;
  display: string;
  maxStack: number;
  variants: ItemVariant[];
}

/**
 * Decoded `biforesting:registry` payload. v1 senders (id→numericId only) decode into the same
 * shape with `complete:true`, empty display/variants — so downstream code is version-agnostic.
 */
export interface ItemRegPayload {
  version: number;
  source: string; // 'modern' | 'forge-1.12' | 'forge-1.7' | 'legacy' (v1)
  complete: boolean; // false = best-effort dump (1.7.10 per R1)
  count: number;
  items: ItemRegRow[];
  stats?: Record<string, number>;
}

export interface QuestTeam {
  teamId: string;
  dataVersion: number;
  snbt: string;
}

export interface ChunkClaim {
  dimension: string;
  x: number;
  z: number;
  force: boolean;
}

export interface ChunkTeam {
  teamId: string;
  claims: ChunkClaim[];
}

// ── Register handshake (biforesting:register UP / biforesting:reg_ack DOWN) ────

/** Decoded `biforesting:register` payload (mod → Ygg, right after `hello`). */
export interface RegisterInfo {
  /** Raw `serverId` the mod was configured with (same value as the hello frame). */
  serverId: string;
  /** Operator-supplied display hint; Ygg's resolved name wins when available. */
  friendlyHint: string;
  /** Capability bitfield advertised by the mod. */
  capabilities: number;
  /** Pterodactyl node / host identifier the backend runs on. */
  node: string;
  /** Player-facing game address (host:port). */
  gameAddr: string;
  /** Link semantics version the mod speaks (1 = feat-era, 2 = policy-gated). */
  linkProtocolVersion: number;
  /**
   * Per-boot nonce. May exceed JS safe-int range, so it is kept as a string
   * (decoded via `Reader.long()` → BigInt → `.toString()`); never coerced to Number.
   */
  bootNonce: string;
  /** Player sync fingerprint from the optional register tail. Absent = the mod does not sync. */
  sync?: RegisterSync;
}

// ── Player sync (bifrost-lib docs/invariants/player-sync.md) ─────────────────

/** The `[utf syncJson]` register tail (player-sync spec 3.2). */
export interface RegisterSync {
  fp: string;
  dv: number;
  mods: number;
  items: number;
  cfg: string;
}

/** The sync stamp `{g, v, m}` of a player `.dat` (spec 3.3). */
export interface SyncStamp {
  g: string;
  v: number;
  m?: string;
}

/**
 * `pre_action`: the book before a `/quests` action or a party import (phase6 DESIGN 5.3).
 * `party_export`: one party book for a party merge. Its `uuid` is the team id, and the gz is the
 * quest record that `quests_import_party` gets as its blob.
 */
export type SyncSnapKind = 'shadow' | 'release' | 'pre_sync' | 'pre_action' | 'party_export';

export interface SyncBlockedEntry {
  where: string;
  slot: string;
  id: string;
  reason: string;
  detail?: string;
}

export interface SyncLinkEntry {
  where: string;
  slot: string;
  id: string;
  component: string;
}

export interface SyncWorldDataEntry {
  h: string;
  key: string;
  rawLen?: number;
}

/** Decoded `biforesting:syncsnap` header (spec 3.4). The decoder keeps only well-typed fields. */
export interface SyncSnapHeader {
  kind: SyncSnapKind;
  /** Lowercase. The team id on `party_export`. */
  uuid: string;
  name: string;
  /** From the op params. Absent on shadow snapshots. */
  group?: string;
  v: number;
  moveId?: string;
  /** `pre_action` only: the action (`fresh`, `leave`, `undo`, `party_merge`, ...). */
  action?: string;
  /** `pre_action` only: the id of the local backup the mod took for the same write. */
  backupId?: string;
  fp?: string;
  dv?: number;
  /** Lowercase hex of the gz bytes. */
  sha256: string;
  gzLen: number;
  rawLen?: number;
  blocked: SyncBlockedEntry[];
  links: SyncLinkEntry[];
  worldData: SyncWorldDataEntry[];
  playerData: string[];
  tookMs?: number;
  at?: number;
}

export interface DecodedSyncSnap {
  header: SyncSnapHeader;
  gz: Buffer;
}

/** `biforesting:reg_ack` payload (Ygg → mod, DOWN the same link). */
export interface RegAck {
  accepted: boolean;
  canonicalServerId: string;
  friendlyName: string;
  enabledFeatures: number;
  metricsHz: number;
  questHz: number;
  chunkHz: number;
  serverTimeMillis: number;
  /** min(mod's linkProtocolVersion, ours). */
  negotiatedVersion: number;
  /** Fix ids the mod's runtime switch turns on. Omitted or empty = every fix off. */
  enabledFixes?: string[];
}

// ── Resolved identity of a connected backend ─────────────────────────────────

export interface LinkIdentity {
  /** Raw `serverId` from the hello frame (what the mod was configured with). */
  linkServerId: string;
  /** Resolved modpack tag, or null if unresolved. */
  tag: string | null;
  /** Stats key: `tag` (single instance) or `tag:serverId` (grouped), or the raw id if unresolved. */
  instanceKey: string;
  /** Display name, or null if unresolved. */
  name: string | null;
  /** Pterodactyl serverId of the matched instance, or null. */
  serverId: string | null;
  /** Mongo _id of the matched server doc, or null. */
  serverOid: ObjectId | null;
  /** True when the id matched a known server (by serverId or tag). */
  resolved: boolean;
}

// ── Durable ops (biforesting_ops — the keystone job store) ──────────────────

export type OpState =
  | 'pending'
  | 'dispatched'
  | 'acked'
  | 'waiting_player'
  | 'completed'
  | 'failed'
  | 'expired'
  | 'cancelled';

export interface OpTarget {
  uuid?: string;
  name?: string;
}

export interface OpFlags {
  /** How to handle an offline target: queue for login (default), offline-edit in-JVM, or reject. */
  offlineMode?: 'queue' | 'offline-edit' | 'reject';
  dryRun?: boolean;
  /** Caller confirmed a dangerous or out-of-budget op (requiresConfirm types, tier C profile captures). */
  confirm?: boolean;
  /** restore_inventory: the uuid the snapshot was taken from. Lets it go to a target with another uuid. */
  snapshotOwner?: string;
  /** Compound PARENT op (e.g. account_reset) — never wire-dispatched; children carry the work. */
  compound?: boolean;
}

export interface OpAuditEntry {
  at: Date;
  from: OpState | null;
  to: OpState;
  note?: string;
  /** The mod's code of the answer behind this entry (`server_stopping` on a deferral). */
  code?: string;
}

export interface OpResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  /** Machine-readable failure code from the mod (e.g. `unsupported_op`). */
  code?: string;
  durationMs?: number;
}

/** One durable op in `biforesting_ops`. `_id` is a ULID (time-sortable). */
export interface OpDoc {
  _id: string;
  /** Client-supplied replay guard — POSTing the same key returns the existing op. */
  idempotencyKey?: string;
  instanceKey: string;
  serverTag: string | null;
  type: string;
  params: Record<string, unknown>;
  target: OpTarget | null;
  flags: OpFlags;
  state: OpState;
  attempts: number;
  maxAttempts: number;
  dispatchTimeoutMs: number;
  execTimeoutMs: number;
  notBefore: Date | null;
  expiresAt: Date;
  parentOpId: string | null;
  childIndex: number | null;
  createdBy: string;
  audit: OpAuditEntry[];
  result: OpResult | null;
  createdAt: Date;
  updatedAt: Date;
  dispatchedAt: Date | null;
  ackedAt: Date | null;
  completedAt: Date | null;
  /** The link session the latest dispatch was written to. Absent on older docs. */
  dispatchSessionId?: string | null;
  /**
   * The register bootNonce of that session: the JVM the latest dispatch went to. A `deferred`
   * answer counts only when it comes from this JVM, on any of its connections. Absent on older docs.
   */
  dispatchBootNonce?: string | null;
  /** `deferred` answers so far. They do not count as attempts. Absent on older docs. */
  deferrals?: number;
}

/** A link session as the op layer sees it: where an op goes or where an answer came from. */
export interface OpSession {
  sessionId: string;
  /**
   * The bootNonce of the session's register. Each JVM has its own, and it sends the same one on
   * every connection. Null when the session sent no register.
   */
  bootNonce: string | null;
}

/** Decoded `biforesting:op_res` (UP): ack that an op arrived, then its terminal result. */
export interface OpResMsg {
  opId: string;
  phase: 'ack' | 'result';
  /**
   * result phase only. `deferred`: the server stops, so the op did not run and got no ack.
   * Yggdrasil sends it again to the next link session of that instance.
   */
  status?: 'completed' | 'failed' | 'waiting_player' | 'deferred';
  result?: unknown;
  error?: string;
  /** Machine-readable failure code (e.g. `unsupported_op`) — compound skip logic keys on it. */
  code?: string;
  durationMs?: number;
  /** True when the mod answered from its dedup journal instead of re-executing. */
  journalReplay?: boolean;
}

/** One player of a presence message. */
export interface PresencePlayer {
  uuid: string;
  name: string;
  /** The player's sync stamp on join and snapshot entries (player-sync spec 3.3). Never on quit. */
  sync?: SyncStamp;
}

/** Decoded `biforesting:presence` (UP): join/quit events + full snapshot on link-up. */
export interface PresenceMsg {
  event: 'join' | 'quit' | 'snapshot';
  player: PresencePlayer | null;
  online: PresencePlayer[] | null;
}

// ── Session snapshot (observability) ─────────────────────────────────────────

export interface LinkSessionSnapshot {
  sessionId: string;
  remote: string;
  identity: LinkIdentity | null;
  connectedAt: string;
  lastFrameAt: string | null;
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
  /** Bits granted in the last reg_ack (policy ∩ capabilities). */
  grantedFeatures: number;
  /** True after the session answered an op `deferred`: its server stops, and ops skip it. */
  stopping: boolean;
  /** `biforesting:live` frame counts for this session. */
  live: { up: number; down: number; dropped: number };
}

export interface LinkSnapshot {
  listening: boolean;
  sessions: LinkSessionSnapshot[];
  count: number;
  timestamp: string;
  /** `biforesting:live` totals since boot, drops by reason. */
  live: LiveStats;
}
