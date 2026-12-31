import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Tests delete rows and backups, so refuse to run next to a real ./data.
const throwawayPrefix = path.join(fs.realpathSync(os.tmpdir()), 'streamannouncer-');
assert.ok(process.cwd().startsWith(throwawayPrefix), 'Run tests with `npm test`; the preload is missing');
