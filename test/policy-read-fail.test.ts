import './helpers/env.ts';
import { test, before, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { ObjectId, type Db } from 'mongodb';

import { eventBus } from '../src/core/event-bus/index.ts';
import { logger } from '../src/core/logger/index.ts';
import { BiforestingController } from '../src/domains/biforesting/biforesting.controller.ts';
import { ServersRepository } from '../src/domains/servers/servers.repository.ts';
import { getAuthKey } from '../src/plugins/biforesting-link/auth-key.ts';
import { encodeJsonPayload } from '../src/plugins/biforesting-link/decoders.ts';
import { decodeFrame, parseSingleOuterUnit, Reader, Writer } from '../src/plugins/biforesting-link/frame-codec.ts';
import { biforestingLinkManager as lm } from '../src/plugins/biforesting-link/link-manager.ts';
import { getPolicy, maskForFeatures, setPolicyDbProvider, ZERO_POLICY } from '../src/plugins/biforesting-link/policy-store.ts';
import { retryPauseMs } from '../src/plugins/biforesting-link/reg-ack-retry.ts';
import { serverResolver } from '../src/plugins/biforesting-link/server-resolver.ts';

/**
 * A failed database read must never reach a server as an empty policy. No Mongo: the servers and the
 * policy docs are in-memory fakes that can fail or hold a read open. The clock is fake too, and
 * without spread, so each pause has its exact length.
 */

const CAPS = maskForFeatures(['play_transport', 'metrics', 'ops', 'live']);
const GRANT = maskForFeatures(['play_transport', 'ops']);
const NEXT = maskForFeatures(['play_transport', 'metrics', 'ops']);

const KNOWN = [
  { tag: 'arc', serverId: 'srv-arc' },
  { tag: 'bare', serverId: 'srv-bare' },
  { tag: 'zero', serverId: 'srv-zero' },
  { tag: 'onyx', serverId: 'srv-o1' },
  { tag: 'onyx', serverId: 'srv-o2' },
  ...Array.from({ length: 5 }, (_, i) => ({ tag: `many${i}`, serverId: `srv-many${i}` })),
].map((s) => ({ _id: new ObjectId(), name: s.tag, ...s }));

type Doc = { instanceKey: string; enabledFeatures: number; enabledFixes: string[] };
type Servers = typeof KNOWN;

const realSource = (serverResolver as unknown as { source: Parameters<typeof serverResolver.setSource>[0] }).source;

let docs: Map<string, Doc>;
let servers: Servers;
let policyDown: boolean;
let serversDown: boolean;
/** Policy keys whose read gets no answer. It ends only by the signal it was given, as in the driver. */
let hangingKeys: Set<string>;
let serversHang: boolean;
/** The database goes away right after the next policy write. */
let downAfterWrite: boolean;
let policyReads: number;
/** Set: the next policy read waits for the test, then gives what the test says. */
let holdNext: ((read: { resolve: (doc: Doc | null) => void; reject: (err: Error) => void }) => void) | null;

const down = (): Error => new Error('server selection timed out');

interface ReadOptions {
  signal?: AbortSignal;
  timeoutMS?: number;
}
/** What the driver got with each policy read. */
let policyOptions: ReadOptions[];

function hang(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason));
  });
}

const fakePolicyDb = {
  collection: () => ({
    createIndex: async () => 'instanceKey_1',
    findOne: async (q: { instanceKey: string }, opts: ReadOptions = {}) => {
      policyReads++;
      policyOptions.push(opts);
      const hold = holdNext;
      if (hold) {
        holdNext = null;
        return new Promise((resolve, reject) => hold({ resolve, reject }));
      }
      if (hangingKeys.has(q.instanceKey)) return hang(opts.signal);
      if (policyDown) throw down();
      return docs.get(q.instanceKey) ?? null;
    },
    findOneAndUpdate: async (q: { instanceKey: string }, u: { $set: object; $setOnInsert: object }) => {
      const doc = { ...u.$setOnInsert, ...docs.get(q.instanceKey), ...u.$set, instanceKey: q.instanceKey } as Doc;
      docs.set(q.instanceKey, doc);
      policyDown = downAfterWrite;
      return doc;
    },
  }),
} as unknown as Db;

