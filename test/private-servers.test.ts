import './helpers/env.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { isPrivateServer, maskPlayer, privateKeys, privateSetsOf, PrivateSetsCache, packKeyOf, tagOf, withoutKeys } from '../src/domains/servers/private.ts';
import { ServersService } from '../src/domains/servers/servers.service.ts';
import { NotFoundError } from '../src/shared/errors/index.ts';

/**
 * Private servers (Bifrost server-matcher accessGate kind 'allowlist'): an
 * anonymous caller of /v1/servers, /v1/servers/:server, /v1/players and
 * /v1/players/:nick never sees one. A caller with an API key sees everything.
 */

const ALLOW = { kind: 'allowlist', uuids: ['11111111-1111-4111-8111-111111111111'] };
const server = (tag: string, extra: Record<string, unknown> = {}) => ({
  _id: new ObjectId(), tag, name: tag.toUpperCase(), desc: '', color: 'yellow', image: '', genre: '', platform: 'forge',
  server_version: '1.7.10', modpack_version: '1.0', serverId: tag + '-id', early_access: false, excludeFromServerList: false,
  ...extra,
});

function serversRepo(docs: Record<string, unknown>[]) {
  return {
    findAll: async () => docs,
    findAllShards: async () => [],
    findByTag: async (tag: string) => docs.find(d => d.tag === tag) ?? null,
    findShardByServerRef: async () => null,
  };
}

test('private: a doc is private by the allowlist kind alone', () => {
  assert.equal(isPrivateServer({ accessGate: ALLOW }), true);
  assert.equal(isPrivateServer({ accessGate: { kind: 'allowlist' } }), true);
  for (const accessGate of [undefined, null, {}, 'allowlist', { kind: 'network_playtime', hours: 150 }]) {
    assert.equal(isPrivateServer({ accessGate }), false, JSON.stringify(accessGate) ?? 'undefined');
  }
  assert.equal(isPrivateServer(null), false);
});

test('private: a key is hidden only when every doc under it is private', () => {
  const docs = [server('gttw', { accessGate: ALLOW }), server('gtnh'), server('il2', { group: 'il2', accessGate: ALLOW }), server('il2', { group: 'il2' })];
  assert.deepEqual([...privateKeys(docs, tagOf)], ['gttw']);
  assert.deepEqual([...privateKeys(docs, packKeyOf)], ['gttw'], 'a group with one public instance stays');
  const map = { gttw: 1, gtnh: 2 };
  assert.deepEqual(withoutKeys(map, new Set(['gttw'])), { gtnh: 2 });
  assert.equal(withoutKeys(map, new Set()), map);
});

test('private: anonymous /v1/servers and /v1/servers/:server leave a private server out', async () => {
  const docs = [server('gttw', { accessGate: ALLOW }), server('gtnh'), server('ea', { early_access: true }), server('gtff', { excludeFromServerList: true })];
  const svc = new ServersService(serversRepo(docs) as never);
  const anon = await svc.getServers(false) as { tag: string }[];
  assert.deepEqual(anon.map(s => s.tag), ['gtnh', 'gtff'], 'excludeFromServerList is unchanged (not this change)');
  const keyed = await svc.getServers(true) as { tag: string; isPrivate: boolean }[];
  assert.deepEqual(keyed.map(s => s.tag), ['gttw', 'gtnh', 'ea', 'gtff'], 'an API key sees everything');
  assert.deepEqual(keyed.map(s => s.isPrivate), [true, false, false, false], 'and reads the flag, for the Updater');
  assert.ok(!JSON.stringify(keyed).includes(ALLOW.uuids[0]), 'the member list never leaves');

  const unknown = await svc.getServer('nope', false).then(() => null, (e: unknown) => e);
  const hidden = await svc.getServer('gttw', false).then(() => null, (e: unknown) => e);
  assert.ok(unknown instanceof NotFoundError);
  assert.ok(hidden instanceof NotFoundError);
  assert.equal((hidden as Error).message, (unknown as Error).message.replace('nope', 'gttw'), 'the same 404 as a tag nobody registered');
  assert.equal(((await svc.getServer('gttw', true)) as { tag: string }).tag, 'gttw');

  const open = await new ServersService(serversRepo(docs.map(d => ({ ...d, accessGate: null }))) as never).getServers(false) as { tag: string }[];
  assert.deepEqual(open.map(s => s.tag), ['gttw', 'gtnh', 'gtff'], 'no gate: listed as before');
});

