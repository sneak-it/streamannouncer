import assert from 'node:assert/strict';
import { test } from 'node:test';

// bot.ts reads the poll interval when it is imported.
process.env.POLL_INTERVAL_MINUTES = '50000';
process.env.BACKUP_INTERVAL_MINUTES = '43200';
const { intervals, makeChannel, ready, useGuild } = await import('./helpers/bot-harness.js');

test('intervals too long for a timer give the default intervals', async () => {
  useGuild(makeChannel('channel'));
  await ready();
  assert.deepEqual(intervals.keys().toArray().toSorted((a, b) => a - b), [60_000, 5 * 60_000, 60 * 60_000]);
});