function put(instanceKey: string, enabledFeatures: number, enabledFixes: string[] = []): void {
  docs.set(instanceKey, { instanceKey, enabledFeatures, enabledFixes });
}

function holdPolicyRead(): Promise<{ resolve: (doc: Doc | null) => void; reject: (err: Error) => void }> {
  return new Promise((resolve) => {
    holdNext = resolve;
  });
}

function registerPayload(serverId: string, bootNonce: bigint): Buffer {
  return new Writer()
    .varInt(2)
    .utf(serverId)
    .utf('read-fail-test')
    .varInt(CAPS)
    .utf('node-1')
    .utf('127.0.0.1:25565')
    .long(bootNonce)
    .varInt(2)
    .build();
}

interface Ack {
  accepted: boolean;
  id: string;
  features: number;
  fixes: string[];
}

function readAck(payload: Buffer): Ack {
  const r = new Reader(payload);
  r.varInt();
  const accepted = r.bool();
  const id = r.utf();
  r.utf();
  const features = r.varInt();
  for (let i = 0; i < 3; i++) r.varInt();
  r.long();
  r.varInt();
  const fixes = r.remaining() > 0 ? Array.from({ length: r.varInt() }, () => r.utf()) : [];
  return { accepted, id, features, fixes };
}

/** One game server on the link. It keeps every reg_ack it gets. */
function connect(sessionId: string) {
  const link = {
    sessionId,
    closed: false,
    acks: [] as Ack[],
    register: (serverId: string, bootNonce = 1n) => lm.dispatch(sessionId, 'biforesting:register', registerPayload(serverId, bootNonce)),
    hello: (serverId: string) => lm.dispatch(sessionId, 'biforesting:hello', Buffer.from(serverId)),
    granted: () => lm.getSnapshot().sessions.find((s) => s.sessionId === sessionId)?.grantedFeatures,
  };
  lm.registerSession(
    sessionId,
    {
      writable: () => !link.closed,
      send: (unit: Buffer) => {
        const { channel, frame } = parseSingleOuterUnit(unit);
        if (channel !== 'biforesting:reg_ack') return;
        const decoded = decodeFrame(channel, frame, Date.now(), getAuthKey());
        assert.ok(decoded, 'reg_ack frame verifies');
        link.acks.push(readAck(decoded.payload));
      },
      close: () => {
        link.closed = true;
      },
    },
    '10.0.0.9:1',
  );
  return link;
}

/** Lets every promise that can go on do so. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function pass(ms: number): Promise<void> {
  mock.timers.tick(ms);
  await settle();
}

async function putPolicy(server: string, body: object): Promise<Record<string, unknown>> {
  let out: { data: Record<string, unknown> } | undefined;
  const req = { params: { server }, body, headers: {} } as unknown as Request;
  const res = { json: (b: { data: Record<string, unknown> }) => { out = b; } } as unknown as Response;
  await new BiforestingController().putPolicy(req, res);
  assert.ok(out, 'PUT answered');
  return out.data;
}

/** Every link-up the sinks saw, as `ops:<instanceKey>` and `sync:<instanceKey>`. */
let linkUps: string[];
let warns: string[];
let infos: Array<{ msg: string; fields: Record<string, unknown> }>;

const failureWarns = (): string[] => warns.filter((m) => m.includes('read failed'));
const endLines = (): Array<{ msg: string; fields: Record<string, unknown> }> =>
  infos.filter((l) => /reads work again|no server waits/.test(l.msg));
const registeredLines = (): Array<Record<string, unknown>> => infos.filter((l) => l.msg.includes(': registered ')).map((l) => l.fields);

