import type { Collection, ObjectId, WithId } from 'mongodb';
import { getClient, getDb } from '../../core/database/client.js';
import type { ServerDocument, ShardDocument, StatsHistoryDocument } from './servers.types.js';

const DB_NAME = 'bifrost';

export interface ServerSyncRow {
  _id: ObjectId;
  tag: string;
  serverId: string;
  name: string;
  group?: unknown;
  instanceNumber?: unknown;
}

const HOUR = 3_600_000;

function pickBucket(rangeMs: number): { unit: 'minute' | 'hour' | 'day'; binSize: number } | null {
  const hours = rangeMs / HOUR;
  if (hours <= 2) return null;            // raw
  if (hours <= 12) return { unit: 'minute', binSize: 5 };
  if (hours <= 48) return { unit: 'minute', binSize: 15 };
  if (hours <= 168) return { unit: 'hour', binSize: 1 };
  if (hours <= 720) return { unit: 'hour', binSize: 4 };
  if (hours <= 2160) return { unit: 'hour', binSize: 12 };
  return { unit: 'day', binSize: 1 };
}

export class ServersRepository {
  private _servers?: Collection<ServerDocument>;
  private _shards?: Collection<ShardDocument>;
  private _history?: Collection<StatsHistoryDocument>;

  private get servers(): Collection<ServerDocument> {
    this._servers ??= getClient().db(DB_NAME).collection<ServerDocument>('servers');
    return this._servers;
  }

  private get shards(): Collection<ShardDocument> {
    this._shards ??= getClient().db(DB_NAME).collection<ShardDocument>('shards');
    return this._shards;
  }

  get history(): Collection<StatsHistoryDocument> {
    this._history ??= getDb().collection<StatsHistoryDocument>('server_stats_history');
    return this._history;
  }

  // ── Servers ──────────────────────────────────────────────────────────────

  async findAll(): Promise<WithId<ServerDocument>[]> {
    return this.servers.find({}).toArray();
  }

  async findByTag(tag: string): Promise<WithId<ServerDocument> | null> {
    return this.servers.findOne({ tag });
  }

  /** Bounded, so a caller that must act on a failed read gets the error within seconds. */
  async findByServerId(serverId: string): Promise<WithId<ServerDocument> | null> {
    return this.servers.findOne({ serverId }, { timeoutMS: 5_000 });
  }

  async updateByTag(tag: string, fields: Record<string, unknown>): Promise<boolean> {
    const result = await this.servers.updateMany({ tag }, { $set: fields });
    return result.matchedCount > 0;
  }

  async findAllByTag(tag: string): Promise<WithId<ServerDocument>[]> {
    return this.servers.find({ tag }).toArray();
  }

  /**
   * `group` and `instanceNumber` are Bifrost's instance-group fields; ungrouped servers lack them.
   * With `timeoutMS` a read that hangs fails after it.
   */
  async findAllForSync(timeoutMS?: number): Promise<ServerSyncRow[]> {
    return this.servers
      .find({}, { projection: { _id: 1, tag: 1, serverId: 1, name: 1, group: 1, instanceNumber: 1 }, timeoutMS })
      .toArray() as Promise<ServerSyncRow[]>;
  }

  // ── Shards ───────────────────────────────────────────────────────────────

  async findShardByServerRef(serverOid: ObjectId): Promise<WithId<ShardDocument> | null> {
    return this.shards.findOne({ server: serverOid });
  }

  async findAllShards(): Promise<WithId<ShardDocument>[]> {
    return this.shards.find({}).toArray();
  }

  // ── Stats History ────────────────────────────────────────────────────────

