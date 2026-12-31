import './helpers/guard.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { beforeEach, test } from 'node:test';

import database, { cleanupOldBackups, createBackup, createTimestampedBackup } from '../src/server/database.js';

import Database from 'better-sqlite3';

// Opening a backup leaves -shm and -wal files next to it; those are not backups.
const backups = () => fs.readdirSync('data').filter(file => /^bot-backup-.*\.db$/.test(file)).toSorted((a, b) => a.localeCompare(b));

function createOldBackups(count: number) {
  for (let day = 1; day <= count; day++) fs.writeFileSync(`data/bot-backup-2026-01-0${day}.db`, '');
}

beforeEach(() => {
  for (const file of fs.readdirSync('data')) if (file.startsWith('bot-backup-')) fs.unlinkSync(`data/${file}`);
});

test('the first start creates the database', () => {
  assert.ok(fs.existsSync('data/bot.db'));
  assert.deepEqual(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all(), ['active_streams', 'tracked_users']);
  assert.equal(database.pragma('journal_mode', { simple: true }), 'wal');
});

test('a backup is a complete, readable copy', async () => {
  database.exec("INSERT INTO tracked_users VALUES ('d1', 'login1', '1', 1, 'admin')");
  await createTimestampedBackup();
  const [file] = backups();
  assert.match(file, /^bot-backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.db$/);
  const copy = new Database(`data/${file}`);
  assert.equal(copy.pragma('quick_check', { simple: true }), 'ok');
  assert.deepEqual(copy.prepare('SELECT twitch_username FROM tracked_users').pluck().all(), ['login1']);
  copy.close();
});

test('simultaneous backups take turns and leave a usable file', async () => {
  for (let round = 0; round < 10; round++) await Promise.all([createTimestampedBackup(), createTimestampedBackup()]);
  assert.ok(backups().length > 0);
  for (const file of backups()) {
    const copy = new Database(`data/${file}`);
    assert.equal(copy.pragma('quick_check', { simple: true }), 'ok');
    copy.close();
  }
});

test('a failed backup is reported and does not block the next one', async (t) => {
  t.mock.method(database, 'backup').mock.mockImplementationOnce(async () => { throw new Error('disk full'); });
  await assert.rejects(createTimestampedBackup(), { message: 'disk full' });
  await createTimestampedBackup();
  assert.equal(backups().length, 1);
});

test('a backup into a missing folder is reported', async () => {
  await assert.rejects(createBackup('missing/backup.db'));
});

test('creating a backup removes the oldest ones', async () => {
  createOldBackups(3);
  await createTimestampedBackup(2);
  assert.equal(backups().length, 2);
  assert.equal(backups()[0], 'bot-backup-2026-01-03.db');
});

test('cleanup keeps the newest backups and leaves other files alone', () => {
  createOldBackups(7);
  fs.writeFileSync('data/notes.txt', '');
  cleanupOldBackups(2);
  assert.deepEqual(backups(), ['bot-backup-2026-01-06.db', 'bot-backup-2026-01-07.db']);
  assert.ok(fs.existsSync('data/notes.txt'));
  assert.ok(fs.existsSync('data/bot.db'));
});

test('cleanup does nothing below the limit', () => {
  createOldBackups(2);
  cleanupOldBackups(5);
  assert.equal(backups().length, 2);
});

test('cleanup with an invalid limit keeps 5', () => {
  for (const limit of [NaN, -1, 1.5]) {
    createOldBackups(7);
    cleanupOldBackups(limit);
    assert.equal(backups().length, 5, String(limit));
  }
});

test('cleanup carries on when one file cannot be deleted', (t) => {
  createOldBackups(4);
  t.mock.method(fs, 'unlinkSync').mock.mockImplementationOnce(() => { throw new Error('busy'); });
  cleanupOldBackups(2);
  assert.deepEqual(backups(), ['bot-backup-2026-01-01.db', 'bot-backup-2026-01-03.db', 'bot-backup-2026-01-04.db']);
});