/** Holds the session's message line with an op_res that is not finished until the test says so. */
function holdLine(sessionId: string): { release: () => Promise<void> } {
  let finish!: () => void;
  lm.setOpSink({
    onOpRes: () => new Promise<void>((resolve) => { finish = resolve; }),
    onPresence: async () => undefined,
    onLinkUp: async (key) => void linkUps.push(`ops:${key}`),
  });
  const handled = lm.dispatch(sessionId, 'biforesting:op_res', encodeJsonPayload(JSON.stringify({ opId: 'x', phase: 'ack' })));
  return {
    release: async () => {
      finish();
      await handled;
      await settle();
    },
  };
}

before(() => setPolicyDbProvider(() => fakePolicyDb));

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_800_000_000_000 });
  mock.method(Math, 'random', () => 0);
  docs = new Map();
  servers = KNOWN;
  policyDown = false;
  serversDown = false;
  hangingKeys = new Set();
  serversHang = false;
  downAfterWrite = false;
  policyReads = 0;
  policyOptions = [];
  holdNext = null;
  put('arc', GRANT, ['mod-fix-a']);
  // Empties the cache of the servers, as a start of Yggdrasil does.
  serverResolver.setSource(async () => []);
  linkUps = [];
  warns = [];
  infos = [];
  mock.method(logger, 'warn', (_: object, msg: string) => void warns.push(msg));
  mock.method(logger, 'info', (fields: Record<string, unknown>, msg: string) => void infos.push({ msg, fields }));
  lm.setOpSink({
    onOpRes: async () => undefined,
    onPresence: async () => undefined,
    onLinkUp: async (key) => void linkUps.push(`ops:${key}`),
  });
  lm.setSyncSink({
    onPresence: async () => undefined,
    onSyncSnap: async () => undefined,
    onLinkUp: async (identity) => void linkUps.push(`sync:${identity.instanceKey}`),
  });
});

beforeEach(async () => {
  await serverResolver.resolve('nobody');
  warns.length = 0;
  serverResolver.setSource(async (signal) => {
    if (serversHang) return hang(signal);
    if (serversDown) throw down();
    return servers;
  });
});

afterEach(() => {
  lm.closeAll();
  lm.setOpSink(null);
  lm.setSyncSink(null);
  mock.timers.reset();
  mock.restoreAll();
});

test('policy read fails at the link: no reg_ack, then one when the read works, with the link-up work once', async () => {
  policyDown = true;
  const s = connect('one');
  await s.register('srv-arc');
  assert.deepEqual(s.acks, [], 'an empty policy never goes out for a failed read');
  assert.equal(s.granted(), 0);
  assert.equal(lm.opSessionFor('arc'), null, 'no op goes to a server without a reg_ack');
  assert.deepEqual(linkUps, []);

  policyDown = false;
  await pass(999);
  assert.deepEqual(s.acks, [], 'the first pause is 1 s');
  await pass(1);
  assert.deepEqual(s.acks, [{ accepted: true, id: 'srv-arc', features: GRANT, fixes: ['mod-fix-a'] }]);
  assert.equal(s.granted(), GRANT);
  assert.deepEqual(linkUps, ['ops:arc', 'sync:arc']);

  await pass(120_000);
  assert.equal(s.acks.length, 1, 'the retry ended');
  assert.deepEqual(linkUps, ['ops:arc', 'sync:arc'], 'the link-up work ran once');
});

