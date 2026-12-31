import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { database, discordError, makeChannel, ready, resetState, runCommand, trackedNames, trackUser, useGuild } from './helpers/bot-harness.js';
import { answerWith, fetchMock, makeStream, makeUser, twitch } from './helpers/twitch-api.js';

import { Collection } from 'discord.js';

const DENIED = 'You do not have permission to use this command.';
const ALLOWED = 'There are currently no tracked streamers.';
const INVALID = 'Invalid Twitch username format. It must be 3-25 characters long and contain only letters, numbers, and underscores.';

type Options = Parameters<typeof runCommand>[1];
const expired = async () => { throw discordError(10_062); };
const withRole = (role: string) => ({ roles: { cache: new Collection([[role, {}]]) } });

/**
Runs a command and returns the text of its only reply.
*/
async function replyTo(commandName: string, options?: Options) {
  const { deferReply, editReply } = await runCommand(commandName, options);
  assert.equal(deferReply.mock.callCount(), 1);
  assert.equal(editReply.mock.callCount(), 1);
  return editReply.mock.calls[0].arguments[0].content;
}

const channel = makeChannel('channel');
useGuild(channel);
await ready();

beforeEach(() => {
  resetState();
  twitch.users = [makeUser('1', { login: 'abc' })];
  fetchMock.mock.resetCalls();
  channel.reset();
  useGuild(channel);
});

test('permission: administrators, only in the home guild', async () => {
  assert.equal(await replyTo('list-streamers'), ALLOWED);
  assert.equal(await replyTo('list-streamers', { guildId: 'other' }), DENIED);
});

test('permission: without an admin role, only administrators', async () => {
  assert.equal(await replyTo('list-streamers', { memberPermissions: { has: () => false } }), DENIED);
  assert.equal(await replyTo('list-streamers', { memberPermissions: null }), DENIED);
});

test('permission: the admin role is enough, only in the home guild', async () => {
  process.env.DISCORD_ADMIN_ROLE_ID = ' mods ';
  const guild = useGuild(channel);
  const moderator = { memberPermissions: { has: () => false }, member: withRole('mods') };
  assert.equal(await replyTo('list-streamers', moderator), ALLOWED);
  assert.equal(await replyTo('list-streamers', { ...moderator, guildId: 'other' }), DENIED);
  assert.equal(guild.members.fetch.mock.callCount(), 0);
});

test('permission: incomplete role data is checked with Discord', async () => {
  process.env.DISCORD_ADMIN_ROLE_ID = 'mods';
  const guild = useGuild(channel);
  const member = { memberPermissions: { has: () => false }, member: { roles: ['raw'] } };
  guild.members.fetch.mock.mockImplementation(async () => withRole('mods') as never);
  assert.equal(await replyTo('list-streamers', member), ALLOWED);
  guild.members.fetch.mock.mockImplementation(async () => withRole('other') as never);
  assert.equal(await replyTo('list-streamers', member), DENIED);
  guild.members.fetch.mock.mockImplementation(async () => { throw new Error('unavailable'); });
  assert.equal(await replyTo('list-streamers', member), DENIED);
});

test('every command is refused without permission', async () => {
  trackUser('7');
  for (const command of ['add-streamer', 'remove-streamer', 'list-streamers', 'test-embed']) {
    assert.equal(await replyTo(command, { user: 'd7', username: 'abc', guildId: 'other' }), DENIED);
  }
  assert.deepEqual(trackedNames(), ['login7']);
  assert.equal(channel.send.mock.callCount(), 0);
});

test('add-streamer links a user, ignoring upper case', async () => {
  assert.equal(await replyTo('add-streamer', { user: 'd1', username: 'ABC' }), 'Successfully linked Twitch account **abc** to <@d1>!');
  assert.deepEqual(database.prepare('SELECT discord_id, twitch_username, twitch_id, added_by FROM tracked_users').all(), [
    { discord_id: 'd1', twitch_username: 'abc', twitch_id: '1', added_by: 'admin' },
  ]);
});

test('add-streamer replaces the link of the same Discord user', async () => {
  trackUser('1', 'old');
  await replyTo('add-streamer', { user: 'd1', username: 'abc' });
  assert.deepEqual(trackedNames(), ['abc']);
});

