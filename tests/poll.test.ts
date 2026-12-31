import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { client, database, discordError, heartbeat, makeChannel, poll, ready, resetState, savedMessages, trackedNames, trackUser, useGuild } from './helpers/bot-harness.js';
import { answerWith, fetchMock, holdTwitch, makeStream, makeUser, twitch } from './helpers/twitch-api.js';

import { Collection } from 'discord.js';

const channel = makeChannel('channel');
useGuild(channel);
await ready();

beforeEach(() => {
  resetState();
  channel.reset();
  useGuild(channel);
});

/**
Tracks these users and makes them live.
*/
function goLive(...ids: string[]) {
  for (const id of ids) trackUser(id);
  twitch.live = ids.map(id => makeStream(id));
}
const sentPayload = (call = 0) => channel.send.mock.calls[call].arguments[0];
const sentEmbed = (call = 0) => sentPayload(call).embeds[0].toJSON();
const editCount = (messageId: string) => channel.posted.get(messageId)!.edit.mock.callCount();
const avatarLookups = () => fetchMock.mock.calls.filter(call => String(call.arguments[0]).includes('/helix/users')).length;
const member = (...roles: string[]) => ({ roles: { cache: new Collection(roles.map(role => [role, {}])) } });

/**
Discord knows these members of the guild; everyone else has left.
*/
function useMembers(members: Record<string, ReturnType<typeof member>>) {
  const guild = useGuild(channel);
  guild.members.fetch.mock.mockImplementation(async (options) => {
    const { user } = options as { user: string[] };
    return new Collection<string, unknown>(Object.entries(members).filter(([id]) => user.includes(id)));
  });
  return guild;
}

test('goes live, stays live, goes offline', async () => {
  goLive('1');
  await poll();
  assert.deepEqual(savedMessages(), ['channel-m1']);
  await poll();
  assert.deepEqual([channel.send.mock.callCount(), editCount('channel-m1')], [1, 1]);
  twitch.live = [];
  await poll();
  assert.deepEqual([channel.posted.size, savedMessages()], [0, []]);
});

test('a new stream between two polls updates the message and does not announce again', async () => {
  goLive('1');
  await poll();
  twitch.live = [makeStream('1', { id: 'another-stream' })];
  await poll();
  assert.deepEqual([channel.send.mock.callCount(), editCount('channel-m1')], [1, 1]);
});

test('the default announcement', async () => {
  goLive('1');
  await poll();
  assert.equal(sentPayload().content, 'Hey @everyone, Name1 is now live on Twitch! https://twitch.tv/login1');
});

test('a custom announcement fills every placeholder', async () => {
  process.env.DISCORD_ANNOUNCEMENT_MESSAGE = '{user} {user} {mention} {url}';
  goLive('1');
  await poll();
  assert.equal(sentPayload().content, 'Name1 Name1 <@d1> https://twitch.tv/login1');
});

test('the embed describes the stream', async () => {
  goLive('20');
  twitch.users = [makeUser('20')];
  twitch.live = [makeStream('20', { viewer_count: 5, started_at: new Date(Date.now() - 65 * 60 * 1000).toISOString() })];
  await poll();
  const embed = sentEmbed();
  assert.deepEqual([embed.title, embed.url, embed.author?.name], ['A title', 'https://twitch.tv/login20', 'Name20']);
  assert.deepEqual([embed.author?.icon_url, embed.thumbnail?.url], ['https://cdn.test/20.png', 'https://cdn.test/20.png']);
  assert.match(String(embed.image?.url), /^https:\/\/cdn\.test\/400x225\.jpg\?t=\d+$/);
  assert.deepEqual(embed.fields?.map(field => field.value), ['Chess', '5', '1h 5m']);
});

test('the embed has defaults for an empty title and game', async () => {
  trackUser('1');
  twitch.live = [makeStream('1', { title: '', game_name: '' })];
  await poll();
  assert.equal(sentEmbed().title, 'Untitled Stream');
  assert.deepEqual(sentEmbed().fields?.map(field => field.value), ['Just Chatting', '5', '0m']);
});

test('a changed Twitch name is saved', async () => {
  trackUser('1', 'oldname');
  twitch.live = [makeStream('1')];
  await poll();
  assert.deepEqual(trackedNames(), ['login1']);
});

test('avatars are looked up once a day', async (t) => {
  goLive('30');
  twitch.users = [makeUser('30')];
  fetchMock.mock.resetCalls();
  await poll();
  await poll();
  assert.equal(avatarLookups(), 1);
  const tomorrow = Date.now() + 25 * 60 * 60 * 1000;
  t.mock.method(Date, 'now', () => tomorrow);
  await poll();
  assert.equal(avatarLookups(), 2);
});

test('at most 1000 avatars are remembered', async () => {
  const ids = Array.from({ length: 1001 }, (_, index) => String(5000 + index));
  goLive(...ids);
  twitch.users = ids.map(id => makeUser(id));
  await poll();
  fetchMock.mock.resetCalls();
  twitch.live = [makeStream('6000')];
  await poll();
  assert.equal(avatarLookups(), 0);
  twitch.live = [makeStream('5000')];
  await poll();
  assert.equal(avatarLookups(), 1);
});

