import type { WithId } from 'mongodb';
import type { PlayersRepository } from './players.repository.js';
import { PterodactylClient } from '../servers/pterodactyl.client.js';
import { ServersRepository } from '../servers/servers.repository.js';
import { maskPlayer, PrivateSetsCache, withoutKeys, type GateDocLike } from '../servers/private.js';
import { bifrostStateManager } from '../../plugins/bifrost/state-manager.js';
import { binaryToUuid, uuidToBinary } from '../../shared/utils/uuid.js';
import { AppError, NotFoundError } from '../../shared/errors/index.js';
import { playerStatsRecorder } from './player-stats-recorder.js';
import { peakTracker } from './peak-tracker.js';
import type {
  PlayerDocument,
  PlayerDto,
  OnlinePlayerDto,
  PlayerPositionDto,
  LeaderboardEntryDto,
  PlayerHistoryDocument,
  PlayerAnalyticsDto,
} from './players.types.js';
import type { HistoryGranularity } from './players.schema.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let nbtLib: any;

async function getNbt() {
  if (!nbtLib) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const mod = await import('mc-nbt-lib');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    nbtLib = new mod.MinecraftNBT();
  }
  // eslint-disable-next-line @typescript-eslint/no-unsafe-return
  return nbtLib;
}

const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

function normalizeUuid(input: string): string {
  const hex = input.replace(/-/g, '');
  return `${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}`;
}

function earliestDate(rec: Record<string, Date>): Date | null {
  const values = Object.values(rec);
  if (values.length === 0) return null;
  return new Date(Math.min(...values.map((d) => new Date(d).getTime())));
}

function latestDate(rec: Record<string, Date>): Date | null {
  const values = Object.values(rec);
  if (values.length === 0) return null;
  return new Date(Math.max(...values.map((d) => new Date(d).getTime())));
}

function toPlayerDto(doc: WithId<PlayerDocument>, online: boolean, currentServer: string | null, latency: { ping: number } | null): PlayerDto {
  return {
    username: doc.username,
    uuid: binaryToUuid(doc.uuid),
    nickname: doc.nickname ?? null,
    discordId: doc.discord_id ?? null,
    firstSeen: earliestDate(doc.first_seen)?.toISOString() ?? null,
    lastSeen: doc.leave_dates ? (latestDate(doc.leave_dates)?.toISOString() ?? null) : null,
    lastServer: doc.server,
    playtime: doc.playtime,
    online,
    currentServer,
    latency,
  };
}

type ServersReader = Pick<ServersRepository, 'findByTag'> & { findAll(): Promise<GateDocLike[]> };

export class PlayersService {
  private readonly pterodactyl = new PterodactylClient();
  private readonly privateSets: PrivateSetsCache;

  constructor(
    private readonly repo: PlayersRepository,
    private readonly serversRepo: ServersReader = new ServersRepository(),
  ) {
    this.privateSets = new PrivateSetsCache(() => this.serversRepo.findAll());
  }

  // ── Online Players ──────────────────────────────────────────────────

  /** An anonymous caller gets no private server and none of its players. */
  async getOnlinePlayers(authenticated = true): Promise<Record<string, OnlinePlayerDto[]>> {
    const all = bifrostStateManager.getOnlinePlayers();
    if (authenticated) return all;
    return withoutKeys(all, (await this.privateSets.get()).tags);
  }

  // ── Individual Player ─────────────────────────────────────────────

  async getPlayer(nick: string, authenticated = true): Promise<PlayerDto> {
    const doc = await this.requirePlayer(nick);
    const info = bifrostStateManager.getPlayerInfo(doc.username);
    const dto = toPlayerDto(doc, !!info, info?.server ?? null, info ? { ping: info.ping } : null);
    if (authenticated) return dto;
    return maskPlayer(dto, doc.leave_dates, await this.privateSets.get());
  }

  // ── Search ────────────────────────────────────────────────────────

  async searchPlayers(query: string, limit: number): Promise<PlayerDto[]> {
    const docs = await this.repo.searchByUsername(query, limit);
    return docs.map((doc) => {
      const info = bifrostStateManager.getPlayerInfo(doc.username);
      return toPlayerDto(doc, !!info, info?.server ?? null, info ? { ping: info.ping } : null);
    });
  }

  // ── Leaderboard ───────────────────────────────────────────────────