test('add-streamer refuses a Twitch account that belongs to someone else', async () => {
  trackUser('1', 'abc');
  assert.match(String(await replyTo('add-streamer', { user: 'd2', username: 'abc' })), /already linked to <@d1>/);
  assert.deepEqual(trackedNames(), ['abc']);
});

test('add-streamer reports an unknown Twitch user', async () => {
  assert.equal(await replyTo('add-streamer', { user: 'd1', username: 'nobody' }), 'Could not find a Twitch user with the username **nobody**.');
  assert.deepEqual(trackedNames(), []);
});

test('add-streamer refuses invalid usernames without asking Twitch', async () => {
  for (const username of ['ab', 'a'.repeat(26), 'bad-name', 'with space']) {
    assert.equal(await replyTo('add-streamer', { user: 'd1', username }), INVALID);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('add-streamer accepts the shortest and longest usernames', async () => {
  for (const username of ['a_1', 'a'.repeat(25)]) {
    assert.match(String(await replyTo('add-streamer', { user: 'd1', username })), /^Could not find/);
  }
});

test('add-streamer reports a Twitch failure and saves nothing', async () => {
  for (const reply of [{ status: 400 }, { body: {} }]) {
    answerWith('users', reply);
    assert.equal(await replyTo('add-streamer', { user: 'd1', username: 'abc' }), 'An error occurred while verifying the Twitch account.');
  }
  assert.deepEqual(trackedNames(), []);
});

test('remove-streamer removes by Discord user or Twitch name', async () => {
  trackUser('1');
  trackUser('2');
  assert.equal(await replyTo('remove-streamer', { user: 'd1' }), 'Successfully removed the streamer.');
  assert.equal(await replyTo('remove-streamer', { username: 'LOGIN2' }), 'Successfully removed the streamer.');
  assert.deepEqual(trackedNames(), []);
});

test('remove-streamer uses the Discord user when both are given', async () => {
  trackUser('1');
  trackUser('2');
  await replyTo('remove-streamer', { user: 'd1', username: 'login2' });
  assert.deepEqual(trackedNames(), ['login2']);
});

test('remove-streamer explains missing input and missing matches', async () => {
  assert.equal(await replyTo('remove-streamer'), 'You must provide either a Discord user or a Twitch username to remove.');
  assert.equal(await replyTo('remove-streamer', { username: 'nobody' }), 'Could not find a tracked streamer matching that criteria.');
});

test('remove-streamer reports a database failure', async () => {
  trackUser('1');
  database.pragma('query_only = ON');
  assert.equal(await replyTo('remove-streamer', { user: 'd1' }), 'An error occurred while removing the streamer.');
});

interface Page {
  embeds: { toJSON(): { title: string; description: string; footer?: { text: string } } }[];
  components: { toJSON(): { components: { disabled: boolean }[] } }[];
}
const disabledButtons = (page: Page) => page.components[0].toJSON().components.map(button => button.disabled);

/**
Opens /list-streamers and returns a way to press its buttons.
*/
async function openList(userCount: number) {
  for (let id = 1; id <= userCount; id++) trackUser(String(id));
  const listeners: Record<string, (press?: unknown) => Promise<void>> = {};
  const collector = { resetTimer: mock.fn(), on: (event: string, listener: () => Promise<void>) => { listeners[event] = listener; } };
  const editReply = mock.fn(async (_page: Page) => ({ createMessageComponentCollector: () => collector }));
  await runCommand('list-streamers', { editReply });
  return {
    editReply,
    end: () => listeners.end(),
    press: async (customId: string, userId = 'admin') => {
      const press = { customId, user: { id: userId }, update: mock.fn(async (_page: Page) => {}), reply: mock.fn(async (_reply: { content: string }) => {}) };
      await listeners.collect(press);
      return press;
    },
    failingPress: () => listeners.collect({ customId: 'list_next', user: { id: 'admin' }, update: expired }),
  };
}

test('list-streamers shows up to 10 users without buttons', async () => {
  const { editReply } = await openList(10);
  const page = editReply.mock.calls[0].arguments[0];
  const { title, description, footer } = page.embeds[0].toJSON();
  assert.equal(title, 'Tracked Streamers · 10 total');
  assert.match(description, /^\*\*1\.\*\* <@d1> . \[`login1`\]\(https:\/\/twitch\.tv\/login1\)\n.*<t:1700000000:R> by <@admin>/);
  assert.deepEqual([page.components, footer], [undefined, undefined]);
});

test('list-streamers pages through more than 10 users', async () => {
  const list = await openList(11);
  assert.deepEqual(disabledButtons(list.editReply.mock.calls[0].arguments[0]), [true, false]);

  const next = await list.press('list_next');
  const lastPage = next.update.mock.calls[0].arguments[0];
  assert.equal(lastPage.embeds[0].toJSON().footer?.text, 'Page 2 of 2');
  assert.match(lastPage.embeds[0].toJSON().description, /^\*\*11\.\*\*/);
  assert.deepEqual(disabledButtons(lastPage), [false, true]);

  const previous = await list.press('list_prev');
  assert.equal(previous.update.mock.calls[0].arguments[0].embeds[0].toJSON().footer?.text, 'Page 1 of 2');
});

test('list-streamers buttons only work for the person who ran it', async () => {
  const list = await openList(11);
  const press = await list.press('list_next', 'someone');
  assert.equal(press.reply.mock.calls[0].arguments[0].content, 'These buttons are not for you!');
  assert.equal(press.update.mock.callCount(), 0);
});

test('list-streamers survives a failed update and disables its buttons at the end', async () => {
  const list = await openList(11);
  await list.failingPress();
  await list.end();
  assert.deepEqual(disabledButtons(list.editReply.mock.calls[1].arguments[0]), [true, true]);
  list.editReply.mock.mockImplementation(async () => { throw discordError(10_008); });
  await list.end();
});

test('test-embed posts a sample for an offline user and pings only the caller', async () => {
  assert.equal(await replyTo('test-embed', { username: 'ABC' }), 'Test embed sent to <#channel>!');
  const { content, embeds, allowedMentions } = channel.send.mock.calls[0].arguments[0];
  assert.equal(content, 'Hey @everyone, Name1 is now live on Twitch! https://twitch.tv/abc');
  assert.deepEqual(allowedMentions, { users: ['admin'] });
  const embed = embeds[0].toJSON();
  assert.deepEqual([embed.title, embed.color, embed.author?.icon_url], ['Test Stream Title', 0x91_46_FF, 'https://cdn.test/1.png']);
  assert.match(String(embed.image?.url), /live_user_abc-400x225\.jpg\?t=\d+$/);
});

test('test-embed uses the real stream of a live user', async () => {
  twitch.live = [makeStream('1', { title: 'Real title' })];
  await replyTo('test-embed', { username: 'abc' });
  assert.equal(channel.send.mock.calls[0].arguments[0].embeds[0].toJSON().title, 'Real title');
});

test('test-embed works for a user without an avatar', async () => {
  twitch.users = [makeUser('1', { login: 'abc', profile_image_url: '' })];
  assert.equal(await replyTo('test-embed', { username: 'abc' }), 'Test embed sent to <#channel>!');
});

test('test-embed explains what went wrong', async () => {
  assert.equal(await replyTo('test-embed', { username: 'nobody' }), 'Could not find a Twitch user with the username **nobody**.');
  process.env.DISCORD_CHANNEL_ID = 'missing';
  assert.equal(await replyTo('test-embed', { username: 'abc' }), 'Could not find channel with ID missing.');
  delete process.env.DISCORD_CHANNEL_ID;
  assert.equal(await replyTo('test-embed', { username: 'abc' }), 'DISCORD_CHANNEL_ID is not configured.');
  answerWith('users', { status: 400 });
  assert.equal(await replyTo('test-embed', { username: 'abc' }), 'An error occurred while sending the test embed.');
  assert.equal(channel.send.mock.callCount(), 0);
});

test('an expired interaction does not crash the bot', async () => {
  await assert.doesNotReject(runCommand('list-streamers', { deferReply: expired, reply: expired }));
  await assert.doesNotReject(runCommand('list-streamers', { editReply: expired }));
});

test('an error after replying is sent as a follow-up', async () => {
  const { followUp } = await runCommand('list-streamers', { replied: true, deferReply: async () => { throw new Error('already replied'); } });
  assert.equal(followUp.mock.callCount(), 1);
});

test('other interactions are ignored', async () => {
  const { deferReply } = await runCommand('list-streamers', { isChatInputCommand: () => false });
  assert.equal(deferReply.mock.callCount(), 0);
});