test('a long failure: pauses of 1, 2, 4 ... 30 s, one WARN and one INFO', async () => {
  policyDown = true;
  const s = connect('long');
  await s.register('srv-arc');
  assert.equal(policyReads, 1);
  let at = 0;
  for (const pause of [1, 2, 4, 8, 16, 30, 30, 30]) {
    const before = policyReads;
    await pass(pause * 1000 - 1);
    assert.equal(policyReads, before, `no read before the pause of ${pause} s is over`);
    await pass(1);
    assert.equal(policyReads, before + 1, `one read after ${pause} s`);
    at += pause;
  }
  assert.deepEqual(s.acks, []);
  assert.equal(failureWarns().length, 1);
  assert.equal(warns.length, 1, 'no other WARN per try');
  assert.deepEqual(endLines(), []);

  policyDown = false;
  await pass(30_000);
  assert.equal(s.acks.length, 1);
  assert.equal(failureWarns().length, 1);
  assert.deepEqual(endLines().map((l) => l.fields), [{ failedForMs: (at + 30) * 1000, acked: 1 }]);
});

test('the spread only shortens a pause, by a fifth at most', () => {
  mock.method(Math, 'random', () => 0.9999);
  assert.equal(retryPauseMs(0), 800);
  assert.equal(retryPauseMs(20), 24_001);
  mock.method(Math, 'random', () => 0);
  assert.equal(retryPauseMs(20), 30_000);
  assert.equal(retryPauseMs(5000), 30_000);
});

test('many servers in one failure: one WARN and one INFO for all of them', async () => {
  for (let i = 0; i < 5; i++) put(`many${i}`, GRANT);
  policyDown = true;
  const links = Array.from({ length: 5 }, (_, i) => connect(`many#${i}`));
  await Promise.all(links.map((l, i) => l.register(`srv-many${i}`)));
  await pass(1000);
  await pass(2000);
  assert.equal(warns.length, 1);
  policyDown = false;
  await pass(4000);
  assert.ok(links.every((l) => l.acks.length === 1));
  assert.equal(warns.length, 1);
  assert.deepEqual(endLines().map((l) => l.fields), [{ failedForMs: 7000, acked: 5 }]);
});

test('a missing doc and a really empty doc are an answer: sent at once', async () => {
  put('zero', 0);
  const bare = connect('bare');
  const zero = connect('zero');
  await bare.register('srv-bare');
  await zero.register('srv-zero');
  assert.deepEqual(bare.acks, [{ accepted: true, id: 'srv-bare', features: 0, fixes: [] }]);
  assert.deepEqual(zero.acks, [{ accepted: true, id: 'srv-zero', features: 0, fixes: [] }]);
  assert.deepEqual(linkUps, ['ops:bare', 'sync:bare', 'ops:zero', 'sync:zero']);
  await pass(60_000);
  assert.equal(bare.acks.length + zero.acks.length, 2);
  assert.deepEqual(failureWarns(), []);
});

test('resend to a live session while the read fails: nothing goes out, the grant stays, the change comes later', async () => {
  const s = connect('live');
  await s.register('srv-arc');
  linkUps.length = 0;

  put('arc', NEXT);
  policyDown = true;
  assert.equal(await lm.resendRegAck('srv-arc'), false);
  assert.equal(await lm.resendRegAck('arc'), false, 'a second change starts no second retry');
  assert.equal(s.acks.length, 1);
  assert.equal(s.granted(), GRANT, 'the server keeps what it has');
  assert.equal(lm.opSessionFor('arc')?.sessionId, 'live', 'and it goes on taking ops');

  const before = policyReads;
  await pass(1000);
  assert.equal(policyReads, before + 1, 'one retry for the session');
  policyDown = false;
  await pass(2000);
  assert.deepEqual(s.acks.map((a) => a.features), [GRANT, NEXT]);
  assert.equal(s.granted(), NEXT);
  assert.deepEqual(linkUps, ['sync:arc'], 'the sync work of a policy change, not the link-up of a register');
  await pass(60_000);
  assert.equal(s.acks.length, 2);
});

