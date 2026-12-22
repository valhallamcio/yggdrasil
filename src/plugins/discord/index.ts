import type { Plugin } from '../types.js';
import type { Express } from 'express';
import type { Server as HttpServer } from 'node:http';
import { config } from '../../config/index.js';
import { eventBus } from '../../core/event-bus/index.js';
import { logger } from '../../core/logger/index.js';
import { ServersRepository } from '../../domains/servers/servers.repository.js';
import { AnnouncementsMirror, resolveMirrorDbName, type MirrorMessage } from './announcements-mirror.js';

// discord.js is an optional dependency — install with: npm install discord.js
// It is only imported when PLUGIN_DISCORD=true

const WEBHOOK_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

/** Minimal interface for what we use from a discord.js Webhook. */
interface DiscordWebhook {
  token: string | null;
  send(message: { content: string; username?: string; avatarURL?: string }): Promise<unknown>;
}

/** Minimal interface for what we use from a discord.js TextChannel. */
interface DiscordTextChannel {
  isTextBased(): true;
  send(content: string): Promise<unknown>;
  fetchWebhooks(): Promise<{ find(fn: (wh: DiscordWebhook) => boolean): DiscordWebhook | undefined }>;
  createWebhook(opts: { name: string; avatar?: string }): Promise<DiscordWebhook>;
}

interface CachedWebhook {
  webhook: DiscordWebhook;
  cachedAt: number;
}

export class DiscordPlugin implements Plugin {
  readonly name = 'discord';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private client: any;
  private readonly webhookCache = new Map<string, CachedWebhook>();
  private readonly crashLoopServers = new Set<string>();

  constructor(private readonly servers: Pick<ServersRepository, 'findByServerId'> = new ServersRepository()) {}

