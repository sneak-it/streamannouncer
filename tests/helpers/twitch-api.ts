import type { TwitchStream, TwitchUser } from '../../src/server/twitch.js';

import { mock } from 'node:test';

export const twitch = {
  users: [] as TwitchUser[],
  live: [] as TwitchStream[],
  // Return a Response to override the default answer, undefined to fall through.
  override: undefined as ((url: URL) => Response | Promise<Response | undefined> | undefined) | undefined,
};

const held = { release: () => {} };

/**
Forgets all users, streams and special answers, and lets go of a request that a failed test left waiting.
*/
export function resetTwitch() {
  Object.assign(twitch, { users: [], live: [], override: undefined });
  held.release();
}

/**
Keeps Twitch from answering. `asked` resolves at the first request, `release` lets every request through.
*/
export function holdTwitch() {
  const asked = Promise.withResolvers<void>();
  const released = Promise.withResolvers<undefined>();
  twitch.override = () => {
    asked.resolve();
    return released.promise;
  };
  held.release = () => released.resolve(undefined);
  return { asked: asked.promise, release: held.release };
}

/**
Answers requests to one Helix endpoint with a fixed JSON body or status code.
*/
export function answerWith(endpoint: 'streams' | 'users', reply: { body?: unknown; status?: number }) {
  twitch.override = url => url.pathname === `/helix/${endpoint}` ? Response.json(reply.body ?? {}, { status: reply.status ?? 200 }) : undefined;
}

export const fetchMock = mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const overridden = await twitch.override?.(url);
  if (overridden) return overridden;

  const ids = new Set([...url.searchParams.getAll('id'), ...url.searchParams.getAll('login'), ...url.searchParams.getAll('user_id')]);
  switch (url.origin + url.pathname) {
  case 'https://id.twitch.tv/oauth2/token': {
    return Response.json({ access_token: 'token', expires_in: 3600, token_type: 'bearer' });
  }
  case 'https://api.twitch.tv/helix/users': {
    return Response.json({ data: twitch.users.filter(user => ids.has(user.id) || ids.has(user.login)) });
  }
  case 'https://api.twitch.tv/helix/streams': {
    return Response.json({ data: twitch.live.filter(stream => ids.has(stream.user_id)) });
  }
  default: {
    throw new Error(`Unexpected request to ${url.href}`);
  }
  }
});

export function makeUser(id: string, overrides: Partial<TwitchUser> = {}): TwitchUser {
  return {
    id, login: `login${id}`, display_name: `Name${id}`, type: '', broadcaster_type: '', description: '',
    profile_image_url: `https://cdn.test/${id}.png`, offline_image_url: '', view_count: 0, created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

export function makeStream(userId: string, overrides: Partial<TwitchStream> = {}): TwitchStream {
  return {
    id: `s${userId}`, user_id: userId, user_login: `login${userId}`, user_name: `Name${userId}`, game_id: '1', game_name: 'Chess',
    type: 'live', title: 'A title', viewer_count: 5, started_at: new Date().toISOString(), language: 'en',
    thumbnail_url: 'https://cdn.test/{width}x{height}.jpg', tag_ids: [], tags: [], is_mature: false,
    ...overrides,
  };
}