test('a policy change during the retry goes out at once and ends the retry', async () => {
  policyDown = true;
  const s = connect('change');
  await s.register('srv-arc');
  await pass(1000);
  policyDown = false;
  const data = await putPolicy('srv-arc', { enabledFeatures: NEXT });
  assert.equal(data['reAcked'], true);
  await settle();
  assert.deepEqual(s.acks.map((a) => a.features), [NEXT]);
  assert.deepEqual(linkUps, ['ops:arc', 'sync:arc'], 'the link-up work runs after this first reg_ack, once');
  const reads = policyReads;
  await pass(60_000);
  assert.equal(policyReads, reads, 'no retry is left');
  assert.equal(s.acks.length, 1);
});

test('an older read never goes out after a newer one', async () => {
  policyDown = true;
  const s = connect('order');
  await s.register('srv-arc');
  const held = holdPolicyRead();
  await pass(1000);
  const old = await held;
  policyDown = false;
  await putPolicy('srv-arc', { enabledFeatures: NEXT });
  assert.deepEqual(s.acks.map((a) => a.features), [NEXT]);

  old.resolve({ instanceKey: 'arc', enabledFeatures: GRANT, enabledFixes: [] });
  await settle();
  assert.deepEqual(s.acks.map((a) => a.features), [NEXT]);
  assert.equal(s.granted(), NEXT);
  assert.deepEqual(linkUps, ['ops:arc', 'sync:arc']);
});

test('an older read that fails after a newer one went out starts no retry', async () => {
  const s = connect('late-fail');
  const held = holdPolicyRead();
  const registered = s.register('srv-arc');
  const old = await held;
  assert.equal(await lm.resendRegAck('srv-arc'), true);
  old.reject(down());
  await registered;
  await settle();
  assert.equal(s.acks.length, 1);
  assert.deepEqual(linkUps, ['ops:arc', 'sync:arc'], 'the register work still runs');
  await pass(60_000);
  assert.equal(s.acks.length, 1);
  assert.deepEqual(failureWarns(), []);
});

test('an older read that works does not end the retry of a newer one that failed', async () => {
  const s = connect('owed');
  const held = holdPolicyRead();
  const registered = s.register('srv-arc');
  const old = await held;
  put('arc', NEXT);
  policyDown = true;
  assert.equal(await lm.resendRegAck('srv-arc'), false);
  old.resolve({ instanceKey: 'arc', enabledFeatures: GRANT, enabledFixes: [] });
  await registered;
  assert.deepEqual(s.acks.map((a) => a.features), [GRANT]);
  policyDown = false;
  await pass(1000);
  assert.deepEqual(s.acks.map((a) => a.features), [GRANT, NEXT], 'the change still comes');
});

test('a tag change reaches an inheriting sibling although its read fails', async () => {
  put('onyx', GRANT);
  const s = connect('sibling');
  await s.register('srv-o1');
  assert.deepEqual(s.acks.map((a) => a.features), [GRANT]);
  put('onyx', NEXT);
  policyDown = true;
  assert.equal(await lm.resendRegAckInheriting('onyx'), 0);
  assert.equal(s.acks.length, 1);
  policyDown = false;
  await pass(1000);
  assert.deepEqual(s.acks.map((a) => a.features), [GRANT, NEXT]);
});

test('server lookup fails at a cold start: no rejected reg_ack, the real one follows', async () => {
  serversDown = true;
  const s = connect('cold');
  await s.hello('srv-arc');
  await s.register('srv-arc');
  await pass(1000);
  assert.deepEqual(s.acks, []);
  assert.equal(await lm.resendRegAck('srv-arc'), false, 'a resend rejects it neither');
  assert.deepEqual(s.acks, []);
  assert.equal(warns.length, 1, 'one WARN, no "unresolved serverId"');

  serversDown = false;
  await pass(2000);
  assert.deepEqual(s.acks, [{ accepted: true, id: 'srv-arc', features: GRANT, fixes: ['mod-fix-a'] }]);
  assert.deepEqual(linkUps, ['ops:arc', 'sync:arc']);
  assert.equal(lm.getSessionSnapshot('srv-arc')?.identity?.instanceKey, 'arc');
  assert.equal(endLines().length, 1);
});

