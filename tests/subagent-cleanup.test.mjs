// A subagent run (ephemeral) is removed from the sidebar even when the run fails.
//   CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> node --test tests/subagent-cleanup.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
const require = createRequire(`${APP}/package.json`);
const express = require('express');
const { createAgentRouter } = await import(`${APP}/dist-server/server/modules/agent/agent.routes.js`);

async function postEphemeralRun(queryClaude) {
    const deleted = [];
    const deps = {
        fileSystem: { access: async () => undefined },
        crypto: await import('node:crypto'),
        homeDirectory: () => '/home/test',
        spawnProcess: () => { throw new Error('spawn should not run'); },
        platformMode: true,
        users: { getFirstUser: () => ({ id: 1, username: 'test-user' }) },
        apiKeys: { validateApiKey: () => undefined },
        githubTokens: { getActiveGithubToken: () => null },
        projects: { createProjectPath: () => ({ outcome: 'created' }) },
        models: { getProviderModels: async () => ({ OPTIONS: [{ value: 'sonnet' }], DEFAULT: 'sonnet' }) },
        sessions: {
            getSessionById: () => null,
            getSessionByProviderSessionId: () => null,
            createAppSession: () => ({ sessionId: 'subagent-session' }),
            deleteSession: async (id) => { deleted.push(id); },
        },
        runs: {
            startRun: (input) => ({
                writer: { isWebSocketWriter: true, send: (data) => input.connection?.send(JSON.stringify(data)), getSessionId: () => null },
                events: [],
            }),
            completeRunIfCurrent: () => undefined,
            isProcessing: () => false,
        },
        queryClaude,
        queryCursor: async () => {},
        queryCodex: async () => {},
        queryOpenCode: async () => {},
        GithubClient: class {},
    };
    const app = express();
    app.use(express.json());
    app.use('/api/agent', createAgentRouter(deps));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
        await fetch(`http://127.0.0.1:${server.address().port}/api/agent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ projectPath: '/home/test/project', message: 'Run', provider: 'claude', stream: false, ephemeral: true }),
        });
    }
    finally {
        await new Promise((resolve) => server.close(resolve));
    }
    return deleted;
}

test('an ephemeral subagent run is deleted when the provider run throws', async () => {
    const deleted = await postEphemeralRun(async () => { throw new Error('model unavailable'); });
    assert.deepEqual(deleted, ['subagent-session']);
});
