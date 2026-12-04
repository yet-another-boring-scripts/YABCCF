// Every Claude run is told it is a coding agent; a subagent's chat is recorded for the MCP server it starts.
//   CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> node --test tests/agent-role.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
process.env.DATABASE_PATH = path.join(await mkdtemp(path.join(os.tmpdir(), 'agent-role-')), 'test.db');
const { mapCliOptionsToSDK } = await import(`${APP}/dist-server/server/modules/providers/list/claude/claude-runtime.provider.js`);

test('a custom-model run is told it is a coding agent', () => {
    const sdk = mapCliOptionsToSDK({ cwd: os.tmpdir(), customModelEnv: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } });
    assert.equal(sdk.systemPrompt.preset, 'claude_code');
    assert.match(sdk.systemPrompt.append, /a coding agent working in the project directory, not a chat assistant/);
});

test('the default Claude run is told it is a coding agent too', () => {
    const sdk = mapCliOptionsToSDK({ cwd: os.tmpdir() });
    assert.match(sdk.systemPrompt.append, /a coding agent working in the project directory, not a chat assistant/);
});

test('a run passes its chat id to the subagent server through the environment', () => {
    const sdk = mapCliOptionsToSDK({ cwd: os.tmpdir(), sessionId: 'chat-1' });
    assert.equal(sdk.env.CLOUDCLI_PARENT_SESSION, 'chat-1');
});

// The installed app is not the patched source, so check the overlay source that ships to the server.
test('the agent role finishes the whole task instead of asking whether to continue', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(new URL('../overlay/dist-server/server/modules/providers/services/hub-options.config.js', import.meta.url), 'utf8');
    assert.match(src, /do not stop after one step to ask whether to continue/);
    assert.match(src, /run the tests yourself when a change needs them/);
});