test('a resend between a failed hello and its register sends no rejected reg_ack', async () => {
  serversDown = true;
  const s = connect('hello-only');
  await s.hello('srv-arc');
  assert.equal(await lm.resendRegAck('srv-arc'), false);
  assert.deepEqual(s.acks, []);
});

test('an unknown server is rejected at once', async () => {
  const s = connect('unknown');
  await s.register('srv-nobody');
  assert.deepEqual(s.acks, [{ accepted: false, id: 'srv-nobody', features: 0, fixes: [] }]);
  assert.deepEqual(linkUps, []);
  await pass(60_000);
  assert.equal(s.acks.length, 1);
  assert.deepEqual(failureWarns(), []);
});

test('a known server links with the cached server doc while the servers cannot be read', async () => {
  const first = connect('cached#1');
  await first.register('srv-arc');
  await pass(61_000);
  serversDown = true;
  const next = connect('cached#2');
  await next.register('srv-arc', 2n);
  assert.deepEqual(next.acks.map((a) => a.accepted), [true]);
});

test('the session closes during the retry: no more reads, no late reg_ack, no link-up work', async () => {
  policyDown = true;
  const s = connect('gone');
  await s.register('srv-arc');
  lm.removeSession('gone');
  assert.match(endLines()[0]!.msg, /no server waits/);
  policyDown = false;
  const reads = policyReads;
  await pass(120_000);
  assert.equal(policyReads, reads);
  assert.deepEqual([s.acks, linkUps], [[], []]);
});

test('a dead socket ends the retry before its close event comes', async () => {
  policyDown = true;
  const s = connect('dead');
  await s.register('srv-arc');
  s.closed = true;
  const reads = policyReads;
  await pass(120_000);
  assert.equal(policyReads, reads);
});

test('the session closes while a read of the retry runs', async () => {
  policyDown = true;
  const s = connect('gone-mid-read');
  await s.register('srv-arc');
  const held = holdPolicyRead();
  await pass(1000);
  const read = await held;
  lm.removeSession('gone-mid-read');
  read.resolve(docs.get('arc')!);
  await settle();
  assert.deepEqual([s.acks, linkUps], [[], []]);
  await pass(120_000);
  assert.deepEqual(s.acks, []);
});

test('a stopping session gets no retry', async () => {
  const s = connect('stopping');
  await s.register('srv-arc');
  policyDown = true;
  await lm.resendRegAck('srv-arc');
  await lm.dispatch('stopping', 'biforesting:op_res', encodeJsonPayload(JSON.stringify({ opId: 'x', phase: 'result', status: 'deferred', code: 'server_stopping' })));
  const reads = policyReads;
  await pass(120_000);
  assert.equal(policyReads, reads, 'the retry ended');
  await lm.resendRegAck('srv-arc');
  const after = policyReads;
  await pass(120_000);
  assert.equal(policyReads, after, 'and no new one starts');
  assert.equal(s.acks.length, 1);
});

test('the next session of the server evicts the waiting one, and only the next one gets the reg_ack', async () => {
  policyDown = true;
  const a = connect('evict#1');
  await a.register('srv-arc', 1n);
  const b = connect('evict#2');
  await b.register('srv-arc', 2n);
  assert.equal(a.closed, true);
  policyDown = false;
  await pass(60_000);
  assert.deepEqual([a.acks.length, b.acks.length], [0, 1]);
  assert.deepEqual(linkUps, ['ops:arc', 'sync:arc']);
});

test('the next session evicts the waiting one also while the servers cannot be read', async () => {
  serversDown = true;
  const a = connect('both#1');
  await a.register('srv-arc', 1n);
  const b = connect('both#2');
  await b.register('srv-arc', 2n);
  assert.deepEqual([a.closed, b.closed], [true, false]);
  serversDown = false;
  await pass(60_000);
  assert.deepEqual([a.acks.length, b.acks.length], [0, 1]);
});

