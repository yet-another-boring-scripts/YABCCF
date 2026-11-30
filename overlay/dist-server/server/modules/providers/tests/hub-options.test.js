import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeConnection, initializeDatabase, scheduledMessagesDb, sessionsDb, userDb } from '../../../modules/database/index.js';
import { buildClaudeSdkEnv } from '../../../modules/providers/list/claude/claude-runtime.provider.js';
import { subagentEnv } from '../../../modules/providers/services/hub-options.config.js';
import { hubOptionsService, parseResetAt } from '../../../modules/providers/services/hub-options.service.js';
import { providerRuntimeService } from '../../../modules/providers/services/provider-runtime.service.js';
import { sessionsService } from '../../../modules/providers/services/sessions.service.js';
import { dispatchDueScheduledMessages } from '../../../modules/scheduled-messages/services/scheduled-message-dispatcher.service.js';
import { chatRunRegistry, connectedClients } from '../../../modules/websocket/index.js';

const SESSION = 'limit-session';
const LIMIT = "You've hit your 5-hour limit · resets 11:10pm (Europe/Tallinn)";

async function withDb(body) {
    const previousPath = process.env.DATABASE_PATH;
    const previousFetch = globalThis.fetch;
    const directory = await mkdtemp(path.join(tmpdir(), 'hub-options-'));
    closeConnection();
    process.env.DATABASE_PATH = path.join(directory, 'auth.db');
    await initializeDatabase();
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, result: {} }) });
    const previousHistory = sessionsService.fetchHistory;
    try {
        userDb.createUser('owner', 'hash');
        sessionsDb.createAppSession(SESSION, 'claude', directory, 'Чат с лимитом');
        await body({ directory });
    }
    finally {
        sessionsService.fetchHistory = previousHistory;
        globalThis.fetch = previousFetch;
        chatRunRegistry.clearAll();
        connectedClients.clear();
        closeConnection();
        if (previousPath === undefined)
            delete process.env.DATABASE_PATH;
        else
            process.env.DATABASE_PATH = previousPath;
        await rm(directory, { recursive: true, force: true });
    }
}

const history = (assistantText, ageMs = 1000) => async () => ({
    messages: [
        { kind: 'text', role: 'user', content: 'работай', timestamp: new Date(Date.now() - ageMs - 5000).toISOString() },
        { kind: 'text', role: 'assistant', content: assistantText, timestamp: new Date(Date.now() - ageMs).toISOString() },
    ],
});

test('parseResetAt reads the printed reset time in its own zone, winter and summer', () => {
    const winter = Date.UTC(2026, 10, 30, 20, 0); // 22:00 in Tallinn (UTC+2)
    assert.equal(parseResetAt(LIMIT, winter), Date.UTC(2026, 10, 30, 21, 10));
    assert.equal(parseResetAt('resets 2pm (Europe/Tallinn)', winter), Date.UTC(2026, 11, 1, 12, 0));
    assert.equal(parseResetAt('weekly limit · resets Dec 3, 2pm (Europe/Tallinn)', winter), Date.UTC(2026, 11, 3, 12, 0));
    assert.equal(parseResetAt('resets 12am (Europe/Tallinn)', winter), Date.UTC(2026, 10, 30, 22, 0));
    const summer = Date.UTC(2026, 5, 1, 0, 0); // UTC+3
    assert.equal(parseResetAt(LIMIT, summer), Date.UTC(2026, 5, 1, 20, 10));
    assert.equal(parseResetAt('resets 11pm (Not/AZone)', winter), null);
    assert.equal(parseResetAt('no time here', winter), null);
});

test('options are off by default and validated', async () => {
    await withDb(async () => {
        const cfg = hubOptionsService.get();
        assert.equal(cfg.limitResume, false);
        assert.equal(cfg.thinkEnglish, false);
        assert.equal(hubOptionsService.systemPromptAppend(), '');
        assert.throws(() => hubOptionsService.set({ limitResume: 'yes' }), /true or false/);
        assert.throws(() => hubOptionsService.set({ resumeMessage: '   ' }), /1-500/);
        hubOptionsService.set({ thinkEnglish: true });
        assert.match(hubOptionsService.systemPromptAppend(), /reasoning .* in English/);
    });
});

