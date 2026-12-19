import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeConnection, initializeDatabase } from '../../../modules/database/index.js';
import { ClaudeSessionsProvider } from '../../../modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '../../../modules/providers/list/claude/claude-models.provider.js';
import { buildClaudeSdkEnv, queryClaudeSDK, steerClaudeSDKSession } from '../../../modules/providers/list/claude/claude-runtime.provider.js';
import { chatNotifyRoutes, deliver } from '../../../modules/providers/chat-notify.routes.js';
import { holdChat, holdRemaining, notifyEnv, tokenFor, tokenMatches } from '../../../modules/providers/services/chat-notify.service.js';
import { sessionsService } from '../../../modules/providers/services/sessions.service.js';
import express from 'express';

const SESSION_ID = 'app-notify-session';
const NATIVE_ID = 'native-notify-session';

async function withDatabase(body) {
    const previous = process.env.DATABASE_PATH;
    const directory = await mkdtemp(path.join(os.tmpdir(), 'chat-notify-'));
    closeConnection();
    process.env.DATABASE_PATH = path.join(directory, 'auth.db');
    await initializeDatabase();
    try {
        await body();
    }
    finally {
        closeConnection();
        if (previous === undefined)
            delete process.env.DATABASE_PATH;
        else
            process.env.DATABASE_PATH = previous;
        await rm(directory, { recursive: true, force: true });
    }
}

test('a token opens one chat only, and the CLI of that chat gets the endpoint', () => withDatabase(async () => {
    assert.equal(tokenMatches('chat-a', tokenFor('chat-a')), true);
    assert.equal(tokenMatches('chat-b', tokenFor('chat-a')), false);
    assert.equal(tokenMatches('chat-a', ''), false);
    assert.equal(tokenMatches('chat-a', undefined), false);
    const env = buildClaudeSdkEnv({}, null, '', 'chat-a');
    assert.equal(env.YABCCF_SESSION_ID, 'chat-a');
    assert.equal(env.YABCCF_NOTIFY_TOKEN, tokenFor('chat-a'));
    assert.match(env.YABCCF_NOTIFY_URL, /^http:\/\/127\.0\.0\.1:\d+\/chat-notify$/);
    assert.deepEqual(notifyEnv(null), {}, 'a run without an app session has nothing to push into');
}));

test('a hold is capped and runs out', () => withDatabase(async () => {
    assert.equal(holdChat('held', 0), 0);
    assert.equal(holdRemaining('held'), 0);
    holdChat('held', 100000);
    assert.ok(holdRemaining('held') <= 240 * 60_000 && holdRemaining('held') > 239 * 60_000);
}));

test('a push steers a live process, queues behind a busy turn that refuses it, and starts an idle chat', async () => {
    const calls = [];
    const deps = (over) => ({
        steer: async () => false, busy: () => false,
        queue: (id, c) => { calls.push(['queue', c]); return true; },
        run: async (id, c) => { calls.push(['run', c]); },
        ...over,
    });
    assert.equal(await deliver('s', 'hi', deps({ steer: async () => true })), 'steered');
    assert.equal(await deliver('s', 'hi', deps({ busy: () => true })), 'queued');
    assert.equal(await deliver('s', 'hi', deps({ steer: async () => { throw new Error('no process'); } })), 'started');
    assert.deepEqual(calls, [['queue', 'hi'], ['run', 'hi']]);
});

test('the route refuses a wrong token, an unknown chat, and holds a known one', () => withDatabase(async () => {
    const app = express();
    app.use('/chat-notify', express.json(), chatNotifyRoutes);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const post = async (body, token) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/chat-notify`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
    };
    try {
        const { sessionId } = sessionsService.createAppSession('claude', '/tmp', '');
        assert.equal((await post({ sessionId, text: 'x' }, 'nope')).status, 401);
        assert.equal((await post({ sessionId, text: 'x' }, tokenFor('other'))).status, 401);
        assert.equal((await post({ sessionId: 'gone', text: 'x' }, tokenFor('gone'))).status, 404);
        const held = await post({ sessionId, holdMinutes: 5 }, tokenFor(sessionId));
        assert.deepEqual(held, { status: 200, body: { ok: true, held: 5 } });
        assert.ok(holdRemaining(sessionId) > 4 * 60_000);
    }
    finally {
        server.close();
    }
}));

function createScriptedQuery() {
    const queue = [];
    let wake = null;
    let released = false;
    const stdin = [];
    const script = {
        emit: (message) => { queue.push(message); wake?.(); },
        end: () => { queue.push(null); wake?.(); },
        released: () => released,
        stdin,
    };
    const createQuery = ({ prompt }) => {
        void (async () => {
            for await (const message of prompt) {
                stdin.push(message);
            }
            released = true;
        })();
        const iterator = (async function* () {
            for (;;) {
                if (queue.length === 0) {
                    await new Promise((resolve) => { wake = resolve; });
                    wake = null;
                    continue;
                }
                const next = queue.shift();
                if (next === null || next === undefined) {
                    return;
                }
                yield next;
            }
        })();
        return Object.assign(iterator, { interrupt: async () => { }, stopTask: async () => { } });
    };
    return { createQuery, script };
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });
async function waitFor(condition) {
    for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
        await settle();
    }
    assert.ok(condition(), 'condition never became true');
}
const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'ok', duration_ms: 1, num_turns: 1 });

async function runTurn(afterResult, { hold }) {
    await withDatabase(async () => {
        const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-notify-'));
        const { createQuery, script } = createScriptedQuery();
        const sent = [];
        const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
        const context = {
            resolveProviderSessionId: () => null,
            resolveResumeModel: async () => undefined,
            getProviderModels: async () => CLAUDE_PREDEFINED_MODELS,
            normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
            isProviderInstalled: async () => true,
            createQuery,
        };
        try {
            const done = queryClaudeSDK('send it', { sessionId: SESSION_ID, cwd }, { send: (m) => { sent.push(m); }, userId: null }, context);
            await waitFor(() => script.stdin.length > 0);
            script.emit(init());
            // The MCP tool runs during the turn and asks for the hold.
            if (hold)
                holdChat(SESSION_ID, 5);
            script.emit(result());
            await waitFor(() => sent.some((m) => m.kind === 'complete'));
            await afterResult({ script });
            script.end();
            await done;
        }
        finally {
            await rm(cwd, { recursive: true, force: true });
        }
    });
}

test('a chat whose MCP server asked for a hold keeps its process open and takes the push', () => runTurn(async ({ script }) => {
    await settle();
    assert.equal(script.released(), false, 'stdin stays open, so the stdio MCP server stays alive');
    assert.equal(await steerClaudeSDKSession(SESSION_ID, '🔔 [telegram] Ivan: ok', { messageId: 'b2c3d4e5-0000-4000-8000-000000000001' }), true);
    await waitFor(() => script.stdin.length === 2);
    assert.equal(script.stdin[1].message.content, '🔔 [telegram] Ivan: ok');
}, { hold: true }));

test('without a hold the process is let go as before', () => runTurn(async ({ script }) => {
    await waitFor(() => script.released());
}, { hold: false }));