  async getLeaderboard(sort: 'playtime' | 'first_seen', limit: number, tag?: string): Promise<LeaderboardEntryDto[]> {
    if (sort === 'first_seen') {
      const docs = await this.repo.findTopByFirstSeen(limit);
      return docs.map((doc) => ({
        username: doc.username,
        uuid: binaryToUuid(doc.uuid),
        value: earliestDate(doc.first_seen)?.getTime() ?? 0,
      }));
    }

    const docs = await this.repo.findTopByPlaytime(limit, tag);
    return docs.map((doc) => {
      const totalPlaytime = tag
        ? (doc.playtime[tag] ?? 0)
        : Object.values(doc.playtime).reduce((sum, v) => sum + v, 0);
      return {
        username: doc.username,
        uuid: binaryToUuid(doc.uuid),
        value: totalPlaytime,
      };
    });
  }

  // ── History ───────────────────────────────────────────────────────

  async getPlayerHistory(from: Date, to: Date, server?: string, granularity?: HistoryGranularity): Promise<PlayerHistoryDocument[]> {
    const docs = await this.repo.findPlayerHistory(from, to, server, granularity);

    // Append live snapshot if querying up to "now"
    if (to.getTime() >= Date.now() - 120_000) {
      const snapshot = playerStatsRecorder.getCurrentSnapshot();
      const now = new Date();

      if (server === 'all') {
        // Append global + every server
        if (snapshot.global.count > 0) {
          docs.push({ timestamp: now, source: 'global', playerCount: snapshot.global.count, peakPlayerCount: snapshot.global.peakCount, avgPing: 0 });
        }
        for (const [tag, info] of Object.entries(snapshot.servers)) {
          if (info.count > 0) {
            docs.push({ timestamp: now, source: tag, playerCount: info.count, peakPlayerCount: info.peakCount, avgPing: 0 });
          }
        }
      } else {
        const source = server ?? 'global';
        const info = server ? snapshot.servers[server] : snapshot.global;
        if (info && info.count > 0) {
          docs.push({ timestamp: now, source, playerCount: info.count, peakPlayerCount: info.peakCount, avgPing: 0 });
        }
      }
    }

    return docs;
  }

  // ── Analytics ──────────────────────────────────────────────────────

  private analyticsCache = new Map<string, { data: PlayerAnalyticsDto; expiry: number }>();

  async getAnalytics(filter?: string): Promise<PlayerAnalyticsDto> {
    const tag = filter;
    const cacheKey = tag ? `tag:${tag}` : '__global__';
    const cached = this.analyticsCache.get(cacheKey);
    if (cached && cached.expiry > Date.now()) return cached.data;

    const [populationStats, newPlayerCounts, uniqueActive, sessionStats, classification, allTimePeak, weeklyGrowth, retentionCohorts] =
      await Promise.all([
        this.repo.getPopulationStats(tag),
        this.repo.getNewPlayerCounts(tag),
        this.repo.getUniqueActivePlayers(tag),
        this.repo.getSessionStats(tag),
        this.repo.getPlayerClassification(tag),
        this.repo.findAllTimePeak(tag),
        this.repo.getWeeklyGrowth(8, tag),
        this.repo.getRetentionCohorts(8, tag),
      ]);

    // Live data from active player source (keyed by tag).
    const onlinePlayers = bifrostStateManager.getOnlinePlayers();
    const serverCounts: Record<string, number> = {};
    let totalOnline = 0;
    for (const [t, players] of Object.entries(onlinePlayers)) {
      serverCounts[t] = players.length;
      totalOnline += players.length;
    }

    const data: PlayerAnalyticsDto = {
      current: {
        online: tag ? (serverCounts[tag] ?? 0) : totalOnline,
        servers: serverCounts,
      },
      peaks: {
        allTime: allTimePeak,
        lastPeak: peakTracker.getLastPeak(tag),
      },
      population: populationStats,
      newPlayers: newPlayerCounts,
      uniqueActive,
      sessions: sessionStats,
      classification,
      growth: weeklyGrowth,
      retention: retentionCohorts,
    };

    this.analyticsCache.set(cacheKey, { data, expiry: Date.now() + 60_000 });
    return data;
  }

  // ── Player Stats (JSON file) ──────────────────────────────────────

