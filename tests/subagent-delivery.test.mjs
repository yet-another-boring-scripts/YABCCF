// A background subagent's answer is started as a run in the chat that launched it, and that run is closed even when the provider fails.
//   CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> node --test tests/subagent-delivery.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
process.env.DATABASE_PATH = path.join(await mkdtemp(path.join(os.tmpdir(), 'delivery-')), 'test.db');
const { deliverToParent } = await import(`${APP}/dist-server/server/modules/agent/subagent-delivery.service.js`);
const { chatRunRegistry } = await import(`${APP}/dist-server/server/modules/websocket/services/chat-run-registry.service.js`);

const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

test('an answer to an idle chat starts a run there and the run is closed even if the provider fails', async () => {
    deliverToParent({ sessionId: 'parent-1', provider: 'no-such-provider', providerSessionId: null, projectPath: os.tmpdir(), userId: 1, text: 'answer' });
    await settle();
    assert.equal(chatRunRegistry.isProcessing('parent-1'), false);
    assert.equal(chatRunRegistry.getRun('parent-1')?.status, 'completed');
});
