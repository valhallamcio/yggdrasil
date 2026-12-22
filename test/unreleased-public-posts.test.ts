import './helpers/env.ts';
import { after, before, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from 'discord.js';
import { config } from '../src/config/index.ts';
import { eventBus } from '../src/core/event-bus/index.ts';
import { DiscordPlugin } from '../src/plugins/discord/index.ts';

/**
 * A server with `unreleased: true` in bifrost.servers gets no post in the
 * public status channel. The staff channel hears about every server.
 */

const STAFF = '111111111111111111';
const PUBLIC = '222222222222222222';

let docs: { serverId: string; tag: string; unreleased?: unknown; early_access?: boolean }[] = [];
let mongoDown = false;
let publicPosts: string[] = [];
let staffPosts: string[] = [];

const plugin = new DiscordPlugin({
  findByServerId: async (serverId: string) => {
    if (mongoDown) throw new Error('mongo down');
    return docs.find(d => d.serverId === serverId) ?? null;
  },
} as never);
plugin.sendWebhook = async (channelId, { content }) => { assert.equal(channelId, PUBLIC); publicPosts.push(content); };
plugin.sendMessage = async (channelId, content) => { assert.equal(channelId, STAFF); staffPosts.push(content); };

before(async () => {
  Object.assign(config, { DISCORD_TOKEN: 'test', DISCORD_SERVER_STATUS_CHANNEL_ID: STAFF, DISCORD_SERVER_STATUS_PUBLIC_CHANNEL_ID: PUBLIC });
  mock.method(Client.prototype, 'login', async () => 'test');
  await plugin.init({} as never, {} as never);
});

after(() => plugin.shutdown());

beforeEach(() => {
  docs = [];
  mongoDown = false;
  publicPosts = [];
  staffPosts = [];
});

const settle = () => new Promise(resolve => setImmediate(resolve));
const crash = (server: string, serverId?: string) =>
  eventBus.emit('server.crashed', { server, serverName: server.toUpperCase(), previousState: 'running', currentState: 'offline', reason: 'crash', serverId });

/** One event of each public kind. */
async function lifecycle(server: string, serverId?: string): Promise<void> {
  const payload = { server, serverName: server.toUpperCase(), serverId };
  eventBus.emit('server.started', payload);
  eventBus.emit('server.stopped', payload);
  crash(server, serverId);
  eventBus.emit('server.recovered', payload);
  await settle();
}

const ALL_FOUR = (name: string) => [
  `🟢 **${name}** is now online!`,
  `🔴 **${name}** has been stopped.`,
  `⚠️ **${name}** went offline unexpectedly. We're on it!`,
  `🟢 **${name}** is back online.`,
];

test('unreleased: no public post, the staff posts stay', async () => {
  docs = [{ serverId: 'aaaa1111', tag: 'atm9e', unreleased: true }];
  await lifecycle('atm9e', 'aaaa1111');
  assert.deepEqual(publicPosts, []);
  assert.deepEqual(staffPosts, ['**ATM9E** (`atm9e`) crashed (running → offline)', '**ATM9E** (`atm9e`) is back online.']);
});

test('unreleased: only the value true hides a server', async () => {
  for (const extra of [{}, { unreleased: false }, { unreleased: null }, { unreleased: 'true' }, { early_access: true }]) {
    publicPosts = [];
    docs = [{ serverId: 'bbbb2222', tag: 'gtnh', ...extra }];
    await lifecycle('gtnh', 'bbbb2222');
    assert.deepEqual(publicPosts, ALL_FOUR('GTNH'), JSON.stringify(extra));
  }
});

test('unreleased: an unknown server, an event without a serverId and a failed read post as before', async () => {
  await lifecycle('gtnh', 'bbbb2222');
  assert.deepEqual(publicPosts, ALL_FOUR('GTNH'), 'no doc');

  publicPosts = [];
  docs = [{ serverId: 'aaaa1111', tag: 'atm9e', unreleased: true }];
  await lifecycle('atm9e');
  assert.deepEqual(publicPosts, ALL_FOUR('ATM9E'), 'the tag alone never hides');

  publicPosts = [];
  mongoDown = true;
  await lifecycle('atm9e', 'aaaa1111');
  assert.deepEqual(publicPosts, ALL_FOUR('ATM9E'), 'mongo down');
});

test('unreleased: the serverId decides between two servers of one tag', async () => {
  docs = [{ serverId: 'cccc3333', tag: 'pri', unreleased: true }, { serverId: 'dddd4444', tag: 'pri' }];
  await lifecycle('pri', 'cccc3333');
  assert.deepEqual(publicPosts, []);
  await lifecycle('pri', 'dddd4444');
  assert.deepEqual(publicPosts, ALL_FOUR('PRI'));
});

test('unreleased: public posts start with the first event after the flag is removed', async () => {
  docs = [{ serverId: 'aaaa1111', tag: 'atm9e', unreleased: true }];
  await lifecycle('atm9e', 'aaaa1111');
  assert.deepEqual(publicPosts, []);
  delete docs[0]!.unreleased;
  await lifecycle('atm9e', 'aaaa1111');
  assert.deepEqual(publicPosts, ALL_FOUR('ATM9E'));
});

test('crash loop: the crash that starts the loop is posted, the next ones are not', async () => {
  docs = [{ serverId: 'eeee5555', tag: 'dh' }];
  const loop = { server: 'dh', serverName: 'DH', serverId: 'eeee5555' };
  crash('dh', 'eeee5555');
  eventBus.emit('server.crash-loop.started', { ...loop, crashCount: 3 });
  crash('dh', 'eeee5555');
  await settle();
  assert.equal(publicPosts.length, 1);
  eventBus.emit('server.crash-loop.ended', loop);
});
