// A damaged subagent map is kept as a copy, not overwritten, and the map is written through a temp file.
//   CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> node --test tests/subagent-parents-fixes.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
// The map lives under the home directory, so a temp home keeps the real one untouched.
process.env.HOME = await mkdtemp(path.join(os.tmpdir(), 'parents-fix-home-'));
process.env.DATABASE_PATH = path.join(process.env.HOME, 'test.db');
const { subagentParents } = await import(`${APP}/dist-server/server/modules/providers/services/subagent-parents.service.js`);

const mapFile = path.join(process.env.HOME, '.cloudcli', 'subagent-parents.json');
mkdirSync(path.dirname(mapFile), { recursive: true });

test('a damaged map is kept as a copy before a new link replaces it', () => {
    const damaged = '{"sub-1":"chat-1"';
    writeFileSync(mapFile, damaged);
    subagentParents.link('sub-2', 'chat-2');
    assert.equal(readFileSync(`${mapFile}.unreadable`, 'utf8'), damaged);
    assert.deepEqual(JSON.parse(readFileSync(mapFile, 'utf8')), { 'sub-2': 'chat-2' });
    assert.equal(existsSync(`${mapFile}.tmp`), false);
});
