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
        if (/\/ask$/.test(route)) return reachable ? { ok: true, text: '5, 9, 200, 11, 12, 13, 14, 15, 16, 17, 18, 19' } : { ok: false, status: 502, text: '' };
        return { ok: true };
    };
    const queue = [...scores];
    const verifier = createVerifier({ retryPauseMs: 0, api, store, notify: async (chat, text, rows) => told.push({ chat, text, rows }), ownerId: () => 900, button: (text, data) => ({ text, callback_data: data }), esc: String, similarity: () => queue.shift(), closest: () => 'some-other-model' });
    return { verifier, calls, told };
}
const asks = (calls) => calls.filter(([, route]) => /\/ask$/.test(route)).length;

test('fingerprint: the reference knows its models, parses numbers and tells a counting list from a model', () => {
    assert.deepEqual(numbersOf('```json\n[47, 203, 0, 356, 12]\n```'), [47, 203, 12]);
    assert.equal(features('1 2 3', 3).length, 34);
    assert.equal(referenceId('Claude-Opus-5:ABK#2'), 'claude-opus-5');
    assert.equal(referenceId('gpt-sol'), null);
    assert.equal(referenceId('claude-sonnet-5-5#4'), 'claude-sonnet-5.5'); // a dashed record id finds its dotted library model
    assert.equal(referenceId('claude-opus-5#2'), 'claude-opus-5');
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
    const host = setup({ records: [record('claude-opus-5#1', { recordId: 1, name: 'claude-opus-5', host: 'trusted.example' }), record('claude-opus-5#2', { recordId: 2, name: 'claude-opus-5' })], scores: [10] });
    kv.set('verify:exempt-host:trusted.example', '1'); // a whole provider is kept out of the check: its records, present and future
    assert.deepEqual((await host.verifier.run({ act: true })).tally, { ok: 0, fail: 1, unreachable: 0, skipped: 1 });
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

test('verify: one record at a time per host (its 5 prompts together), different hosts in parallel, every record reported', async () => {
    kv.clear();
    const records = ['a', 'b', 'c', 'd'].map((host, i) => record('claude-opus-5#1', { recordId: i + 1, name: 'claude-opus-5', host: i < 3 ? `h${i % 2}` : 'h0' }));
    const open = { h0: 0, h1: 0 }, peak = { h0: 0, h1: 0 };
    let both = 0, peakBoth = 0;
    const api = async (method, route) => {
        if (route === '/records') return { records };
        if (!/\/ask$/.test(route)) return { ok: true };
        const host = records[Number(route.split('/')[3]) - 1].host;
        open[host] += 1; both += 1; peak[host] = Math.max(peak[host], open[host]); peakBoth = Math.max(peakBoth, both);
        await new Promise((resolve) => setTimeout(resolve, 2));
        open[host] -= 1; both -= 1;
        return { ok: true, text: '5, 9, 200, 11, 12, 13, 14, 15, 16, 17, 18, 19' };
    };
    const verifier = createVerifier({ retryPauseMs: 0, api, store, notify: async () => {}, ownerId: () => 0, button: () => ({}), esc: String, similarity: () => 95 });
    const seen = [];
    const { tally } = await verifier.run({ act: false, onResult: (r, x) => seen.push([r.recordId, x.status]) });
    assert.deepEqual(tally, { ok: 4, fail: 0, unreachable: 0, skipped: 0 });
    assert.deepEqual([peak.h0, peak.h1, peakBoth], [5, 5, 10]);
    assert.equal(seen.length, 4);
});

test('verify: records that did not answer are tried again every 30 minutes and judged as soon as they answer', async () => {
    kv.clear();
    let up = false, clock = 1_000_000_000;
    const records = [record('claude-opus-5#1', { recordId: 7, name: 'claude-opus-5' })];
    const told = [];
    const api = async (method, route) => (route === '/records' ? { records } : /\/ask$/.test(route) ? (up ? { ok: true, text: '5, 9, 200, 11, 12, 13, 14, 15, 16, 17, 18, 19' } : { ok: false, status: 402, text: '' }) : { ok: true });
    const verifier = createVerifier({ retryPauseMs: 0, api, store, notify: async (chat, text) => told.push(text), ownerId: () => 1, button: () => ({}), esc: String, similarity: () => 95, now: () => clock });
    const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 20)); while (verifier.busy()) await new Promise((resolve) => setTimeout(resolve, 5)); };
    verifier.tick(); await settle();
    assert.deepEqual(JSON.parse(kv.get('verify:waiting')), ['codex.7']);
    const sent = told.length;
    clock += 10 * 60_000; verifier.tick(); await settle();
    assert.equal(told.length, sent); // too early for a retry
    clock += 30 * 60_000; verifier.tick(); await settle();
    assert.equal(told.length, sent); // still down: nothing to say
    up = true; clock += 31 * 60_000; verifier.tick(); await settle();
    assert.equal(told.length, sent + 1);
    assert.deepEqual(JSON.parse(kv.get('verify:waiting')), []);
});

test('a provider that answers few of five prompts at once is asked again one by one before it counts as unreachable', async () => {
    let inFlight = 0, calls = 0;
    const answer = '5, 9, 12, 27, 31, 44, 58, 63, 71, 86, 92, 14';
    const api = async (method, route) => {
        if (route.endsWith('/ask')) {
            calls += 1;
            const burst = inFlight > 0; // another request is still running when this one starts
            inFlight += 1;
            await new Promise((resolve) => setTimeout(resolve, 5));
            inFlight -= 1;
            return burst ? { ok: false, status: 429, text: '' } : { ok: true, status: 200, text: answer }; // a burst is refused, a single request is served
        }
        return {};
    };
    const store = { kv: { get: () => null, set() {} } };
    const verifier = createVerifier({ retryPauseMs: 0, api, store, notify: async () => {}, ownerId: () => 1, button: () => ({}), esc: String, similarity: () => 95 });
    const result = await verifier.check({ provider: 'codex', recordId: 1, modelId: 'claude-sonnet-5-5#9', host: 'rate-limited.test' });
    assert.equal(result.status, 'ok');
    assert.ok(calls > 5, `asked again one by one: ${calls} requests`);
});
