/**
 * Private servers (Bifrost server-matcher, ghost-2026-11): a server doc whose
 * `accessGate` is `{ kind: 'allowlist', uuids }`. Only its members may know it
 * exists, so anonymous callers never see the server, its players or its
 * per-pack keys. Callers with an API key see everything, as before.
 */

export interface GateDocLike {
  tag?: string;
  group?: unknown;
  accessGate?: unknown;
}

export function isPrivateServer(doc: GateDocLike | null | undefined): boolean {
  const gate = doc?.accessGate;
  return !!gate && typeof gate === 'object' && (gate as { kind?: unknown }).kind === 'allowlist';
}

/**
 * Keys whose every doc is private. A key a public doc shares stays, so a
 * public instance of a tag keeps it.
 */
export function privateKeys(docs: readonly GateDocLike[], keyOf: (doc: GateDocLike) => string | undefined): Set<string> {
  const hidden = new Set<string>();
  const shown = new Set<string>();
  for (const doc of docs) {
    const key = keyOf(doc);
    if (!key) continue;
    (isPrivateServer(doc) ? hidden : shown).add(key);
  }
  for (const key of shown) hidden.delete(key);
  return hidden;
}

/** Bifrost keys per-pack player fields (`playtime`, `first_seen`) by the group, else the tag. */
export function packKeyOf(doc: GateDocLike): string | undefined {
  return (typeof doc.group === 'string' && doc.group) || doc.tag;
}

export function tagOf(doc: GateDocLike): string | undefined {
  return doc.tag;
}

/** The map without the hidden keys. The same object when nothing is hidden. */
export function withoutKeys<T extends Record<string, unknown>>(map: T, hidden: ReadonlySet<string>): T {
  if (hidden.size === 0 || !map || typeof map !== 'object') return map;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(map)) if (!hidden.has(key)) out[key] = value;
  return out as T;
}

export interface PrivateSets {
  /** Tags whose every server is private: the live player list groups by tag. */
  tags: Set<string>;
  /** Pack keys (group, else tag) whose every server is private: player docs key playtime by them. */
  keys: Set<string>;
}

export function privateSetsOf(docs: readonly GateDocLike[]): PrivateSets {
  return { tags: privateKeys(docs, tagOf), keys: privateKeys(docs, packKeyOf) };
}

/**
 * The private sets of the server registry, read at most once per `ttlMs`. A
 * failed read reuses the last sets. With none yet it throws, so an anonymous
 * read fails closed.
 */
export class PrivateSetsCache {
  private last: { at: number; sets: PrivateSets } | null = null;

  constructor(
    private readonly readAll: () => Promise<readonly GateDocLike[]>,
    private readonly ttlMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<PrivateSets> {
    const last = this.last;
    if (last && this.now() - last.at < this.ttlMs) return last.sets;
    try {
      const sets = privateSetsOf(await this.readAll());
      this.last = { at: this.now(), sets };
      return sets;
    } catch (err) {
      if (last) return last.sets;
      throw err;
    }
  }
}

/** The fields of a player answer that can name a server. */
export interface PlayerViewLike {
  lastSeen: string | null;
  lastServer: string;
  playtime: Record<string, number>;
  online: boolean;
  currentServer: string | null;
  latency: { ping: number } | null;
}

/**
 * A player answer for an anonymous caller. A player on a private server reads
 * as offline, private pack keys leave `playtime`, and the last visit to a
 * public pack stands in for `lastServer` and `lastSeen`. Nothing private: the
 * same object.
 */
export function maskPlayer<T extends PlayerViewLike>(dto: T, leaveDates: Record<string, Date> | null | undefined, sets: PrivateSets): T {
  const hidden = new Set([...sets.tags, ...sets.keys]);
  if (hidden.size === 0) return dto;
  const leaves = leaveDates ? withoutKeys(leaveDates, hidden) : null;
  let lastPublic = '';
  let lastAt = -Infinity;
  for (const [key, at] of Object.entries(leaves ?? {})) {
    const t = new Date(at).getTime();
    if (t > lastAt) { lastAt = t; lastPublic = key; }
  }
  const hiddenNow = dto.currentServer !== null && sets.tags.has(dto.currentServer);
  return {
    ...dto,
    lastSeen: leaves ? (Number.isFinite(lastAt) ? new Date(lastAt).toISOString() : null) : dto.lastSeen,
    lastServer: dto.lastServer && hidden.has(dto.lastServer) ? lastPublic : dto.lastServer,
    playtime: dto.playtime ? withoutKeys(dto.playtime, hidden) : dto.playtime,
    online: hiddenNow ? false : dto.online,
    currentServer: hiddenNow ? null : dto.currentServer,
    latency: hiddenNow ? null : dto.latency,
  };
}
