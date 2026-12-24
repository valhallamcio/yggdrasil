import '../helpers/env.ts';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';

import { startTestMongo, type TestMongo } from '../helpers/mongo.ts';
import { decodeJsonPayload } from '../../src/plugins/biforesting-link/decoders.ts';
import type { InvSnapHeader, LinkIdentity, OpDoc } from '../../src/plugins/biforesting-link/types.ts';

/**
 * restore_inventory from the request to the wire, through the production singletons: the body
 * schema, the controller, `bifrost.players`, the store and the dispatcher. Only the link is a fake.
 */

const OWNER = 'aaaaaaaa-1111-4777-8666-555555555555';
const OTHER = 'bbbbbbbb-1111-4777-8666-555555555555';
const SERVER = 'a0000001';

type Wire = { opId: string; type: string; target: unknown };

let mongo: TestMongo;
let ops: typeof import('../../src/plugins/biforesting-link/ops-runtime.ts');
let inv: typeof import('../../src/plugins/biforesting-link/inv-store.ts');
let schema: typeof import('../../src/domains/biforesting/biforesting.schema.ts');
let controller: InstanceType<(typeof import('../../src/domains/biforesting/biforesting.controller.ts'))['BiforestingController']>;
let disconnect: () => Promise<void>;
let sent: Wire[] = [];

before(async () => {
  mongo = await startTestMongo();
  process.env.MONGODB_URI = mongo.uri;
  process.env.MONGODB_DB_NAME = 'ygg_restore_target_test';
  const bifrost = mongo.client.db('bifrost');
  await bifrost.collection('servers').insertMany([
    { tag: 'arc', serverId: SERVER, name: 'Arcadia' },
    { tag: 'gto', serverId: 'a0000002', name: 'Odyssey' },
  ]);
  // The owner of the snapshots was "Old" and is "New" today. Somebody else has "Old" now. The last
  // three only have the names as a part of theirs.
  await bifrost.collection('players').insertMany([
    { uuid: OWNER, username: 'New' },
    { uuid: OTHER, username: 'Old' },
    ...['New_One', 'The_New', 'Old_One'].map((username, i) => ({ uuid: `cccccccc-1111-4777-8666-55555555555${i}`, username })),
  ]);
  const client = await import('../../src/core/database/client.ts');
  await client.connectDatabase();
  disconnect = client.disconnectDatabase;

  const lm = (await import('../../src/plugins/biforesting-link/link-manager.ts')).biforestingLinkManager;
  ops = await import('../../src/plugins/biforesting-link/ops-runtime.ts');
  inv = await import('../../src/plugins/biforesting-link/inv-store.ts');
  schema = await import('../../src/domains/biforesting/biforesting.schema.ts');
  controller = new (await import('../../src/domains/biforesting/biforesting.controller.ts')).BiforestingController();
  const policy = await import('../../src/plugins/biforesting-link/policy-store.ts');
  await policy.setPolicy('arc', { enabledFeatures: policy.maskForFeatures(['play_transport', 'ops']) }, 'test');

  lm.opSessionFor = (instanceKey) => (instanceKey === 'arc' ? { sessionId: 'arc#1', bootNonce: '1' } : null);
  lm.sendOpDown = (_sessionId, _channel, payload) => {
    const op = decodeJsonPayload(payload) as Wire;
    sent.push(op);
    // The pre-apply snapshot is done at once, a restore waits for its player.
    setImmediate(() => {
      const status = op.type === 'inspect_inventory' ? 'completed' : 'waiting_player';
      void ops.opDispatcher.onOpRes('arc', { opId: op.opId, phase: 'result', status });
    });
    return true;
  };
});
after(async () => {
  await disconnect();
  await mongo.stop();
});

async function snapshot(instanceKey = 'arc'): Promise<string> {
  const header = { uuid: OWNER, name: 'Old', reason: 'quit', dim: 'd', pos: [0, 64, 0], dataVersion: 1, items: [] };
  await inv.saveInvSnapshot({ instanceKey, tag: instanceKey, serverId: SERVER } as LinkIdentity, header as InvSnapHeader, Buffer.from('gz'));
  return String((await inv.listSnapshots(instanceKey, OWNER))[0]!._id);
}

/** POST /:server/ops as the router runs it. Returns the stored op. */
async function restore(snapshotId: string, target: unknown, more: { flags?: object; idempotencyKey?: string } = {}): Promise<OpDoc> {
  sent = [];
  const body = schema.opCreateBodySchema.parse({ type: 'restore_inventory', params: { snapshotId }, target, ...more, flags: { confirm: true, ...more.flags } });
  let data: { data: { op: OpDoc } } | null = null;
  const res = { status: () => res, json: (b: typeof data) => { data = b; return res; } };
  await controller.createOp({ params: { server: SERVER }, body, headers: {} } as unknown as Request, res as unknown as Response);
  return data!.data.op;
}

