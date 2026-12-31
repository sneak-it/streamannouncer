import type { User } from 'discord.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { beforeEach, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import { isBotReady, startBot, stopBot } from '../src/server/bot.js';
import { client, database, destroy, exit, heartbeat, intervals, login, makeChannel, poll, ready, resetState, savedMessages, setCommands, trackUser, unlink, useGuild } from './helpers/bot-harness.js';
import { holdTwitch, makeStream, twitch } from './helpers/twitch-api.js';

const MINUTE = 60_000;
const WATCHDOG = MINUTE;
const POLL = 5 * MINUTE;
const BACKUP = 60 * MINUTE;

const backups = () => fs.readdirSync('data').filter(file => /^bot-backup-.*\.db$/.test(file));
const removeBackups = () => { for (const file of backups()) fs.unlinkSync(`data/${file}`); };
const timers = () => intervals.keys().toArray().toSorted((a, b) => a - b);
const channel = makeChannel('channel');

beforeEach(() => {
  resetState();
  trackUser('1');
  twitch.live = [makeStream('1')];
  channel.reset();
  useGuild(channel);
  intervals.clear();
  removeBackups();
  for (const mocked of [destroy, exit, heartbeat, login, setCommands, unlink]) mocked.mock.resetCalls();
});

test('start registers the commands for this guild only', async () => {
  await ready();
  const calls = setCommands.mock.calls.map(call => call.arguments as unknown as [{ name: string }[], string?]);
  assert.deepEqual(calls.map(([commands, guildId]) => [commands.map(command => command.name), guildId]), [
    [['add-streamer', 'remove-streamer', 'list-streamers', 'test-embed'], 'guild'],
    [[], undefined],
  ]);
});

test('start polls, backs up, and starts the timers', async () => {
  await ready();
  assert.equal(isBotReady(), true);
  assert.deepEqual([channel.posted.size, backups().length, timers()], [1, 1, [WATCHDOG, POLL, BACKUP]]);
  assert.equal(heartbeat.mock.calls[0].arguments[0 as never], '/tmp/healthy');
  removeBackups();
  await intervals.get(BACKUP)!();
  assert.equal(backups().length, 1);
});

test('start continues when the commands cannot be registered', async () => {
  setCommands.mock.mockImplementationOnce(async () => { throw new Error('unavailable'); });
  await ready();
  assert.deepEqual(timers(), [WATCHDOG, POLL, BACKUP]);
});

test('start and shutdown continue when backups fail', async (t) => {
  t.mock.method(database, 'backup', async () => { throw new Error('disk full'); });
  await ready();
  await intervals.get(BACKUP)!();
  await stopBot();
  assert.deepEqual([backups().length, destroy.mock.callCount()], [0, 1]);
});

test('backups can be turned off', async () => {
  process.env.BACKUP_ENABLED = 'false';
  await ready();
  assert.deepEqual([timers(), backups()], [[WATCHDOG, POLL], []]);
  await stopBot();
  assert.deepEqual(backups(), []);
});

test('start without a token exits before logging in', async () => {
  const token = process.env.DISCORD_TOKEN;
  delete process.env.DISCORD_TOKEN;
  exit.mock.mockImplementationOnce(() => { throw new Error('exited'); });
  await assert.rejects(startBot(), { message: 'exited' });
  process.env.DISCORD_TOKEN = token;
  assert.deepEqual([exit.mock.calls[0].arguments, login.mock.callCount()], [[1], 0]);
});

test('a Discord error is survived, an invalid session is not', () => {
  client.emit('error', new Error('connection lost'));
  assert.equal(exit.mock.callCount(), 0);
  client.emit('invalidated');
  assert.deepEqual(exit.mock.calls[0].arguments, [1]);
});

test('only the bot itself stays in the user cache', () => {
  Object.assign(client, { user: { id: 'bot' } });
  const { cache } = client.users;
  for (const id of ['bot', 'someone']) cache.set(id, { id } as User);
  cache.sweep(client.options.sweepers!.users!.filter()!);
  assert.deepEqual(cache.keys().toArray(), ['bot']);
});

test('a health file that cannot be written is survived', async () => {
  heartbeat.mock.mockImplementationOnce(() => { throw new Error('read-only'); });
  await assert.doesNotReject(ready());
});

/**
Runs the watchdog this long after `start` and returns whether it restarted the bot.
*/
function watchdogRestarts(clock: { now: number }, now: number) {
  clock.now = now;
  exit.mock.resetCalls();
  void intervals.get(WATCHDOG)?.();
  return exit.mock.callCount() === 1;
}

test('the watchdog restarts the bot more than 11 minutes after the last poll', async (t) => {
  await ready();
  const start = Date.now();
  const clock = { now: start };
  t.mock.method(Date, 'now', () => clock.now);
  await poll();
  assert.equal(watchdogRestarts(clock, start + 11 * MINUTE), false);
  assert.equal(watchdogRestarts(clock, start + 11 * MINUTE + 1), true);
});