test('a session that waits for its lookup is evicted as soon as the next one registers', async () => {
  serversDown = true;
  const a = connect('raw#1');
  await a.register('srv-arc', 1n);
  serversDown = false;
  const b = connect('raw#2');
  await b.register('srv-arc', 2n);
  assert.equal(a.closed, true);
  assert.deepEqual([a.acks.length, b.acks.length], [0, 1]);
  assert.equal(lm.getSessionByServer('srv-arc')?.sessionId, 'raw#2');
});

test('a late lookup never evicts the newer session of the server', async () => {
  serversDown = true;
  const a = connect('older');
  await a.register('srv-arc', 1n);
  // The newer one says hello first: known by now, but not yet registered.
  serversDown = false;
  const b = connect('newer');
  await b.hello('srv-arc');
  await pass(1000);
  assert.deepEqual([a.closed, b.closed], [true, false]);
  assert.deepEqual(a.acks, []);
  await b.register('srv-arc', 2n);
  assert.equal(b.acks.length, 1);
  assert.deepEqual(linkUps, ['ops:arc', 'sync:arc']);
});

test('a policy read that hangs fails after 15 s, its own doc or the tag doc, and the retry goes on', async () => {
  put('onyx', GRANT);
  for (const [server, key] of [['srv-arc', 'arc'], ['srv-o1', 'onyx']] as const) {
    warns.length = 0;
    hangingKeys.add(key);
    const s = connect(`hang-${key}`);
    void s.register(server);
    await settle();
    await pass(14_999);
    assert.deepEqual(failureWarns(), [], key);
    await pass(1);
    assert.equal(failureWarns().length, 1, key);
    assert.deepEqual(s.acks, []);
    hangingKeys.clear();
    await pass(1000);
    assert.deepEqual(s.acks.map((a) => a.features), [GRANT], key);
  }
});

test('a read of the servers that hangs fails after 15 s, and the retry goes on', async () => {
  serversHang = true;
  const s = connect('hang-servers');
  void s.register('srv-arc');
  await settle();
  await pass(15_000);
  assert.equal(failureWarns().length, 1);
  assert.deepEqual(s.acks, []);
  serversHang = false;
  await pass(1000);
  assert.deepEqual(s.acks.map((a) => a.accepted), [true]);
});

test('the driver gets a signal with each read of the link, never timeoutMS, and none from the other callers', async () => {
  const serverOptions: ReadOptions[] = [];
  const find = (_: object, opts: ReadOptions) => ({ toArray: async () => (serverOptions.push(opts), servers) });
  mock.getter(ServersRepository.prototype as unknown as { servers: object }, 'servers', () => ({ find }));
  serverResolver.setSource(realSource);
  assert.equal((await serverResolver.lookup('srv-o1')).instanceKey, 'onyx:srv-o1');
  await getPolicy('onyx:srv-o1');
  assert.deepEqual([serverOptions.length, policyOptions.length], [1, 2], 'the servers, the own doc and the tag doc');
  await new ServersRepository().findAllForSync();
  const other = serverOptions.pop()!;
  assert.equal(other.signal, undefined);

  await pass(60_000);
  for (const opts of [...serverOptions, ...policyOptions]) assert.equal(opts.signal?.aborted, false, 'a finished read is not aborted later');
  for (const opts of [other, ...serverOptions, ...policyOptions]) assert.equal('timeoutMS' in opts, false);
});

test('a read of the retry that hangs does not keep a later change from the server', async () => {
  policyDown = true;
  const s = connect('hang-retry');
  await s.register('srv-arc');
  hangingKeys.add('arc');
  await pass(1000);
  hangingKeys.clear();
  put('arc', NEXT);
  assert.equal(await lm.resendRegAck('srv-arc'), false);
  policyDown = false;
  await pass(15_000);
  assert.deepEqual(s.acks, []);
  await pass(2000);
  assert.deepEqual(s.acks.map((a) => a.features), [NEXT]);
});

