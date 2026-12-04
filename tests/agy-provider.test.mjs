// The agy provider talks ACP to `agy acp`. A fake `agy` stands in for the real CLI here: it answers
// initialize / session/new / session/prompt over stdio, and refuses session/new when signed out.
//   CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> node --test tests/agy-provider.test.mjs
import assert from 'node:assert/strict';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
process.env.DATABASE_PATH = path.join(await mkdtemp(path.join(os.tmpdir(), 'agy-test-')), 'test.db');
const { agyRuntime } = await import(`${APP}/dist-server/server/modules/providers/list/agy/agy-runtime.provider.js`);
const { agentChunkText, AGY_NOT_SIGNED_IN } = await import(`${APP}/dist-server/server/modules/providers/list/agy/agy-acp.js`);

const FAKE_AGY = `#!${process.execPath}
const readline = require('node:readline');
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method } = JSON.parse(line);
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    if (method === 'session/new') {
        if (process.env.AGY_FAKE_SIGNED_OUT) send({ id, error: { code: -32000, message: 'Authentication required' } });
        else send({ id, result: { sessionId: 'agy-session-1' } });
    }
    if (method === 'session/prompt') {
        for (const text of ['Hel', 'lo']) {
            send({ method: 'session/update', params: { sessionId: 'agy-session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
        }
        send({ id, result: { stopReason: 'end_turn' } });
    }
});
`;

const fakeBin = await mkdtemp(path.join(os.tmpdir(), 'agy-bin-'));
await writeFile(path.join(fakeBin, 'agy'), FAKE_AGY);
await chmod(path.join(fakeBin, 'agy'), 0o755);
process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH}`;

const context = { resolveProviderSessionId: () => null };
const collect = () => {
    const messages = [];
    return { messages, writer: { send: (message) => messages.push(message) } };
};

test('a text chunk is read from a session/update notification', () => {
    const chunk = { method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } };
    assert.equal(agentChunkText(chunk), 'hi');
    assert.equal(agentChunkText({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call' } } }), null);
});

test('a signed-in run streams the chunks and ends with complete', async () => {
    const { messages, writer } = collect();
    await agyRuntime.run('say hello', { sessionId: 'app-1', cwd: os.tmpdir() }, writer, context);
    assert.deepEqual(messages.filter((m) => m.kind === 'session_created').map((m) => m.newSessionId), ['agy-session-1']);
    assert.equal(messages.filter((m) => m.kind === 'stream_delta').map((m) => m.content).join(''), 'Hello');
    const complete = messages.at(-1);
    assert.equal(complete.kind, 'complete');
    assert.equal(complete.exitCode, 0);
    assert.equal(complete.aborted, false);
});

test('a signed-out run reports the sign-in step instead of a raw error code', async () => {
    process.env.AGY_FAKE_SIGNED_OUT = '1';
    try {
        const { messages, writer } = collect();
        await agyRuntime.run('say hello', { sessionId: 'app-2', cwd: os.tmpdir() }, writer, context);
        const error = messages.find((m) => m.kind === 'error');
        assert.equal(error.content, AGY_NOT_SIGNED_IN);
        assert.equal(messages.at(-1).exitCode, 1);
    }
    finally {
        delete process.env.AGY_FAKE_SIGNED_OUT;
    }
});