test('a failed avatar lookup does not stop the announcement', async () => {
  goLive('31');
  answerWith('users', { body: {} });
  await poll();
  assert.equal(sentEmbed().author?.icon_url, undefined);
});

test('the role decides who is announced, and people who left are removed', async () => {
  process.env.DISCORD_ROLE_ID = 'streamers';
  goLive('1', '2', '3');
  useMembers({ d1: member('streamers'), d2: member('other') });
  await poll();
  assert.equal(channel.send.mock.callCount(), 1);
  assert.match(sentPayload().content, /Name1/);
  assert.deepEqual(trackedNames(), ['login1', 'login2']);
});

test('losing the role removes the announcement but keeps the user', async () => {
  process.env.DISCORD_ROLE_ID = 'streamers';
  goLive('1');
  useMembers({ d1: member('streamers') });
  await poll();
  useMembers({ d1: member() });
  await poll();
  assert.deepEqual([channel.posted.size, savedMessages(), trackedNames()], [0, [], ['login1']]);
});

test('members are fetched 100 at a time', async () => {
  process.env.DISCORD_ROLE_ID = 'streamers';
  for (let id = 1; id <= 101; id++) trackUser(String(id));
  const guild = useMembers({});
  await poll();
  assert.deepEqual(guild.members.fetch.mock.calls.map(call => (call.arguments[0] as { user: string[] }).user.length), [100, 1]);
});

for (const code of ['GuildMembersTimeout', undefined]) {
  test(`nothing is removed when members cannot be fetched (${code ?? 'other error'})`, async () => {
    goLive('1');
    await poll();
    process.env.DISCORD_ROLE_ID = 'streamers';
    twitch.live = [];
    useGuild(channel).members.fetch.mock.mockImplementation(async () => { throw Object.assign(new Error('unavailable'), { code }); });
    const beats = heartbeat.mock.callCount();
    await poll();
    assert.deepEqual([channel.posted.size, savedMessages(), trackedNames()], [1, ['channel-m1'], ['login1']]);
    assert.equal(heartbeat.mock.callCount(), beats + 1);
  });
}

test('removing the last tracked user removes the announcement', async () => {
  goLive('1');
  await poll();
  database.exec('DELETE FROM tracked_users');
  await poll();
  assert.deepEqual([channel.posted.size, savedMessages()], [0, []]);
});

test('a failed Twitch batch keeps its announcements, and the token is renewed', async () => {
  for (let id = 1000; id < 1101; id++) trackUser(String(id));
  twitch.live = [makeStream('1000'), makeStream('1100')];
  await poll();
  twitch.live = [];
  fetchMock.mock.resetCalls();
  const replies = [new Response('', { status: 401 })];
  twitch.override = url => url.pathname === '/helix/streams' ? replies.pop() : undefined;
  await poll();
  assert.deepEqual(savedMessages(), ['channel-m1']);
  assert.equal(fetchMock.mock.calls.filter(call => String(call.arguments[0]).includes('oauth2')).length, 1);
});

for (const reply of [{ status: 400 }, { body: {} }]) {
  test(`announcements stay when Twitch answers ${JSON.stringify(reply)}`, async () => {
    goLive('1');
    await poll();
    answerWith('streams', reply);
    await poll();
    assert.deepEqual([channel.posted.size, savedMessages()], [1, ['channel-m1']]);
  });
}

test('an announcement that cannot be edited or deleted is kept and retried', async () => {
  goLive('1');
  await poll();
  const message = channel.posted.get('channel-m1')!;
  message.edit.mock.mockImplementationOnce(async () => { throw discordError(50_013); });
  await poll();
  assert.deepEqual([channel.send.mock.callCount(), savedMessages()], [1, ['channel-m1']]);
  twitch.live = [];
  message.delete.mock.mockImplementationOnce(async () => { throw discordError(50_013); });
  await poll();
  assert.deepEqual(savedMessages(), ['channel-m1']);
  await poll();
  assert.deepEqual([channel.posted.size, savedMessages()], [0, []]);
});

test('a message deleted by hand is posted again while live, and forgotten when offline', async () => {
  goLive('1');
  await poll();
  channel.posted.clear();
  await poll();
  await poll();
  assert.deepEqual(savedMessages(), ['channel-m2']);
  channel.posted.clear();
  twitch.live = [];
  await poll();
  assert.deepEqual(savedMessages(), []);
});

test('a refused message is posted on the next poll', async () => {
  goLive('1');
  channel.send.mock.mockImplementationOnce(async () => { throw discordError(50_013); });
  await poll();
  assert.equal(channel.posted.size, 0);
  await poll();
  assert.deepEqual(savedMessages(), ['channel-m1']);
});

test('overlapping polls announce once', async () => {
  goLive('1');
  const held = holdTwitch();
  const first = poll();
  const second = poll();
  await Promise.resolve();
  held.release();
  await Promise.all([first, second, poll()]);
  assert.equal(channel.send.mock.callCount(), 1);
});

