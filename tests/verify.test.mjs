// The daily authenticity check of the provider pool (bot/verify.mjs, bot/fingerprint.mjs).
import assert from 'node:assert/strict';
import test from 'node:test';
import { challenges, features, numbersOf, referenceId, similarity } from '../bot/fingerprint.mjs';
import { createVerifier } from '../bot/verify.mjs';

const kv = new Map();
const store = { kv: { get: (key) => kv.get(key) ?? null, set: (key, value) => kv.set(key, String(value)) } };
const record = (modelId, extra = {}) => ({ provider: 'codex', recordId: modelId.length, modelId, name: modelId, host: 'up.example', usable: true, ...extra });

function setup({ records, scores, reachable = true }) {
    kv.clear();
    const calls = [], told = [];
    const api = async (method, route, body) => {
        calls.push([method, route]);
        if (route === '/records') return { records };
        if (/\/ask$/.test(route)) return reachable ? { ok: true, text: '5, 9, 200' } : { ok: false, status: 502, text: '' };
        return { ok: true };
    };
    const queue = [...scores];
    const verifier = createVerifier({ api, store, notify: async (chat, text, rows) => told.push({ chat, text, rows }), ownerId: () => 900, button: (text, data) => ({ text, callback_data: data }), esc: String, similarity: () => queue.shift(), closest: () => 'some-other-model' });
    return { verifier, calls, told };
}
const asks = (calls) => calls.filter(([, route]) => /\/ask$/.test(route)).length;

test('fingerprint: the reference knows its models, parses numbers and tells a counting list from a model', () => {
    assert.deepEqual(numbersOf('```json\n[47, 203, 0, 356, 12]\n```'), [47, 203, 12]);
    assert.equal(features('1 2 3', 3).length, 34);
    assert.equal(referenceId('Claude-Opus-5:ABK#2'), 'claude-opus-5');
    assert.equal(referenceId('gpt-sol'), null);
    assert.ok(challenges().length >= 30 && challenges().every((c) => c.prompt && c.expected > 100));
    const counting = Array.from({ length: 300 }, (_, i) => i + 1).join(', ');
    assert.ok(similarity('claude-opus-5', [counting], [300]) < 80);
});

test('verify: 90+ stays after 5 prompts, under 80 goes to quarantine after 5, 80-90 gets 5 more and is judged on 10', async () => {
    const names = ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4.5', 'claude-fable-5.1'];
    const records = names.map((name, i) => record(`${name}#1`, { recordId: i + 1, name }));
    const s = setup({ records, scores: [95, 40, 85, 92, 85, 70] });
    const { tally } = await s.verifier.run({ act: true });
    assert.deepEqual(tally, { ok: 2, fail: 2, unreachable: 0, skipped: 0 });
    assert.equal(asks(s.calls), 5 + 5 + 10 + 10);
    assert.deepEqual(s.calls.filter(([method]) => method === 'PATCH').map(([, route]) => route), ['/records/codex/2', '/records/codex/4']);
    const owner = s.told.filter((t) => t.rows);
    assert.deepEqual(owner.map((t) => t.rows[0][0].callback_data), ['vfy:back:codex.2', 'vfy:back:codex.4']);
    assert.match(s.told.at(-1).text, /прошли 2, не прошли 2/);
});

test('verify: a dry run quarantines nothing; unreachable, private, unknown and exempt records are not judged', async () => {
    const records = [record('claude-opus-5#1', { recordId: 1, name: 'claude-opus-5' }), record('byok-ab12cd34', { recordId: 2 }), record('claude-opus-5:ABK#1', { recordId: 3, name: 'claude-opus-5' }), record('gpt-sol#1', { recordId: 4, name: 'gpt-sol' }), record('claude-haiku-4.5#1', { recordId: 5, name: 'claude-haiku-4.5', usable: false })];
    const down = setup({ records, scores: [], reachable: false });
    assert.deepEqual((await down.verifier.run({ act: true })).tally, { ok: 0, fail: 0, unreachable: 1, skipped: 4 });
    assert.equal(down.calls.some(([method]) => method === 'PATCH'), false); // a provider that cannot be reached is reported, not judged
    const dry = setup({ records, scores: [10] });
    await dry.verifier.run({ act: false });
    assert.equal(dry.calls.some(([method]) => method === 'PATCH'), false);
    assert.match(dry.told.at(-1).text, /пробный прогон/);
    const exempt = setup({ records, scores: [10] });
    await exempt.verifier.back({ from: { id: 900 } }, 'codex.1');
    assert.deepEqual((await exempt.verifier.run({ act: true })).tally.skipped, 5);
});

test('verify: the tick starts a run once a day, in the background', async () => {
    const records = [record('claude-opus-5#1', { recordId: 1, name: 'claude-opus-5' })];
    const s = setup({ records, scores: [95, 95] });
    s.verifier.tick();
    assert.equal(s.verifier.busy(), true);
    s.verifier.tick(); // already running
    while (s.verifier.busy()) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(asks(s.calls), 5);
    s.verifier.tick(); // a day has not passed
    assert.equal(s.verifier.busy(), false);
});