test('a limit hit schedules one "Try again" for the reset time, and only when switched on', async () => {
    await withDb(async () => {
        sessionsService.fetchHistory = history(LIMIT);
        assert.equal(await hubOptionsService.onRunComplete({ sessionId: SESSION }), null);
        hubOptionsService.set({ limitResume: true });
        const scheduled = await hubOptionsService.onRunComplete({ sessionId: SESSION });
        assert.equal(scheduled.content, 'Try again');
        assert.equal(scheduled.options.resumeAfterLimit, true);
        assert.ok(Date.parse(scheduled.scheduledFor) > Date.now());
        assert.equal(await hubOptionsService.onRunComplete({ sessionId: SESSION }), null);
        assert.equal(hubOptionsService.get().pending.length, 1);
        assert.equal(hubOptionsService.get().pending[0].title, 'Чат с лимитом');
    });
});

test('a normal reply, or a limit message from long ago, schedules nothing', async () => {
    await withDb(async () => {
        hubOptionsService.set({ limitResume: true });
        sessionsService.fetchHistory = history('Готово, всё сделал.');
        assert.equal(await hubOptionsService.onRunComplete({ sessionId: SESSION }), null);
        sessionsService.fetchHistory = history(LIMIT, 60 * 60_000);
        assert.equal(await hubOptionsService.onRunComplete({ sessionId: SESSION }), null);
        assert.equal(hubOptionsService.get().pending.length, 0);
    });
});

test('a due "Try again" does not abort a run the user started meanwhile; a normal scheduled message does', async () => {
    await withDb(async () => {
        const run = chatRunRegistry.startRun({ appSessionId: SESSION, provider: 'claude', providerSessionId: null, connection: null, userId: 1 });
        assert.ok(run);
        const aborted = [];
        const originalAbort = providerRuntimeService.abort;
        const originalRun = providerRuntimeService.run;
        providerRuntimeService.abort = async (provider, sessionId) => { aborted.push(sessionId); return true; };
        providerRuntimeService.run = async () => { };
        try {
            const due = new Date(Date.now() - 1000);
            scheduledMessagesDb.create({ userId: 1, sessionId: SESSION, content: 'Try again', options: { resumeAfterLimit: true }, scheduledFor: due });
            await dispatchDueScheduledMessages(providerRuntimeService);
            assert.deepEqual(aborted, []);
            scheduledMessagesDb.create({ userId: 1, sessionId: SESSION, content: 'обычное', options: {}, scheduledFor: due });
            await dispatchDueScheduledMessages(providerRuntimeService);
            assert.deepEqual(aborted, [SESSION]);
        }
        finally {
            providerRuntimeService.abort = originalAbort;
            providerRuntimeService.run = originalRun;
        }
    });
});

test('subagentModel is validated and forced on agents only when it is not dearer than the chat', async () => {
    await withDb(async () => {
        assert.deepEqual(subagentEnv('claude-opus-5-5'), {}); // off by default
        assert.equal(hubOptionsService.set({ subagentModel: 'sonnet' }).subagentModel, 'sonnet');
        assert.deepEqual(subagentEnv('claude-opus-5-5'), { CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' });
        assert.deepEqual(subagentEnv('claude-sonnet-5-5'), { CLAUDE_CODE_SUBAGENT_MODEL: 'sonnet' }); // a Sonnet chat can no longer start Opus agents
        assert.deepEqual(subagentEnv('claude-haiku-5-5'), {}); // would be dearer than the chat itself
        assert.throws(() => hubOptionsService.set({ subagentModel: 'opus' }), /subagentModel must be one of/);
        assert.equal(buildClaudeSdkEnv({}, null, 'claude-opus-5-5').CLAUDE_CODE_SUBAGENT_MODEL, 'sonnet');
        assert.equal(buildClaudeSdkEnv({ CLAUDE_CODE_SUBAGENT_MODEL: 'opus' }, null, 'claude-opus-5-5').CLAUDE_CODE_SUBAGENT_MODEL, 'opus'); // a host env var still wins
    });
});