  async getPlayerStats(nick: string, tag: string): Promise<unknown> {
    const { uuid, serverId } = await this.resolvePlayerAndServer(nick, tag);
    try {
      const content = await this.pterodactyl.readFile(serverId, `/world/stats/${uuid}.json`);
      return JSON.parse(content) as unknown;
    } catch (err) {
      if (err instanceof AppError) throw err;
      this.throwPlayerDataNotFound(nick, tag);
    }
  }

  // NOTE (phase 9): the PUT write paths (stats JSON merge, Inventory/Pos NBT rewrites via
  // mc-nbt-lib + Pterodactyl file writes) are GONE — Node never writes .dat again (the scrapped
  // admin-panel corruption lesson). Mutations go through the biforesting ops API, which edits
  // NBT in-JVM on the backend. The GET readers below stay until re-homed onto snapshots/ops.

  // ── Player Inventory (NBT .dat file) ──────────────────────────────

  async getPlayerInventory(nick: string, tag: string): Promise<unknown> {
    const nbtData = await this.readPlayerData(nick, tag);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const mc = await getNbt();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    const inventory = mc.getValue(nbtData, 'Inventory');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    const enderItems = mc.getValue(nbtData, 'EnderItems');
    return { inventory: inventory?.value ?? null, enderItems: enderItems?.value ?? null };
  }

  // ── Player Position (NBT .dat file) ───────────────────────────────

  async getPlayerPosition(nick: string, tag: string): Promise<PlayerPositionDto> {
    const nbtData = await this.readPlayerData(nick, tag);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const mc = await getNbt();

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    const pos = mc.getValue(nbtData, 'Pos');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    const rotation = mc.getValue(nbtData, 'Rotation');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    const dimension = mc.getValue(nbtData, 'Dimension');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    const gameMode = mc.getValue(nbtData, 'playerGameType');

    const posValues = pos?.value?.value ?? [0, 0, 0];
    const rotValues = rotation?.value?.value ?? [0, 0];

    return {
      x: Number(posValues[0]),
      y: Number(posValues[1]),
      z: Number(posValues[2]),
      yaw: Number(rotValues[0]),
      pitch: Number(rotValues[1]),
      dimension: dimension?.value ?? 'minecraft:overworld',
      gameMode: Number(gameMode?.value ?? 0),
    };
  }

  // ── Advancements (JSON file) ──────────────────────────────────────

  async getPlayerAdvancements(nick: string, tag: string): Promise<unknown> {
    const { uuid, serverId } = await this.resolvePlayerAndServer(nick, tag);
    try {
      const content = await this.pterodactyl.readFile(serverId, `/world/advancements/${uuid}.json`);
      return JSON.parse(content) as unknown;
    } catch (err) {
      if (err instanceof AppError) throw err;
      this.throwPlayerDataNotFound(nick, tag);
    }
  }

  // ── Skin ──────────────────────────────────────────────────────────

  getSkinUrl(nick: string, size: number): string {
    return `https://mc-heads.net/avatar/${encodeURIComponent(nick)}/${size}`;
  }

  // ── Helpers ───────────────────────────────────────────────────────

  private throwPlayerDataNotFound(nick: string, tag: string): never {
    throw new NotFoundError('Player data', `${nick}" on server "${tag}`);
  }

  private async requirePlayer(identifier: string): Promise<WithId<PlayerDocument>> {
    const doc = UUID_RE.test(identifier)
      ? await this.repo.findByUuid(uuidToBinary(normalizeUuid(identifier)))
      : await this.repo.findByUsername(identifier);
    if (!doc) throw new NotFoundError('Player', identifier);
    return doc;
  }

  private async resolvePlayerAndServer(nick: string, tag: string): Promise<{ uuid: string; serverId: string }> {
    const player = await this.requirePlayer(nick);
    const uuid = binaryToUuid(player.uuid);

    const server = await this.serversRepo.findByTag(tag);
    if (!server) throw new NotFoundError('Server', tag);

    return { uuid, serverId: server.serverId };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async readPlayerData(nick: string, tag: string): Promise<any> {
    const { uuid, serverId } = await this.resolvePlayerAndServer(nick, tag);
    try {
      const buffer = await this.pterodactyl.readBinaryFile(serverId, `/world/playerdata/${uuid}.dat`);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const mc = await getNbt();
      // eslint-disable-next-line @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
      return mc.parseCompressedNBT(buffer);
    } catch (err) {
      if (err instanceof AppError) throw err;
      this.throwPlayerDataNotFound(nick, tag);
    }
  }
}
