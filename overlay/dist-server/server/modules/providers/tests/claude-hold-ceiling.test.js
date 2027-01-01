import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ClaudeSessionsProvider } from '../../../modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '../../../modules/providers/list/claude/claude-models.provider.js';
import { queryClaudeSDK } from '../../../modules/providers/list/claude/claude-runtime.provider.js';

const id = { session_id: 'native-ceiling' };
const launch = [
    { ...id, type: 'system', subtype: 'init' },
    { ...id, type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_sh', name: 'Bash', input: { run_in_background: true } }] } },
    { ...id, type: 'system', subtype: 'task_started', task_id: 'sh1', tool_use_id: 'toolu_sh', task_type: 'local_bash', description: 'watcher' },
    { ...id, type: 'result', subtype: 'success', result: 'launched', duration_ms: 1, num_turns: 1 },
];
const HALF_HOUR = 30 * 60 * 1000;

/** Drives a run that left a background shell behind, on a mocked clock; `released` = the CLI's stdin was closed. */
async function withWatcher(t, body) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-hold-ceiling-'));
    const queue = [...launch];
    let wake = null;
    let consumed = 0;
    let released = false;
    const stopped = [];
    const createQuery = ({ prompt }) => {
        void (async () => {
            for await (const _message of prompt) { /* the CLI reads its stdin */ }
            released = true;
        })();
        const iterator = (async function* () {
            for (;;) {
                if (queue.length === 0)
                    await new Promise((resolve) => { wake = resolve; });
                const next = queue.shift();
                if (!next)
                    return;
                yield next;
                consumed += 1;
            }
        })();
        return Object.assign(iterator, { interrupt: async () => { }, stopTask: async (taskId) => { stopped.push(taskId); } });
    };
    const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
    const context = {
        resolveProviderSessionId: () => null,
        resolveResumeModel: async () => undefined,
        getProviderModels: async () => CLAUDE_PREDEFINED_MODELS,
        normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
        isProviderInstalled: async () => true,
        createQuery,
    };
    const emit = (message) => { queue.push(message); wake?.(); };
    // setTimeout is mocked, so wait on real immediates.
    const until = async (condition) => {
        for (let round = 0; round < 2000 && !condition(); round += 1)
            await new Promise((resolve) => { setImmediate(resolve); });
        assert.ok(condition(), 'condition never became true');
    };
    try {
        const done = queryClaudeSDK('hello', { sessionId: 'app-ceiling', cwd }, { send: () => { }, userId: null }, context);
        await until(() => consumed >= launch.length);
        await body({ emit, until, released: () => released, stopped });
        emit(null);
        await done;
    }
    finally {
        await rm(cwd, { recursive: true, force: true });
    }
}

test('a running background shell keeps the input open past the idle ceiling', async (t) => {
    await withWatcher(t, async ({ emit, until, released, stopped }) => {
        for (let i = 0; i < 4; i += 1)
            t.mock.timers.tick(HALF_HOUR);
        // A release reaches the CLI's stdin asynchronously: give it the chance to happen.
        for (let round = 0; round < 50; round += 1)
            await new Promise((resolve) => { setImmediate(resolve); });
        assert.equal(released(), false);
        assert.deepEqual(stopped, []);
        emit({ ...id, type: 'system', subtype: 'task_notification', task_id: 'sh1', tool_use_id: 'toolu_sh', status: 'completed', summary: '', output_file: '' });
        emit({ ...id, type: 'result', subtype: 'success', result: 'reported', duration_ms: 1, num_turns: 1 });
        await until(released);
    });
});

test('a task older than the limit is stopped before the input closes', async (t) => {
    await withWatcher(t, async ({ until, released, stopped }) => {
        for (let i = 0; i < 24; i += 1)
            t.mock.timers.tick(HALF_HOUR);
        assert.deepEqual(stopped, ['sh1']);
        await until(released);
    });
});
