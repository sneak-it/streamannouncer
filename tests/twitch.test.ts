import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { clearTwitchToken, getStreamsByIds, getTwitchToken, getUsers, getUsersByIds, TwitchApiError } from '../src/server/twitch.js';
import { answerWith, fetchMock, makeStream, makeUser, twitch } from './helpers/twitch-api.js';

// Records each wait and skips it, so retries take no real time.
const delays: number[] = [];
mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
  delays.push(ms);
  queueMicrotask(callback);
});

const requests = () => fetchMock.mock.calls.map(call => String(call.arguments[0]));
const tokenRequests = () => requests().filter(url => url.includes('oauth2')).length;
const limited = (reset?: string) => () => new Response('', { status: 429, headers: reset ? { 'Ratelimit-Reset': reset } : {} });
const withStatus = (statusCode: number) => (error: unknown) => error instanceof TwitchApiError && error.statusCode === statusCode;

/**
Answers /streams requests one by one, then normally.
*/
function answerStreams(...replies: (() => Response)[]) {
  twitch.override = url => url.pathname === '/helix/streams' ? replies.shift()?.() : undefined;
}

beforeEach(() => {
  clearTwitchToken();
  Object.assign(twitch, { users: [makeUser('1')], live: [makeStream('1')], override: undefined });
  delays.length = 0;
  fetchMock.mock.resetCalls();
});

test('the client secret is sent in the body, never in the URL', async () => {
  await getTwitchToken();
  const [url, init] = fetchMock.mock.calls[0].arguments as unknown as [string, RequestInit];
  assert.equal(url, 'https://id.twitch.tv/oauth2/token');
  assert.equal(String(init.body), 'client_id=client-id&client_secret=client-secret&grant_type=client_credentials');
});

test('the token is reused, also by simultaneous callers', async () => {
  assert.deepEqual(await Promise.all([getTwitchToken(), getTwitchToken()]), ['token', 'token']);
  await getTwitchToken();
  assert.equal(fetchMock.mock.callCount(), 1);
});

test('the token is renewed 5 minutes before it expires', async (t) => {
  const clock = { now: 1_000_000 };
  t.mock.method(Date, 'now', () => clock.now);
  await getTwitchToken();
  clock.now += 3299 * 1000;
  await getTwitchToken();
  assert.equal(fetchMock.mock.callCount(), 1);
  clock.now += 1000;
  await getTwitchToken();
  assert.equal(fetchMock.mock.callCount(), 2);
});

test('a failed token request is reported and can be repeated', async () => {
  twitch.override = () => new Response('', { status: 503 });
  await assert.rejects(getTwitchToken(), withStatus(503));
  twitch.override = undefined;
  assert.equal(await getTwitchToken(), 'token');
});

test('missing credentials are reported without a request', async (t) => {
  t.after(() => { process.env.TWITCH_CLIENT_SECRET = 'client-secret'; });
  delete process.env.TWITCH_CLIENT_SECRET;
  await assert.rejects(getTwitchToken(), TwitchApiError);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('empty lookups make no request', async () => {
  assert.deepEqual(await Promise.all([getUsers([]), getUsersByIds([]), getStreamsByIds([])]), [[], [], []]);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('lookups send the right query and headers', async () => {
  await getUsers(['a', 'b']);
  await getUsersByIds(['1', '2']);
  await getStreamsByIds(['1', '2']);
  assert.deepEqual(requests().slice(1), [
    'https://api.twitch.tv/helix/users?login=a&login=b',
    'https://api.twitch.tv/helix/users?id=1&id=2',
    'https://api.twitch.tv/helix/streams?first=100&user_id=1&user_id=2',
  ]);
  const [, init] = fetchMock.mock.calls[1].arguments as unknown as [string, RequestInit];
  assert.deepEqual(init.headers, { 'Client-ID': 'client-id', 'Authorization': 'Bearer token' });
});

test('an empty list is a valid answer', async () => {
  answerWith('streams', { body: { data: [] } });
  assert.deepEqual(await getStreamsByIds(['1']), []);
});

for (const body of [{}, { data: null }, { data: {} }, [], null]) {
  test(`an answer without a list is an error: ${JSON.stringify(body)}`, async () => {
    twitch.override = url => url.pathname.startsWith('/helix/') ? Response.json(body) : undefined;
    for (const lookup of [getUsers, getUsersByIds, getStreamsByIds]) await assert.rejects(lookup(['1']), TwitchApiError);
    assert.deepEqual(delays, []);
  });
}

test('server errors are retried with growing waits', async () => {
  answerStreams(() => new Response('', { status: 503 }), () => new Response('', { status: 500 }));
  assert.deepEqual(await getStreamsByIds(['1']), twitch.live);
  assert.deepEqual(delays, [1000, 2000]);
});

test('server errors are reported after 4 attempts', async () => {
  answerWith('streams', { status: 503 });
  await assert.rejects(getStreamsByIds(['1']), withStatus(503));
  assert.deepEqual(delays, [1000, 2000, 4000]);
});

test('rate limits wait for the reset time, at most 30 seconds', async (t) => {
  t.mock.method(Date, 'now', () => 1_000_000);
  answerStreams(limited('1005'), limited('9999'), limited());
  await getStreamsByIds(['1']);
  assert.deepEqual(delays, [6000, 30_000, 4000]);
});

test('rate limits with an unusable reset time use growing waits', async (t) => {
  t.mock.method(Date, 'now', () => 1_000_000);
  answerStreams(limited('soon'), limited('1'));
  await getStreamsByIds(['1']);
  assert.deepEqual(delays, [1000, 2000]);
});

test('rate limits are reported after 4 attempts', async () => {
  answerWith('streams', { status: 429 });
  await assert.rejects(getStreamsByIds(['1']), withStatus(429));
  assert.equal(delays.length, 3);
});

test('network errors and broken JSON are retried', async () => {
  answerStreams(() => { throw new TypeError('fetch failed'); }, () => new Response('not json'));
  assert.deepEqual(await getStreamsByIds(['1']), twitch.live);
  assert.deepEqual(delays, [1000, 2000]);
});

test('a lasting network error is reported as it is', async () => {
  twitch.override = (url) => {
    if (url.pathname === '/helix/streams') throw new TypeError('fetch failed');
    return undefined;
  };
  await assert.rejects(getStreamsByIds(['1']), { name: 'TypeError', message: 'fetch failed' });
  assert.equal(delays.length, 3);
});

test('other client errors are not retried', async () => {
  answerWith('streams', { status: 404 });
  await assert.rejects(getStreamsByIds(['1']), withStatus(404));
  assert.deepEqual(delays, []);
});

test('a rejected token is not retried, but renewed for the next call', async () => {
  answerStreams(() => new Response('', { status: 401 }));
  await assert.rejects(getStreamsByIds(['1']), withStatus(401));
  assert.deepEqual(delays, []);
  await getStreamsByIds(['1']);
  assert.equal(tokenRequests(), 2);
});
