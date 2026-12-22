import assert from 'node:assert/strict';
import test from 'node:test';
import { findClaudeModelOption } from '../../../modules/providers/list/claude/claude-models.provider.js';

test('Opus 5.6 and Sonnet 5.6 are pinned versions with the 5.5 effort control (default medium, xhigh offered)', () => {
    for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6']) {
        const option = findClaudeModelOption(id);
        assert.ok(option, `${id} is missing from the catalog`);
        assert.equal(option.effort.default, 'medium');
        const levels = option.effort.values.map((level) => level.value);
        assert.deepEqual(levels.slice(0, 5), ['low', 'medium', 'high', 'xhigh', 'max']);
    }
});
