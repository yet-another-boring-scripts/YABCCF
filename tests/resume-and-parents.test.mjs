// A cut-off chat is found from its transcript tail; a subagent stays linked to its chat until that chat is compacted.
//   CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> node --test tests/resume-and-parents.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { APP } from './helpers/app.mjs';
// The subagent map lives under the home directory, so a temp home keeps the real one untouched.
process.env.HOME = await mkdtemp(path.join(os.tmpdir(), 'resume-home-'));
process.env.DATABASE_PATH = path.join(process.env.HOME, 'test.db');
const { endsMidTurn } = await import(`${APP}/dist-server/server/modules/providers/services/resume-interrupted.service.js`);
const { subagentParents } = await import(`${APP}/dist-server/server/modules/providers/services/subagent-parents.service.js`);

const line = (type, message) => JSON.stringify({ type, message });

test('a transcript ending in a tool call or an unanswered message is cut off mid-turn', () => {
    const userText = line('user', { role: 'user', content: 'сделай' });
    const toolCall = line('assistant', { role: 'assistant', stop_reason: 'tool_use', content: [] });
    const toolResult = line('user', { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] });
    assert.equal(endsMidTurn([userText].join('\n')), true);
    assert.equal(endsMidTurn([userText, toolCall].join('\n')), true);
    assert.equal(endsMidTurn([userText, toolCall, toolResult].join('\n')), true);
});

test('a finished turn, or a stop the user made on purpose, is not resumed', () => {
    const userText = line('user', { role: 'user', content: 'сделай' });
    const done = line('assistant', { role: 'assistant', stop_reason: 'end_turn', content: [] });
    const stopped = line('user', { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] });
    assert.equal(endsMidTurn([userText, done].join('\n')), false);
    assert.equal(endsMidTurn([userText, stopped].join('\n')), false);
    assert.equal(endsMidTurn('not json\n'), false);
});

test('a subagent is linked to its chat until the chat is compacted', () => {
    subagentParents.link('sub-1', 'chat-1');
    subagentParents.link('sub-2', 'chat-1');
    subagentParents.link('sub-3', 'chat-2');
    assert.equal(subagentParents.isSubagent('sub-1'), true);
    assert.equal(subagentParents.isSubagent('chat-1'), false);
    assert.deepEqual(subagentParents.childrenOf('chat-1').sort(), ['sub-1', 'sub-2']);
    subagentParents.forget('chat-1');
    assert.deepEqual(subagentParents.childrenOf('chat-1'), []);
    assert.deepEqual(subagentParents.childrenOf('chat-2'), ['sub-3']);
});

test('a turn started without a client (resume, schedule, Telegram) keeps the permission mode the chat ran with', async () => {
    const { initializeDatabase, sessionsDb } = await import(`${APP}/dist-server/server/modules/database/index.js`);
    const { runDetachedChatTurn } = await import(`${APP}/dist-server/server/modules/websocket/services/chat-websocket.service.js`);
    await initializeDatabase();
    sessionsDb.createAppSession('mode-chat', 'claude', process.env.HOME);
    sessionsDb.setSessionPermissionMode('mode-chat', 'bypassPermissions');
    const seen = [];
    const runtime = { hasRuntime: () => true, run: async (provider, command, options) => { seen.push(options.permissionMode); } };
    await runDetachedChatTurn({ sessionId: 'mode-chat', userId: 1, content: 'go', options: {} }, { runtime });
    await runDetachedChatTurn({ sessionId: 'mode-chat', userId: 1, content: 'go', options: { permissionMode: 'plan' } }, { runtime });
    assert.deepEqual(seen, ['bypassPermissions', 'plan']);
});