  async init(_app: Express, _server: HttpServer): Promise<void> {
    if (!config.DISCORD_TOKEN) {
      throw new Error('PLUGIN_DISCORD=true but DISCORD_TOKEN is not set');
    }

    // Dynamic import keeps discord.js out of the startup path when plugin is disabled
    const { Client, GatewayIntentBits, Partials } = await import('discord.js');

    // Partials only when the announcements mirror is on: without them an edit
    // or a delete of a message older than the cache emits nothing at all, and
    // with the mirror off they would just widen what the gateway delivers.
    /* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
    const partials: unknown[] = config.ANNOUNCEMENTS_MIRROR_ENABLED ? [Partials.Message, Partials.Channel] : [];
    /* eslint-enable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */

    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
      ],
      partials,
    });

    // Discord events → internal events
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    this.client.on('interactionCreate', () => {
      // TODO: dispatch to slash command handlers in commands/
      logger.warn({ plugin: this.name }, 'Interaction received but no handler is registered');
    });

    this.registerAnnouncementsMirror();

    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    await this.client.login(config.DISCORD_TOKEN);
    logger.info({ plugin: this.name }, 'Discord bot connected');

    // Subscribe to donation events and relay to Discord via channel webhooks
    eventBus.on('donation.received', ({ channelId, message }) => {
      void this.sendWebhook(channelId, { content: message });
    });

    // Subscribe to server crash/recovery events
    eventBus.on('server.crashed', ({ server, serverName, previousState, currentState, reason, serverId }) => {
      const channelId = config.DISCORD_SERVER_STATUS_CHANNEL_ID;
      if (!channelId) return;
      if (this.crashLoopServers.has(server)) return;

      const labels: Record<string, string> = {
        'crash':               'crashed',
        'console-crash':       'crashed (detected from console)',
        'startup-crash':       'crashed during startup',
        'startup-lost':        'lost during startup',
        'unexpected-restart':  'restarted unexpectedly',
        'restart-during-stop': 'restarted during shutdown',
        'stuck-starting':      'stuck starting',
        'stuck-stopping':      'stuck stopping',
        'stop-lost':           'lost during shutdown',
      };

      void this.sendMessage(
        channelId,
        `**${serverName}** (\`${server}\`) ${labels[reason] ?? 'encountered an issue'} (${previousState} → ${currentState})`,
      );

      // Public channel: generic, friendly wording (no internal state leak).
      void this.postPublic(`⚠️ **${serverName}** went offline unexpectedly. We're on it!`, server, serverId);
    });

    eventBus.on('server.recovered', ({ server, serverName, serverId }) => {
      const channelId = config.DISCORD_SERVER_STATUS_CHANNEL_ID;
      if (channelId && !this.crashLoopServers.has(server)) {
        void this.sendMessage(channelId, `**${serverName}** (\`${server}\`) is back online.`);
      }
      void this.postPublic(`🟢 **${serverName}** is back online.`, server, serverId);
    });

    eventBus.on('server.started', ({ server, serverName, serverId }) => {
      void this.postPublic(`🟢 **${serverName}** is now online!`, server, serverId);
    });

    eventBus.on('server.stopped', ({ server, serverName, serverId }) => {
      void this.postPublic(`🔴 **${serverName}** has been stopped.`, server, serverId);
    });

    eventBus.on('server.crash-loop.started', ({ server, serverName, crashCount }) => {
      this.crashLoopServers.add(server);
      const channelId = config.DISCORD_SERVER_STATUS_CHANNEL_ID;
      if (!channelId) return;
      void this.sendMessage(channelId, `**${serverName}** (\`${server}\`) is crash looping (${crashCount} crashes in 15 min).`);
    });

    eventBus.on('server.crash-loop.ended', ({ server, serverName }) => {
      this.crashLoopServers.delete(server);
      const channelId = config.DISCORD_SERVER_STATUS_CHANNEL_ID;
      if (!channelId) return;
      void this.sendMessage(channelId, `**${serverName}** (\`${server}\`) is no longer crash looping.`);
    });
  }

  /**
   * Mirrors `#announcements` posts into Bifrost's `notices` so players who are
   * not in Discord read them in game. Off unless both config keys are set (the
   * schema refuses `enabled` without a channel), and the gateway client is the
   * one above — never a second connection.
   */
  private registerAnnouncementsMirror(): void {
    const channelId = config.ANNOUNCEMENTS_MIRROR_CHANNEL_ID;
    if (!config.ANNOUNCEMENTS_MIRROR_ENABLED || !channelId) return;

    // The DB Bifrost's `notices` collection lives in, resolved the way
    // Bifrost resolves its own: explicit override, then Bifrost's
    // MONGODB_DATABASE, then Bifrost's code default.
    const dbName = resolveMirrorDbName();
    const mirror = new AnnouncementsMirror({
      channelId,
      prefix: config.ANNOUNCEMENTS_MIRROR_PREFIX,
      weight: config.ANNOUNCEMENTS_MIRROR_WEIGHT,
      ttlDays: config.ANNOUNCEMENTS_MIRROR_TTL_DAYS,
      dbName,
    });

    /* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */
    this.client.on('messageCreate', (message: MirrorMessage) => {
      void mirror.onCreate(message);
    });
    this.client.on('messageUpdate', (_old: MirrorMessage, updated: MirrorMessage) => {
      void mirror.onUpdate(updated);
    });
    this.client.on('messageDelete', (message: MirrorMessage) => {
      void mirror.onDelete(message);
    });
    this.client.on('messageDeleteBulk', (messages: { values(): Iterable<MirrorMessage> }) => {
      for (const message of messages.values()) void mirror.onDelete(message);
    });
    /* eslint-enable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */

    logger.info({ plugin: this.name, channelId, dbName }, 'Announcements mirror enabled');
  }

  /**
   * Posts a friendly, branded announcement to the public server-status channel.
   * Suppressed during a crash loop (same `crashLoopServers` guard as the staff
   * path) so a flapping server doesn't spam the public channel. An unreleased
   * server gets no public post.
   */
  private async postPublic(content: string, serverTag: string, serverId?: string): Promise<void> {
    const channelId = config.DISCORD_SERVER_STATUS_PUBLIC_CHANNEL_ID;
    if (!channelId) return;
    // Before the await: the crash that starts a loop is still posted.
    if (this.crashLoopServers.has(serverTag)) return;
    if (await this.isUnreleased(serverId)) return;
    // Distinct identity for status posts; avatar falls back to the generic
    // webhook avatar / bot avatar inside sendWebhook when unset.
    void this.sendWebhook(channelId, {
      content,
      username: config.DISCORD_SERVER_STATUS_WEBHOOK_USERNAME,
      avatarURL: config.DISCORD_SERVER_STATUS_WEBHOOK_AVATAR_URL,
    });
  }

  /**
   * A hidden build before its launch. Read at each event, because the launch
   * removes the field, and by serverId, because servers can share a tag. An
   * unknown server or a failed read counts as released: an outage never goes quiet.
   */
  private async isUnreleased(serverId: string | undefined): Promise<boolean> {
    if (!serverId) return false;
    try {
      return (await this.servers.findByServerId(serverId))?.unreleased === true;
    } catch (err) {
      logger.warn({ err, serverId }, 'Could not read the unreleased flag, posting publicly');
      return false;
    }
  }

  async sendMessage(channelId: string, content: string): Promise<void> {
    if (!this.client) return;
    try {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
      const channel = await this.client.channels.fetch(channelId) as DiscordTextChannel | null;
      if (channel?.isTextBased()) {
        await channel.send(content);
      }
    } catch (err) {
      logger.error({ err, channelId }, 'Failed to send Discord message');
    }
  }

  async sendWebhook(
    channelId: string,
    message: { content: string; username?: string; avatarURL?: string }
  ): Promise<void> {
    if (!this.client) return;
    try {
      const webhook = await this.getWebhook(channelId);
      if (!webhook) return;
      // Always pin a fixed brand identity per-message. Without this, Discord
      // renders the post using the webhook's stored name/avatar (whatever it was
      // last named), which often looks wrong.
      await webhook.send({
        ...message,
        username: message.username ?? config.DISCORD_WEBHOOK_USERNAME,
        avatarURL:
          message.avatarURL ??
          config.DISCORD_WEBHOOK_AVATAR_URL ??
          // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
          (this.client.user?.displayAvatarURL() as string | undefined),
      });
    } catch (err) {
      logger.error({ err, channelId }, 'Failed to send Discord webhook message');
    }
  }

  private async getWebhook(channelId: string): Promise<DiscordWebhook | null> {
    const cached = this.webhookCache.get(channelId);
    if (cached && Date.now() - cached.cachedAt < WEBHOOK_CACHE_TTL_MS) {
      return cached.webhook;
    }
    // Evict stale entry
    if (cached) this.webhookCache.delete(channelId);

    try {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
      const channel = await this.client.channels.fetch(channelId) as DiscordTextChannel | null;
      if (!channel?.isTextBased()) {
        logger.error({ channelId }, 'Discord channel not found or not text-based');
        return null;
      }

      const webhooks = await channel.fetchWebhooks();
      let webhook = webhooks.find((wh) => wh.token !== null) ?? null;

      if (!webhook) {
        logger.info({ channelId }, 'Creating webhook for Discord channel');
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        webhook = await channel.createWebhook({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          name: (this.client.user?.username as string | undefined) ?? 'Yggdrasil',
          // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
          avatar: this.client.user?.displayAvatarURL() as string | undefined,
        });
        logger.info({ channelId }, 'Webhook created for Discord channel');
      }

      this.webhookCache.set(channelId, { webhook, cachedAt: Date.now() });
      return webhook;
    } catch (err) {
      logger.error({ err, channelId }, 'Failed to get or create Discord webhook');
      return null;
    }
  }

  async shutdown(): Promise<void> {
    this.webhookCache.clear();
    if (this.client) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
      await this.client.destroy();
    }
    logger.info({ plugin: this.name }, 'Discord bot disconnected');
  }
}
