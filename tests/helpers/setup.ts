import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Preloaded by `npm test`. The runner process keeps its cwd; each test file's process moves to
// a throwaway directory, because database.ts opens ./data/bot.db as soon as it is imported.
if (!process.execArgv.includes('--test')) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'streamannouncer-'));
  process.chdir(directory);
  process.on('exit', () => fs.rmSync(directory, { recursive: true, force: true }));

  for (const name of ['DISCORD_ROLE_ID', 'DISCORD_ADMIN_ROLE_ID', 'DISCORD_ANNOUNCEMENT_MESSAGE', 'EMBED_COLOR', 'POLL_INTERVAL_MINUTES', 'BACKUP_ENABLED', 'BACKUP_INTERVAL_MINUTES', 'BACKUP_MAX_KEEP']) {
    delete process.env[name];
  }
  Object.assign(process.env, {
    NODE_ENV: 'production', // plain JSON logger, no pino-pretty worker thread
    LOG_LEVEL: 'silent',
    DISCORD_TOKEN: 'discord-token',
    DISCORD_GUILD_ID: 'guild',
    DISCORD_CHANNEL_ID: 'channel',
    TWITCH_CLIENT_ID: 'client-id',
    TWITCH_CLIENT_SECRET: 'client-secret',
  });
}
