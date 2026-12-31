import type { APIEmbed } from 'discord.js';

import './guard.js';

import fs from 'node:fs';
import { mock } from 'node:test';

import { startBot } from '../../src/server/bot.js';
import database from '../../src/server/database.js';
import { resetTwitch } from './twitch-api.js';

import { Client, Collection, Events } from 'discord.js';

export { default as database } from '../../src/server/database.js';

// bot.ts keeps its client private; login() is where it can be captured.
const captured: { client?: Client } = {};
export const login = mock.method(Client.prototype, 'login', async function (this: Client) {
  captured.client = this;
  return 'token';
});

// Keep the hardcoded /tmp/healthy of a locally running bot untouched.
export const heartbeat = mock.method(fs, 'writeFileSync', () => {});
const { unlinkSync } = fs;
export const unlink = mock.method(fs, 'unlinkSync', (file: string) => { if (file !== '/tmp/healthy') unlinkSync(file); });

export const intervals = new Map<number, () => Promise<void> | void>();
mock.method(globalThis, 'setInterval', (callback: () => void, ms: number) => {
  intervals.set(ms, callback);
  return ms;
});
mock.method(globalThis, 'clearInterval', (ms: number) => { intervals.delete(ms); });
export const exit = mock.method(process, 'exit', () => undefined as never);

await startBot();
export const client = captured.client!;
export const destroy = mock.method(client, 'destroy', async () => {});
export const setCommands = mock.fn(async () => {});
Object.assign(client, { application: { commands: { set: setCommands } } });

/**
Back to an empty database, a silent Twitch and the default environment.
*/
export function resetState() {
  database.pragma('query_only = OFF');
  database.exec('DROP TRIGGER IF EXISTS fail; DELETE FROM tracked_users; DELETE FROM active_streams');
  resetTwitch();
  process.env.DISCORD_CHANNEL_ID = 'channel';
  for (const name of ['DISCORD_ROLE_ID', 'DISCORD_ADMIN_ROLE_ID', 'DISCORD_ANNOUNCEMENT_MESSAGE', 'BACKUP_ENABLED']) delete process.env[name];
}

/**
Tracks Twitch user `id` for Discord user `d<id>`.
*/
export function trackUser(id: string, twitchUsername = `login${id}`) {
  database.prepare('INSERT INTO tracked_users VALUES (?, ?, ?, ?, ?)').run(`d${id}`, twitchUsername, id, 1_700_000_000_000, 'admin');
}

export const trackedNames = () => database.prepare('SELECT twitch_username FROM tracked_users ORDER BY discord_id').pluck().all();
export const savedMessages = () => database.prepare('SELECT message_id FROM active_streams ORDER BY message_id').pluck().all();

export const discordError = (code: number) => Object.assign(new Error(`Discord ${code}`), { code });

interface Payload { content: string; embeds: { toJSON(): APIEmbed }[]; allowedMentions?: object }

export function makeChannel(id: string) {
  let sent = 0;
  const posted = new Map<string, { id: string; edit: ReturnType<typeof mock.fn>; delete: ReturnType<typeof mock.fn> }>();
  const channel = {
    id,
    posted,
    isTextBased: () => true,
    send: mock.fn(async (_payload: Payload) => {
      sent += 1;
      const messageId = `${id}-m${sent}`;
      const message = { id: messageId, edit: mock.fn(async () => {}), delete: mock.fn(async () => { posted.delete(messageId); }) };
      posted.set(messageId, message);
      return message;
    }),
    messages: {
      fetch: mock.fn(async (messageId: string) => {
        const message = posted.get(messageId);
        if (!message) throw discordError(10_008);
        return message;
      }),
    },
    reset() {
      sent = 0;
      posted.clear();
      for (const mocked of [channel.send, channel.messages.fetch]) {
        mocked.mock.restore();
        mocked.mock.resetCalls();
      }
    },
  };
  return channel;
}

export function useGuild(...channels: ReturnType<typeof makeChannel>[]) {
  const cache = new Collection<string, unknown>(channels.map(channel => [channel.id, channel]));
  const guild = {
    channels: {
      cache,
      fetch: mock.fn(async (id: string) => {
        if (!cache.has(id)) throw discordError(10_003);
        return cache.get(id);
      }),
    },
    members: { fetch: mock.fn(async (_options: unknown) => new Collection<string, unknown>()) },
  };
  client.guilds.cache.set('guild', guild as never);
  return guild;
}

export const ready = () => client.listeners(Events.ClientReady)[0]() as unknown as Promise<void>;
export const poll = async () => { await intervals.get(5 * 60 * 1000)!(); };

export async function runCommand(commandName: string, { user, username = null, ...overrides }: { user?: string; username?: string | null; [property: string]: unknown } = {}) {
  const interaction = {
    commandName,
    deferred: false,
    replied: false,
    guildId: 'guild',
    guild: client.guilds.cache.get('guild'),
    user: { id: 'admin' },
    member: { roles: { cache: new Collection() } },
    memberPermissions: { has: () => true },
    isChatInputCommand: () => true,
    options: {
      getUser: () => user ? { id: user, toString: () => `<@${user}>` } : null,
      getString: () => username,
    },
    deferReply: mock.fn(async () => { interaction.deferred = true; }),
    editReply: mock.fn(async (_payload: { content?: string; embeds?: unknown[]; components?: unknown[] }): Promise<unknown> => ({})),
    reply: mock.fn(async (_payload: unknown) => {}),
    followUp: mock.fn(async (_payload: unknown) => {}),
    ...overrides,
  };
  await (client.listeners(Events.InteractionCreate)[0] as (interaction: unknown) => Promise<void>)(interaction);
  return interaction;
}
