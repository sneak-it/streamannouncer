import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { MAX_TIMER_MINUTES, parseEmbedColorEnvironment, parsePositiveIntEnvironment, validateEnvironment } from '../src/server/environment.js';

const original = { ...process.env };
afterEach(() => { process.env = { ...original }; });

const TWITCH_PURPLE = 0x91_46_FF;

test('positive integers: valid values are used', () => {
  for (const raw of ['7', ' 7 ']) {
    process.env.NUMBER = raw;
    assert.equal(parsePositiveIntEnvironment('NUMBER', 5), 7);
  }
});

test('positive integers: unset, blank and invalid values give the default', () => {
  assert.equal(parsePositiveIntEnvironment('NUMBER', 5), 5);
  for (const raw of ['', '  ', '0', '-1', '1.5', 'five', 'Infinity']) {
    process.env.NUMBER = raw;
    assert.equal(parsePositiveIntEnvironment('NUMBER', 5), 5, `"${raw}"`);
  }
});

test('positive integers: only values above the maximum give the default', () => {
  process.env.NUMBER = String(MAX_TIMER_MINUTES);
  assert.equal(parsePositiveIntEnvironment('NUMBER', 5, MAX_TIMER_MINUTES), 35_791);
  process.env.NUMBER = String(MAX_TIMER_MINUTES + 1);
  assert.equal(parsePositiveIntEnvironment('NUMBER', 5, MAX_TIMER_MINUTES), 5);
  assert.equal(parsePositiveIntEnvironment('NUMBER', 5), 35_792);
});

test('the longest interval fits in a timer, one minute more does not', () => {
  assert.ok(MAX_TIMER_MINUTES * 60_000 <= 2 ** 31 - 1);
  assert.ok((MAX_TIMER_MINUTES + 1) * 60_000 > 2 ** 31 - 1);
});

test('embed color: valid values are kept as written', () => {
  for (const [raw, expected] of [['9146FF', '9146FF'], ['#00FF00', '#00FF00'], [' Blurple ', 'Blurple'], ['Random', 'Random']]) {
    process.env.EMBED_COLOR = raw;
    assert.equal(parseEmbedColorEnvironment(), expected);
  }
});

test('embed color: unset, blank and invalid values give Twitch purple', () => {
  assert.equal(parseEmbedColorEnvironment(), TWITCH_PURPLE);
  for (const raw of ['', 'nope!', 'FFFFFFF']) {
    process.env.EMBED_COLOR = raw;
    assert.equal(parseEmbedColorEnvironment(), TWITCH_PURPLE, `"${raw}"`);
  }
});

test('validation passes with only the required variables', () => {
  assert.doesNotThrow(validateEnvironment);
});

test('validation counts missing and blank required variables', () => {
  delete process.env.DISCORD_TOKEN;
  process.env.TWITCH_CLIENT_ID = '  ';
  assert.throws(validateEnvironment, { message: 'Missing 2 required environment variable(s)' });
});