  async findStatsHistory(tag: string, from: Date, to: Date): Promise<StatsHistoryDocument[]> {
    const serverMatch = { $regex: new RegExp(`^${escapeRegex(tag)}(:|$)`) };
    const bucket = pickBucket(to.getTime() - from.getTime());

    if (!bucket) {
      return this.history
        .find({ server: serverMatch, timestamp: { $gte: from, $lte: to } })
        .sort({ timestamp: 1 })
        .toArray();
    }

    const bucketMs = bucketToMs(bucket);

    return this.history
      .aggregate<StatsHistoryDocument>([
        { $match: { server: serverMatch, timestamp: { $gte: from, $lte: to } } },
        { $sort: { timestamp: 1 } },
        {
          $group: {
            _id: { $dateTrunc: { date: '$timestamp', unit: bucket.unit, binSize: bucket.binSize } },
            server: { $first: '$server' },
            status: { $last: '$status' },
            cpu: { $avg: '$cpu' },
            memoryBytes: { $avg: '$memoryBytes' },
            memoryLimitBytes: { $max: '$memoryLimitBytes' },
            diskBytes: { $avg: '$diskBytes' },
            networkRxBytes: { $max: '$networkRxBytes' },
            networkTxBytes: { $max: '$networkTxBytes' },
            uptime: { $max: '$uptime' },
            tps: { $avg: '$tps' },
            players: { $max: '$players' },
            uptimeMs: { $sum: { $ifNull: ['$uptimeDelta', 0] } },
            downtimeEvents: { $sum: { $ifNull: ['$downtimeEvents', 0] } },
          },
        },
        { $sort: { _id: 1 } },
        {
          $project: {
            _id: 0,
            timestamp: '$_id',
            server: 1,
            status: 1,
            cpu: { $round: ['$cpu', 2] },
            memoryBytes: { $round: ['$memoryBytes', 0] },
            memoryLimitBytes: 1,
            diskBytes: { $round: ['$diskBytes', 0] },
            networkRxBytes: 1,
            networkTxBytes: 1,
            uptime: 1,
            tps: { $round: ['$tps', 2] },
            players: 1,
            uptimeMs: 1,
            downtimeEvents: 1,
            uptimePct: {
              $round: [{ $min: [1, { $divide: ['$uptimeMs', bucketMs] }] }, 4],
            },
          },
        },
      ])
      .toArray();
  }

  async findInstanceStatsHistory(instanceKey: string, from: Date, to: Date): Promise<StatsHistoryDocument[]> {
    const bucket = pickBucket(to.getTime() - from.getTime());

    if (!bucket) {
      return this.history
        .find({ server: instanceKey, timestamp: { $gte: from, $lte: to } })
        .sort({ timestamp: 1 })
        .toArray();
    }

    const bucketMs = bucketToMs(bucket);

    return this.history
      .aggregate<StatsHistoryDocument>([
        { $match: { server: instanceKey, timestamp: { $gte: from, $lte: to } } },
        { $sort: { timestamp: 1 } },
        {
          $group: {
            _id: { $dateTrunc: { date: '$timestamp', unit: bucket.unit, binSize: bucket.binSize } },
            server: { $first: '$server' },
            status: { $last: '$status' },
            cpu: { $avg: '$cpu' },
            memoryBytes: { $avg: '$memoryBytes' },
            memoryLimitBytes: { $max: '$memoryLimitBytes' },
            diskBytes: { $avg: '$diskBytes' },
            networkRxBytes: { $max: '$networkRxBytes' },
            networkTxBytes: { $max: '$networkTxBytes' },
            uptime: { $max: '$uptime' },
            tps: { $avg: '$tps' },
            players: { $max: '$players' },
            uptimeMs: { $sum: { $ifNull: ['$uptimeDelta', 0] } },
            downtimeEvents: { $sum: { $ifNull: ['$downtimeEvents', 0] } },
          },
        },
        { $sort: { _id: 1 } },
        {
          $project: {
            _id: 0,
            timestamp: '$_id',
            server: 1,
            status: 1,
            cpu: { $round: ['$cpu', 2] },
            memoryBytes: { $round: ['$memoryBytes', 0] },
            memoryLimitBytes: 1,
            diskBytes: { $round: ['$diskBytes', 0] },
            networkRxBytes: 1,
            networkTxBytes: 1,
            uptime: 1,
            tps: { $round: ['$tps', 2] },
            players: 1,
            uptimeMs: 1,
            downtimeEvents: 1,
            uptimePct: {
              $round: [{ $min: [1, { $divide: ['$uptimeMs', bucketMs] }] }, 4],
            },
          },
        },
      ])
      .toArray();
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function bucketToMs(bucket: { unit: 'minute' | 'hour' | 'day'; binSize: number }): number {
  switch (bucket.unit) {
    case 'minute': return bucket.binSize * 60_000;
    case 'hour': return bucket.binSize * 3_600_000;
    case 'day': return bucket.binSize * 86_400_000;
  }
}
