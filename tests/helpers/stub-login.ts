import fs from 'node:fs';
import { mock } from 'node:test';

import { Client, Collection, Events } from 'discord.js';

// Preloaded into the server.ts child process so it never contacts Discord or Twitch.
const mode = process.env.STUB_LOGIN;

// Keep the hardcoded /tmp/healthy of a locally running bot untouched.
const { unlinkSync, writeFileSync } = fs;
mock.method(fs, 'writeFileSync', (file: string, data: string) => { if (file !== '/tmp/healthy') writeFileSync(file, data); });
mock.method(fs, 'unlinkSync', (file: string) => { if (file !== '/tmp/healthy') unlinkSync(file); });

// 'poll': Twitch answers 300 ms after SIGTERM. 'hang': Twitch never answers.
const released = Promise.withResolvers<void>();
if (mode === 'poll') process.on('SIGTERM', () => setTimeout(released.resolve, 300));
mock.method(globalThis, 'fetch', async (input: string | URL) => {
  process.stdout.write('POLLING\n');
  await released.promise;
  return Response.json(String(input).includes('oauth2') ? { access_token: 'token', expires_in: 3600 } : { data: [] });
});

mock.method(Client.prototype, 'login', async function (this: Client) {
  if (mode === 'fail') throw new Error('bad token');
  setInterval(() => {}, 1000);
  setImmediate(() => {
    process.stdout.write('READY\n');
    if (mode === 'reject') void Promise.reject(new Error('stray'));
    if (mode !== 'poll' && mode !== 'hang') return;
    this.guilds.cache.set('guild', { channels: { cache: new Collection() } } as never);
    this.emit(Events.ClientReady, this as never);
  });
  return 'token';
});