for (const stage of ['first poll', 'command registration']) {
  test(`the watchdog covers a ${stage} that hangs`, async (t) => {
    const start = Date.now();
    const clock = { now: start };
    t.mock.method(Date, 'now', () => clock.now);
    const held = holdTwitch();
    const registered = Promise.withResolvers<void>();
    if (stage === 'command registration') setCommands.mock.mockImplementationOnce(() => registered.promise);
    const started = ready();
    if (stage === 'first poll') await held.asked;
    assert.equal(watchdogRestarts(clock, start + 11 * MINUTE), false);
    assert.equal(watchdogRestarts(clock, start + 12 * MINUTE), true);
    registered.resolve();
    held.release();
    await started;
  });
}

test('the watchdog allows a slow start that succeeds', async (t) => {
  const start = Date.now();
  const clock = { now: start };
  t.mock.method(Date, 'now', () => clock.now);
  const held = holdTwitch();
  const started = ready();
  await held.asked;
  clock.now = start + 10 * MINUTE;
  held.release();
  await started;
  assert.equal(watchdogRestarts(clock, start + 12 * MINUTE), false);
});

test('stop clears the timers, backs up, disconnects and removes the health file', async (t) => {
  await ready();
  removeBackups();
  unlink.mock.resetCalls();
  const { existsSync } = fs;
  t.mock.method(fs, 'existsSync', (file: string) => file === '/tmp/healthy' || existsSync(file));
  await stopBot();
  assert.deepEqual([timers(), backups().length, destroy.mock.callCount(), isBotReady()], [[], 1, 1, false]);
  assert.deepEqual(unlink.mock.calls.map(call => call.arguments[0]), ['/tmp/healthy']);
});

test('stop during the first poll keeps one backup and starts nothing new', async () => {
  const held = holdTwitch();
  const started = ready();
  await held.asked;
  const stopping = stopBot();
  await wait(10);
  assert.equal(destroy.mock.callCount(), 0);
  held.release();
  await Promise.all([started, stopping]);
  assert.deepEqual([backups().length, timers(), channel.posted.size, savedMessages()], [1, [], 0, []]);
});

test('stop during the startup backup waits for it, then makes its own', async (t) => {
  const held = Promise.withResolvers<void>();
  const running = { now: 0, most: 0, total: 0 };
  t.mock.method(database, 'backup', async () => {
    running.total += 1;
    running.now += 1;
    running.most = Math.max(running.most, running.now);
    await held.promise;
    running.now -= 1;
  });
  const started = ready();
  await wait(10);
  const stopping = stopBot();
  await wait(10);
  held.resolve();
  await Promise.all([started, stopping]);
  assert.deepEqual([running.total, running.most, timers()], [2, 1, []]);
});

test('stop waits 5 seconds for Twitch, and a late answer posts nothing', async (t) => {
  await ready();
  database.exec('DELETE FROM active_streams');
  const saving = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  t.mock.method(database, 'backup', async () => {
    saving.resolve();
    await saved.promise;
  });
  const waits: number[] = [];
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
    waits.push(ms);
    setImmediate(callback);
  });
  const held = holdTwitch();
  const polling = poll();
  await held.asked;
  const stopping = stopBot();
  await saving.promise;
  held.release();
  await polling;
  saved.resolve();
  await stopping;
  assert.deepEqual([waits, channel.send.mock.callCount(), savedMessages()], [[5000], 1, []]);
});

test('stop between two announcements saves the first and leaves the second for later', async () => {
  twitch.live = [];
  await ready();
  trackUser('2');
  twitch.live = [makeStream('1'), makeStream('2')];
  const stopping = Promise.withResolvers<Promise<void>>();
  const message = { id: 'only', edit: async () => {}, delete: async () => {} };
  channel.send.mock.mockImplementationOnce(async () => {
    stopping.resolve(stopBot());
    return message as never;
  });
  await Promise.all([poll(), stopping.promise]);
  assert.deepEqual([channel.send.mock.callCount(), savedMessages()], [1, ['only']]);
});

test('stop between two deletions leaves the second for later', async () => {
  trackUser('2');
  twitch.live = [makeStream('1'), makeStream('2')];
  await ready();
  twitch.live = [];
  const stopping = Promise.withResolvers<Promise<void>>();
  channel.posted.get('channel-m1')!.delete.mock.mockImplementationOnce(async () => {
    channel.posted.delete('channel-m1');
    stopping.resolve(stopBot());
  });
  await Promise.all([poll(), stopping.promise]);
  assert.deepEqual([channel.posted.keys().toArray(), savedMessages()], [['channel-m2'], ['channel-m2']]);
});