test('a missing guild or channel does not stop the bot', async () => {
  goLive('1');
  const beats = heartbeat.mock.callCount();
  useGuild();
  await poll();
  client.guilds.cache.clear();
  await poll();
  delete process.env.DISCORD_CHANNEL_ID;
  await poll();
  assert.equal(heartbeat.mock.callCount(), beats + 3);
});

// One bad stream must not affect the others.

test('a stream without a thumbnail or avatar is announced without it', async () => {
  goLive('40', '41', '42');
  twitch.users = [makeUser('40', { profile_image_url: '' }), makeUser('41'), makeUser('42')];
  twitch.live[1].thumbnail_url = '';
  await poll();
  assert.equal(channel.send.mock.callCount(), 3);
  assert.deepEqual([sentEmbed(0).author?.icon_url, sentEmbed(0).thumbnail, sentEmbed(1).image], [undefined, undefined, undefined]);
  assert.ok(sentEmbed(2).image && sentEmbed(2).thumbnail);
});

for (const [name, bad] of [['a broken thumbnail', { thumbnail_url: 'invalid' }], ['a title that is too long', { title: 'x'.repeat(300) }]] as const) {
  test(`a stream with ${name} is skipped until it is fixed`, async () => {
    goLive('1', '2', '3');
    twitch.live[1] = makeStream('2', bad);
    await poll();
    assert.equal(channel.send.mock.callCount(), 2);
    twitch.live[1] = makeStream('2');
    await poll();
    assert.equal(channel.send.mock.callCount(), 3);
  });
}

test('a stream that goes bad keeps its message until it ends', async () => {
  goLive('1', '2');
  await poll();
  twitch.live[0] = makeStream('1', { thumbnail_url: 'invalid' });
  await poll();
  assert.deepEqual([editCount('channel-m1'), editCount('channel-m2')], [0, 1]);
  twitch.live = [];
  await poll();
  assert.equal(channel.posted.size, 0);
});

// The announcement channel can change while someone is live.

/**
User 1 is live in the old channel; new announcements go to the returned one.
*/
async function changeChannel() {
  goLive('1');
  await poll();
  const newChannel = makeChannel('new');
  const guild = useGuild(channel, newChannel);
  process.env.DISCORD_CHANNEL_ID = 'new';
  return { newChannel, guild };
}

test('after a channel change, old messages stay up to date and new ones use the new channel', async () => {
  const { newChannel } = await changeChannel();
  trackUser('2');
  twitch.live.push(makeStream('2'));
  await poll();
  await poll();
  assert.deepEqual([channel.posted.size, newChannel.posted.size, editCount('channel-m1')], [1, 1, 2]);
  twitch.live = [];
  await poll();
  assert.deepEqual([channel.posted.size, newChannel.posted.size, savedMessages()], [0, 0, []]);
});

test('after a channel change, a short outage of the old channel causes no second announcement', async () => {
  const { newChannel, guild } = await changeChannel();
  guild.channels.fetch.mock.mockImplementationOnce(async () => { throw discordError(50_001); });
  await poll();
  await poll();
  assert.deepEqual([channel.posted.size, newChannel.posted.size, editCount('channel-m1')], [1, 0, 1]);
});

test('when the old channel was deleted, the stream is announced in the new one', async () => {
  const { newChannel } = await changeChannel();
  useGuild(newChannel);
  await poll();
  await poll();
  assert.deepEqual([newChannel.posted.size, savedMessages()], [1, ['new-m1']]);
});

test('when the old channel was deleted and the stream ended, the record is dropped', async () => {
  const { newChannel } = await changeChannel();
  useGuild(newChannel);
  twitch.live = [];
  await poll();
  assert.deepEqual(savedMessages(), []);
});

test('when the new channel does not exist, the old message survives until the stream ends', async () => {
  await changeChannel();
  useGuild(channel);
  await poll();
  assert.equal(channel.posted.size, 1);
  twitch.live = [];
  await poll();
  assert.equal(channel.posted.size, 0);
});

// Announcements are saved before they are posted.

test('nothing is posted while the database cannot be written', async () => {
  goLive('1');
  database.pragma('query_only = ON');
  await poll();
  await poll();
  assert.equal(channel.send.mock.callCount(), 0);
  database.pragma('query_only = OFF');
  await poll();
  await poll();
  assert.equal(channel.send.mock.callCount(), 1);
});

test('a message whose id cannot be saved is removed again', async () => {
  goLive('1');
  database.exec("CREATE TRIGGER fail BEFORE UPDATE OF message_id ON active_streams BEGIN SELECT RAISE(ABORT, 'failed'); END");
  await poll();
  assert.equal(channel.posted.size, 0);
  database.exec('DROP TRIGGER fail');
  await poll();
  assert.deepEqual(savedMessages(), ['channel-m2']);
});

test('a record left by a crash while posting is ignored and replaced', async () => {
  goLive('1');
  database.exec("INSERT INTO active_streams VALUES ('1', 'd1', '', 'channel', 1), ('2', 'd2', '', 'channel', 1)");
  await poll();
  assert.equal(channel.messages.fetch.mock.callCount(), 0);
  assert.deepEqual(savedMessages(), ['', 'channel-m1']);
});
