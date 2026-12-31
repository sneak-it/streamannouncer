import type { TestContext } from 'node:test';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { suite, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

/**
Starts the real server.ts in its own folder, with one tracked user.
*/
function startServer(t: TestContext, environment: Record<string, string> = {}) {
  const cwd = fs.mkdtempSync(path.resolve('server-'));
  const data = path.join(cwd, 'data');
  fs.mkdirSync(data);
  const database = new Database(path.join(data, 'bot.db'));
  database.exec(`
    CREATE TABLE tracked_users (discord_id TEXT PRIMARY KEY, twitch_username TEXT, twitch_id TEXT, added_at INTEGER, added_by TEXT);
    INSERT INTO tracked_users VALUES ('d1', 'login1', '1', 1, 'admin');
  `);
  database.close();

  const child = spawn(process.execPath, [
    '--import', import.meta.resolve('tsx'),
    '--import', import.meta.resolve('./helpers/stub-login.ts'),
    fileURLToPath(new URL('../server.ts', import.meta.url)),
  ], { cwd, env: { ...process.env, LOG_LEVEL: 'info', ...environment } });
  t.after(() => child.kill('SIGKILL'));

  const output = { text: '' };
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output.text += chunk; });

  return {
    child,
    output,
    exited: once(child, 'close'),
    printed: async (text: string) => { while (!output.text.includes(text)) await once(child.stdout, 'data'); },
    usableBackups: () => fs.readdirSync(data).filter(file => /^bot-backup-.*\.db$/.test(file)).filter((file) => {
      const backup = new Database(path.join(data, file));
      const isUsable = backup.pragma('quick_check', { simple: true }) === 'ok' && backup.prepare('SELECT count(*) FROM tracked_users').pluck().get() === 1;
      backup.close();
      return isUsable;
    }).length,
  };
}

suite('server.ts', { concurrency: true }, () => {
  test('a missing variable stops the start before logging in', async (t) => {
    const { exited, output } = startServer(t, { DISCORD_TOKEN: '' });
    assert.deepEqual(await exited, [1, null]);
    assert.match(output.text, /DISCORD_TOKEN/);
    assert.doesNotMatch(output.text, /READY/);
  });

  test('a failed login exits with an error', async (t) => {
    const { exited, output } = startServer(t, { STUB_LOGIN: 'fail' });
    assert.deepEqual(await exited, [1, null]);
    assert.match(output.text, /Failed to start bot/);
  });

  test('an unhandled rejection exits with an error', async (t) => {
    const { exited, output } = startServer(t, { STUB_LOGIN: 'reject' });
    assert.deepEqual(await exited, [1, null]);
    assert.match(output.text, /Unhandled promise rejection/);
  });

  test('two stop signals cause one clean shutdown', async (t) => {
    const { child, exited, output, printed, usableBackups } = startServer(t);
    await printed('READY');
    child.kill('SIGTERM');
    child.kill('SIGINT');
    assert.deepEqual(await exited, [0, null]);
    assert.match(output.text, /Shutdown complete/);
    assert.equal(usableBackups(), 1);
  });

  for (const [mode, name] of [['poll', 'Twitch answers a little later'], ['hang', 'Twitch never answers']]) {
    test(`stopping during the first poll leaves a usable backup within 10 seconds: ${name}`, async (t) => {
      const { child, exited, printed, usableBackups } = startServer(t, { STUB_LOGIN: mode });
      await printed('POLLING');
      child.kill('SIGTERM');
      // Docker does the same after its default grace period.
      const killer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      assert.deepEqual(await exited, [0, null]);
      clearTimeout(killer);
      assert.equal(usableBackups(), 1);
    });
  }
});