async function refused(text: RegExp, run: () => Promise<unknown>): Promise<void> {
  const count = (): Promise<number> => mongo.client.db('ygg_restore_target_test').collection('biforesting_ops').countDocuments();
  const before = await count();
  await assert.rejects(run, (err: { statusCode?: number; message: string }) => {
    assert.match(err.message, text);
    assert.equal(err.statusCode, 400);
    return true;
  });
  assert.equal(await count(), before, 'no op, no pre-apply snapshot');
  assert.deepEqual(sent, []);
}

async function waiting(opId: string): Promise<OpDoc> {
  for (let i = 0; i < 500; i++) {
    const op = await ops.opsStore.get(opId);
    if (op?.state === 'waiting_player') return op;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('the restore never waited');
}

test('restore by a name somebody else has today: refused, also with snapshotOwner', async () => {
  const id = await snapshot();
  await refused(/the name Old belongs to bbbbbbbb-/, () => restore(id, { name: 'Old' }));
  await refused(/the name Old belongs to bbbbbbbb-/, () => restore(id, { name: 'Old' }, { flags: { snapshotOwner: OWNER } }));
});

test('restore by the name of today: stored with the uuid, so a later holder of the name does not wake it', async () => {
  const op = await restore(await snapshot(), { name: 'new' });
  assert.deepEqual(op.target, { name: 'new', uuid: OWNER });
  assert.deepEqual(sent.map((w) => [w.type, w.target]), [['inspect_inventory', { uuid: OWNER }], ['restore_inventory', { uuid: OWNER }]]);

  await waiting(op._id);
  await ops.opDispatcher.onPresence('arc', { event: 'join', player: { uuid: OTHER, name: 'New' }, online: null });
  assert.equal((await ops.opsStore.get(op._id))?.state, 'waiting_player');
  await ops.opDispatcher.onPresence('arc', { event: 'join', player: { uuid: OWNER, name: 'Newer' }, online: null });
  assert.deepEqual(sent.filter((w) => w.opId === op._id).map((w) => w.target), [{ uuid: OWNER }, { uuid: OWNER }]);
});

test('restore by uuid: the owner in capitals is fine; another player only with snapshotOwner', async () => {
  const id = await snapshot();
  assert.deepEqual((await restore(id, { uuid: OWNER.toUpperCase(), name: 'Old' })).target, { uuid: OWNER, name: 'Old' });
  assert.deepEqual(sent.at(-1)?.target, { uuid: OWNER });

  await refused(/but the target is bbbbbbbb-/, () => restore(id, { uuid: OTHER }));
  await refused(/but the target is bbbbbbbb-/, () => restore(id, { uuid: OTHER }, { flags: { snapshotOwner: OTHER } }));
  const op = await restore(id, { uuid: OTHER, name: 'Old' }, { flags: { snapshotOwner: OWNER.toUpperCase() } });
  assert.deepEqual([op.target, op.flags.snapshotOwner], [{ uuid: OTHER, name: 'Old' }, OWNER]);
  assert.deepEqual(sent.map((w) => [w.type, w.target]), [['inspect_inventory', { uuid: OTHER }], ['restore_inventory', { uuid: OTHER }]]);
});

test('restore of a snapshot that is gone or of another server: refused at creation', async () => {
  await refused(/not found/, () => restore('65a000000000000000000001', { uuid: OWNER }));
  const foreign = await snapshot('gto');
  await refused(/belongs to gto, not arc/, () => restore(foreign, { uuid: OWNER }));
});

test('restore with a key that has an op: replayed, also when the snapshot is gone', async () => {
  const id = await snapshot();
  const first = await restore(id, { name: 'New' }, { idempotencyKey: 'restore:replay' });
  await mongo.client.db('ygg_restore_target_test').collection('biforesting_inventories').deleteMany({});
  assert.equal((await restore(id, { name: 'New' }, { idempotencyKey: 'restore:replay' }))._id, first._id);
});

test('restore stored before the uuid went in: the wire has the uuid of the snapshot; another uuid without the flag fails', async () => {
  const snapshotId = await snapshot();
  const input = { instanceKey: 'arc', serverTag: 'arc', type: 'restore_inventory', params: { snapshotId }, createdBy: 'test' };
  sent = [];
  const { op: byName } = await ops.opsStore.create({ ...input, target: { name: 'Old' } });
  await ops.opDispatcher.onOpCreated(byName);
  assert.deepEqual(sent.map((w) => w.target), [{ uuid: OWNER }]);

  const { op: foreign } = await ops.opsStore.create({ ...input, target: { uuid: OTHER, name: 'Old' } });
  await ops.opDispatcher.onOpCreated(foreign);
  assert.equal(sent.length, 1);
  assert.equal((await ops.opsStore.get(foreign._id))?.state, 'failed');
});