test('PUT: the database goes away right after the write: the answer has what was written, the server gets it later', async () => {
  const s = connect('put');
  await s.register('srv-arc');
  downAfterWrite = true;
  const data = await putPolicy('srv-arc', { enabledFixes: [] });
  assert.deepEqual([data['enabledFeatures'], data['enabledFixes'], data['reAcked']], [GRANT, [], false]);
  assert.deepEqual(s.acks.map((a) => a.fixes), [['mod-fix-a']]);
  policyDown = false;
  await pass(1000);
  assert.deepEqual(s.acks.map((a) => a.fixes), [['mod-fix-a'], []]);
});

test('the register work runs also when the first reg_ack could not be written', async () => {
  const s = connect('half-open');
  s.closed = true;
  await s.register('srv-arc');
  assert.deepEqual(s.acks, []);
  assert.deepEqual(registeredLines().map((l) => l['ackSent']), [false]);
  assert.deepEqual(linkUps, ['ops:arc', 'sync:arc']);
});

test('the late register work waits for the messages before it', async () => {
  policyDown = true;
  const s = connect('in-line');
  await s.register('srv-arc');
  const line = holdLine('in-line');
  policyDown = false;
  await pass(1000);
  assert.equal(s.acks.length, 1, 'the reg_ack itself does not wait');
  assert.deepEqual(linkUps, []);
  await line.release();
  assert.deepEqual(linkUps, ['ops:arc', 'sync:arc']);
});

test('the session closes between its late reg_ack and the register work: no work', async () => {
  policyDown = true;
  const s = connect('gone-after-ack');
  await s.register('srv-arc');
  const line = holdLine('gone-after-ack');
  policyDown = false;
  await pass(1000);
  assert.equal(s.acks.length, 1);
  lm.removeSession('gone-after-ack');
  await line.release();
  assert.deepEqual([linkUps, registeredLines()], [[], []]);
});

test('a resend whose read a newer one overtook says the server has the policy', async () => {
  const s = connect('overtaken');
  await s.register('srv-arc');
  const held = holdPolicyRead();
  const older = lm.resendRegAck('srv-arc');
  const old = await held;
  put('arc', NEXT);
  assert.equal(await lm.resendRegAck('srv-arc'), true);
  old.resolve({ instanceKey: 'arc', enabledFeatures: GRANT, enabledFixes: [] });
  assert.equal(await older, true);
  assert.deepEqual(s.acks.map((a) => a.features), [GRANT, NEXT]);
});

test('the registered line says when the session replaced another one', async () => {
  await connect('dup#1').register('srv-arc', 1n);
  await connect('dup#2').register('srv-arc', 2n);
  assert.deepEqual(registeredLines().map((l) => [l['sessionId'], l['duplicate']]), [['dup#1', false], ['dup#2', true]]);
});

test('a hello whose lookup fails sends no connected event, its register sends the real one', async () => {
  const events: Array<{ instanceKey: string; resolved: boolean }> = [];
  const seen = (e: { instanceKey: string; resolved: boolean }): void => void events.push({ instanceKey: e.instanceKey, resolved: e.resolved });
  eventBus.on('biforesting.link.connected', seen);
  try {
    serversDown = true;
    const s = connect('hello-fails');
    await s.hello('srv-arc');
    await s.register('srv-arc');
    assert.deepEqual(events, []);
    serversDown = false;
    await pass(1000);
    assert.deepEqual(events, [{ instanceKey: 'arc', resolved: true }]);
  } finally {
    eventBus.off('biforesting.link.connected', seen);
  }
});

test('the other readers of the policy stay closed on a failed read', async () => {
  policyDown = true;
  assert.deepEqual(await getPolicy('arc'), ZERO_POLICY);
  serversDown = true;
  assert.equal((await serverResolver.resolve('srv-never-seen')).resolved, false);
});
