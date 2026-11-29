import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ClaudeSessionsProvider } from '../../../modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '../../../modules/providers/list/claude/claude-models.provider.js';
import { queryClaudeSDK, steerClaudeSDKSession, } from '../../../modules/providers/list/claude/claude-runtime.provider.js';
/**
 * Steering writes a user message into a running turn's stdin with priority
 * `next`. The CLI reads it at the next tool-call boundary and echoes it (with
 * `--replay-user-messages`) at that moment; a turn that ends first reads it in
 * a follow-up turn on the same process. These drive `queryClaudeSDK` with a
 * scripted SDK stream — the seam is `context.createQuery` — and record what
 * the runtime writes to the CLI's stdin and to the client.
 */
const SESSION_ID = 'app-steer-session';
const NATIVE_ID = 'native-steer-session';
const STEER_ID = '0b5c3f8e-6d1a-4c2b-9e7f-1a2b3c4d5e6f';
function createScriptedQuery() {
    const queue = [];
    let wake = null;
    let released = false;
    let startedWith = null;
    const stdin = [];
    const script = {
        emit: (message) => { queue.push(message); wake?.(); },
        end: () => { queue.push(null); wake?.(); },
        released: () => released,
        stdin,
        options: () => startedWith,
    };
    const createQuery = ({ prompt, options }) => {
        startedWith = options;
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
        return Object.assign(iterator, {
            interrupt: async () => { },
            stopTask: async () => { },
        });
    };
    return { createQuery, script };
}
async function withRun(runTest) {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-steer-'));
    const { createQuery, script } = createScriptedQuery();
    const sent = [];
    const writer = { send: (message) => { sent.push(message); }, userId: null };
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
        const done = queryClaudeSDK('run four commands', { sessionId: SESSION_ID, cwd }, writer, context);
        await waitFor(() => script.stdin.length > 0);
        await runTest({ script, sent });
        script.end();
        await done;
    }
    finally {
        await rm(cwd, { recursive: true, force: true });
    }
}
const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });
async function waitFor(condition) {
    for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
        await settle();
    }
    assert.ok(condition(), 'condition never became true');
}
const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const toolUse = (id) => ({
    type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 4' } }] },
});
const toolResult = (id) => ({
    type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] },
});
/** The CLI's echo of a stdin message, written when it reads it. */
const echo = (uuid, content) => ({
    type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null, isReplay: true, uuid,
    message: { role: 'user', content },
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'ok', duration_ms: 1, num_turns: 1 });
const userTexts = (sent) => sent.filter((message) => message.kind === 'text' && message.role === 'user');
test('the run asks the CLI to echo what it reads from stdin', async () => {
    await withRun(async ({ script }) => {
        assert.deepEqual(script.options()?.extraArgs, { 'replay-user-messages': null });
        script.emit(init());
        script.emit(result());
    });
});
test('a steered message is written into the running turn and shown when Claude reads it', async () => {
    await withRun(async ({ script, sent }) => {
        script.emit(init());
        script.emit(toolUse('toolu_1'));
        script.emit(toolResult('toolu_1'));
        await settle();
        assert.equal(await steerClaudeSDKSession(SESSION_ID, 'skip the rest', { messageId: STEER_ID }), true);
        await waitFor(() => script.stdin.length === 2);
        const written = script.stdin[1];
        assert.equal(written.priority, 'next', 'read at the next tool-call boundary, not after the turn');
        assert.equal(written.uuid, STEER_ID);
        assert.deepEqual(written.message, { role: 'user', content: 'skip the rest' });
        assert.equal(userTexts(sent).length, 0, 'nothing is shown before Claude reads it');
        // The CLI reads it after the next tool call and echoes it.
        script.emit(toolUse('toolu_2'));
        script.emit(toolResult('toolu_2'));
        script.emit(echo(STEER_ID, 'skip the rest'));
        await settle();
        const shown = userTexts(sent);
        assert.equal(shown.length, 1);
        assert.equal(shown[0].id, STEER_ID, 'carries the id the transcript stores it under');
        assert.equal(shown[0].content, 'skip the rest');
        assert.equal(shown[0].transcriptAnchorId, undefined, 'a mid-turn message is no edit anchor');
        script.emit(result());
        await settle();
        assert.ok(sent.some((message) => message.kind === 'complete'));
        assert.equal(script.released(), true);
    });
});
test('the echo of the turn\'s own prompt is not shown a second time', async () => {
    await withRun(async ({ script, sent }) => {
        script.emit(init());
        script.emit(echo('9a9a9a9a-0000-4000-8000-000000000000', 'run four commands'));
        script.emit(result());
        await settle();
        assert.equal(userTexts(sent).length, 0);
    });
});
test('a turn that ends before reading a steered message stays open for the follow-up turn', async () => {
    await withRun(async ({ script, sent }) => {
        script.emit(init());
        await settle();
        assert.equal(await steerClaudeSDKSession(SESSION_ID, 'one more thing', { messageId: STEER_ID }), true);
        // No tool call came after it: the turn ends with the message unread.
        script.emit(result());
        await settle();
        assert.equal(sent.some((message) => message.kind === 'complete'), false, 'the run is not over for the client');
        assert.equal(script.released(), false, 'stdin stays open for the follow-up turn');
        // The CLI runs it as a turn of its own on the same process.
        script.emit(init());
        script.emit(echo(STEER_ID, 'one more thing'));
        script.emit(result());
        await settle();
        assert.equal(userTexts(sent).length, 1);
        assert.equal(sent.filter((message) => message.kind === 'complete').length, 1);
        assert.equal(script.released(), true);
    });
});
test('a steer is refused once the turn has been reported complete', async () => {
    await withRun(async ({ script, sent }) => {
        script.emit(init());
        script.emit(result());
        await waitFor(() => sent.some((message) => message.kind === 'complete'));
        assert.equal(await steerClaudeSDKSession(SESSION_ID, 'too late', { messageId: STEER_ID }), false);
        assert.equal(script.stdin.length, 1, 'nothing more is written to the CLI');
    });
});
const workflowStarted = () => ({
    type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: 'wf1', tool_use_id: 'toolu_wf', description: 'Task wf1', task_type: 'local_workflow',
});
const launchWorkflow = (script) => {
    script.emit(init());
    script.emit({
        type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_wf', name: 'Workflow', input: { script: 'export const meta = {}' } }] },
    });
    script.emit(workflowStarted());
    script.emit(result());
};
test('a steer is accepted after the turn completed while the process is held for background work', async () => {
    await withRun(async ({ script, sent }) => {
        launchWorkflow(script);
        await waitFor(() => sent.some((message) => message.kind === 'complete'));
        assert.equal(script.released(), false, 'held for the workflow');
        assert.equal(await steerClaudeSDKSession(SESSION_ID, 'change of plan', { messageId: STEER_ID }), true);
        await waitFor(() => script.stdin.length === 2);
        assert.equal(script.stdin[1].priority, 'next');
        assert.equal(script.stdin[1].uuid, STEER_ID);
        assert.deepEqual(script.stdin[1].message, { role: 'user', content: 'change of plan' });
        // The idle CLI runs it as a turn of its own and echoes it.
        script.emit(init());
        script.emit(echo(STEER_ID, 'change of plan'));
        script.emit(result());
        await waitFor(() => sent.filter((message) => message.kind === 'complete').length === 2);
        assert.equal(userTexts(sent).length, 1, 'shown once, when Claude read it');
        assert.equal(script.released(), false, 'the workflow is still running');
    });
});
test('a steer is refused for a session with no live run', async () => {
    assert.equal(await steerClaudeSDKSession('no-such-session', 'hello', { messageId: STEER_ID }), false);
});
test('history shows a message read mid-turn as the user\'s, under the id it was sent with', () => {
    const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
    const row = {
        type: 'attachment',
        uuid: 'c139107b-b147-4d5f-a964-c9fee073c353',
        parentUuid: '4654fce4-daf3-4451-9658-443c3ae9411b',
        timestamp: '2026-11-07T11:41:08.552Z',
        attachment: { type: 'queued_command', prompt: 'skip the rest', source_uuid: STEER_ID, commandMode: 'prompt' },
    };
    const messages = sessions.normalizeMessage(row, SESSION_ID);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].kind, 'text');
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[0].content, 'skip the rest');
    assert.equal(messages[0].id, STEER_ID, 'matches the live echo, so the two reconcile');
    assert.equal(messages[0].transcriptAnchorId, undefined);
});
test('history leaves the CLI\'s own queued notes out', () => {
    const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
    const row = {
        type: 'attachment',
        uuid: 'd139107b-b147-4d5f-a964-c9fee073c353',
        timestamp: '2026-11-07T11:41:08.552Z',
        attachment: { type: 'queued_command', prompt: '<task-notification>done</task-notification>', commandMode: 'task-notification' },
    };
    assert.deepEqual(sessions.normalizeMessage(row, SESSION_ID), []);
});
//# sourceMappingURL=claude-steer.test.js.map