import './helpers/env.ts';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { ObjectId, type Db } from 'mongodb';

/**
 * GET and PUT /v1/biforesting/:server/policy over HTTP, through the real router and error handler.
 * What could not be read answers 503: never an empty policy, never "unknown server". No Mongo: the
 * servers and the policy docs are in-memory fakes. The app modules load after the API key is set.
 */

const KEY = 'policy-rest-key';
const EMPTY = { enabledFeatures: 0, metricsHz: 0, questHz: 0, chunkHz: 0, enabledFixes: [], features: [] };

type Doc = Record<string, unknown> & { instanceKey: string };

let http: Server;
let base: string;
let resolver: (typeof import('../src/plugins/biforesting-link/server-resolver.ts'))['serverResolver'];
let docs: Map<string, Doc>;
let policyDown: boolean;
let serversDown: boolean;
let writes: number;
/** The database goes away right after the next write. */
let downAfterWrite: boolean;

const fakePolicyDb = {
  collection: () => ({
    createIndex: async () => 'instanceKey_1',
    findOne: async (q: { instanceKey: string }) => {
      if (policyDown) throw new Error('server selection timed out');
      return docs.get(q.instanceKey) ?? null;
    },
    findOneAndUpdate: async (q: { instanceKey: string }, u: { $set: object; $setOnInsert: object }) => {
      writes++;
      const doc = { ...u.$setOnInsert, ...docs.get(q.instanceKey), ...u.$set, instanceKey: q.instanceKey };
      docs.set(q.instanceKey, doc);
      policyDown = downAfterWrite;
      return doc;
    },
  }),
} as unknown as Db;

before(async () => {
  process.env.API_KEYS = KEY;
  const { biforestingRouter } = await import('../src/domains/biforesting/biforesting.router.ts');
  const { errorHandler } = await import('../src/middleware/error-handler.ts');
  const { logger } = await import('../src/core/logger/index.ts');
  const { setPolicyDbProvider } = await import('../src/plugins/biforesting-link/policy-store.ts');
  resolver = (await import('../src/plugins/biforesting-link/server-resolver.ts')).serverResolver;
  logger.level = 'silent';
  setPolicyDbProvider(() => fakePolicyDb);
  const app = express();
  app.use(express.json());
  app.use('/v1/biforesting', biforestingRouter);
  app.use(errorHandler);
  http = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => http.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}/v1/biforesting`;
});

beforeEach(async () => {
  docs = new Map([
    ['arc', { instanceKey: 'arc', enabledFeatures: 0x410, metricsHz: 1, questHz: 0, chunkHz: 0, enabledFixes: ['mod-fix-a'] }],
  ]);
  policyDown = false;
  serversDown = false;
  writes = 0;
  downAfterWrite = false;
  // An empty cache of the servers, as after a start of Yggdrasil.
  resolver.setSource(async () => []);
  await resolver.resolve('nobody');
  resolver.setSource(async () => {
    if (serversDown) throw new Error('server selection timed out');
    return ['arc', 'bare'].map((tag) => ({ _id: new ObjectId(), name: tag, tag, serverId: `srv-${tag}` }));
  });
});

after(() => new Promise((resolve) => http.close(resolve)));

async function call(method: 'GET' | 'PUT', server: string, body?: object): Promise<{ status: number; json: Record<string, any> }> {
  const res = await fetch(`${base}/${server}/policy`, {
    method,
    headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

function assertUnavailable(res: { status: number; json: Record<string, any> }, what: RegExp): void {
  assert.equal(res.status, 503);
  assert.equal(res.json['data'], undefined, 'no policy in the answer');
  assert.equal(res.json['error'].code, 'UNAVAILABLE');
  assert.match(res.json['error'].message, what);
  assert.doesNotMatch(res.json['error'].message, /unknown server/i);
  assert.deepEqual(Object.keys(res.json['error']), ['code', 'message']);
  assert.doesNotMatch(JSON.stringify(res.json), /server selection/, 'the database error stays in the log');
}

test('policy GET: the stored policy', async () => {
  const { status, json } = await call('GET', 'srv-arc');
  assert.equal(status, 200);
  assert.deepEqual(json['data'], {
    instanceKey: 'arc',
    resolved: true,
    inheritedFrom: null,
    enabledFeatures: 0x410,
    metricsHz: 1,
    questHz: 0,
    chunkHz: 0,
    enabledFixes: ['mod-fix-a'],
    features: ['play_transport', 'ops'],
    liveSession: false,
  });
});

test('policy GET: a server without a policy doc answers the empty policy', async () => {
  const { status, json } = await call('GET', 'srv-bare');
  assert.equal(status, 200);
  assert.deepEqual(json['data'], { instanceKey: 'bare', resolved: true, inheritedFrom: null, ...EMPTY, liveSession: false });
});

test('policy GET: an unknown server answers resolved false and the empty policy', async () => {
  const { status, json } = await call('GET', 'srv-nobody');
  assert.equal(status, 200);
  assert.deepEqual(json['data'], { instanceKey: 'srv-nobody', resolved: false, inheritedFrom: null, ...EMPTY, liveSession: false });
});

test('policy GET: 503 when the policy cannot be read', async () => {
  policyDown = true;
  assertUnavailable(await call('GET', 'srv-arc'), /^The policy of 'arc' could not be read/);
});

test('policy GET: 503 when the server cannot be looked up', async () => {
  serversDown = true;
  assertUnavailable(await call('GET', 'srv-arc'), /^Server 'srv-arc' could not be read/);
});

test('policy PUT: 503 when the server cannot be looked up, and nothing is written', async () => {
  serversDown = true;
  assertUnavailable(await call('PUT', 'srv-arc', { enabledFixes: [] }), /^Server 'srv-arc' could not be read/);
  assert.equal(writes, 0);
  assert.deepEqual(docs.get('arc')?.['enabledFixes'], ['mod-fix-a']);
});

test('policy PUT: an unknown server stays a 400', async () => {
  const { status, json } = await call('PUT', 'srv-nobody', { enabledFixes: [] });
  assert.equal(status, 400);
  assert.match(json['error'].message, /Unknown server 'srv-nobody'/);
  assert.equal(writes, 0);
});

test('policy PUT: a known server is written', async () => {
  const { status, json } = await call('PUT', 'srv-arc', { enabledFixes: ['mod-fix-b'] });
  assert.equal(status, 200);
  assert.deepEqual([json['data'].enabledFeatures, json['data'].enabledFixes], [0x410, ['mod-fix-b']]);
  assert.equal(writes, 1);
});

test('policy PUT: 200 with what was written when the database goes away right after the write', async () => {
  downAfterWrite = true;
  const { status, json } = await call('PUT', 'srv-arc', { enabledFixes: [] });
  assert.equal(status, 200);
  assert.deepEqual([json['data'].enabledFeatures, json['data'].enabledFixes, json['data'].reAcked], [0x410, [], false]);
  assert.deepEqual(docs.get('arc')?.['enabledFixes'], []);
});
