import assert from 'node:assert/strict';
import test from 'node:test';
import { ClaudeSessionsProvider } from '../../../modules/providers/list/claude/claude-sessions.provider.js';

const read = (content) => new ClaudeSessionsProvider().normalizeMessage({ type: 'user', uuid: 'u1', message: { role: 'user', content } }, 's1');

test('a pushed notification and the CLI compaction summary are not the user speaking', () => {
    const [push] = read('🔔 [telegram] Incoming message');
    assert.equal(push.kind, 'task_notification');
    assert.equal(push.summary, '🔔 [telegram] Incoming message');
    assert.equal(push.role, undefined);
    const [summary] = read('This session is being continued from a previous conversation that ran out of context. Goal: x');
    assert.equal(summary.role, 'assistant');
    assert.equal(summary.isCompactSummary, true);
    assert.equal(read('🔔 позвони мне')[0].role, 'user');
});