// PlayersService pulls in the Bifrost state manager, which opens Mongo and
// timers at import. Its two anonymous paths are getOnlinePlayers (withoutKeys
// over the tag set) and getPlayer (maskPlayer), tested here directly.

const FRIEND_DTO = {
  username: 'Friend', uuid: '11111111-1111-4111-8111-111111111111', nickname: null, discordId: null,
  firstSeen: '2026-01-01T00:00:00.000Z', lastSeen: '2026-11-27T00:00:00.000Z', lastServer: 'gttw',
  playtime: { gttw: 500, gtnh: 200 }, online: true, currentServer: 'gttw', latency: { ping: 20 },
};
const LEAVES = { gtnh: new Date('2026-11-20T00:00:00Z'), gttw: new Date('2026-11-27T00:00:00Z') };

test('private: an anonymous player answer shows no private server, its players or its keys', () => {
  const docs = [server('gttw', { accessGate: ALLOW }), server('gtnh')];
  const sets = privateSetsOf(docs);
  const online = {
    gttw: [{ username: 'Friend', uuid: FRIEND_DTO.uuid, ping: 20 }],
    gtnh: [{ username: 'Stranger', uuid: '22222222-2222-4222-8222-222222222222', ping: 30 }],
  };
  assert.deepEqual(Object.keys(withoutKeys(online, sets.tags)), ['gtnh']);

  const anon = maskPlayer(FRIEND_DTO, LEAVES, sets);
  assert.equal(anon.online, false);
  assert.equal(anon.currentServer, null);
  assert.equal(anon.latency, null);
  assert.equal(anon.lastServer, 'gtnh', 'the last public pack stands in');
  assert.equal(anon.lastSeen, '2026-11-20T00:00:00.000Z');
  assert.deepEqual(anon.playtime, { gtnh: 200 });
  assert.ok(!JSON.stringify(anon).includes('gttw'));
  assert.deepEqual(FRIEND_DTO.playtime, { gttw: 500, gtnh: 200 }, 'the input is not changed');

  const elsewhere = maskPlayer({ ...FRIEND_DTO, currentServer: 'gtnh' }, LEAVES, sets);
  assert.equal(elsewhere.online, true, 'a member on a public pack is online as before');
  assert.equal(elsewhere.currentServer, 'gtnh');

  const none = privateSetsOf(docs.map(d => ({ ...d, accessGate: null })));
  assert.equal(maskPlayer(FRIEND_DTO, LEAVES, none), FRIEND_DTO, 'no private server: the same object');
  assert.equal(withoutKeys(online, none.tags), online);
});

test('private: the private sets are read once per ttl and a failed read fails closed until one worked', async () => {
  let reads = 0;
  let fail = true;
  let now = 1_000;
  const docs = [server('gttw', { accessGate: ALLOW }), server('gtnh')];
  const cache = new PrivateSetsCache(async () => { reads++; if (fail) throw new Error('mongo down'); return docs; }, 30_000, () => now);
  await assert.rejects(cache.get(), /mongo down/);
  fail = false;
  assert.deepEqual([...(await cache.get()).tags], ['gttw']);
  await cache.get();
  assert.equal(reads, 2, 'reused inside the ttl');
  now += 30_000;
  fail = true;
  assert.deepEqual([...(await cache.get()).tags], ['gttw'], 'a failed read reuses the last sets');
  assert.equal(reads, 3);
});
