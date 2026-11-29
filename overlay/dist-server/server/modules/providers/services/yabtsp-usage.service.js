// Ledger behind the yabtsp savings table: what each Claude reply cost in tokens, money and time,
// grouped by the mode it ran under ("off" = no plugin, "save-money", "save-tokens", "custom").
// Money is the API list price of the model that served the reply, not a bill: a subscription charges differently.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// $ per 1M tokens: [input, output, cache read]. A cache write costs 1.25x input. Haiku's cache read is not in the
// price list, so it is taken as 0.1x input. A model not listed (a proxy's own name) is priced like Sonnet 5.5.
const PRICES = [
    ['fable', [8, 40, 0.2]],
    ['opus', [4, 20, 0.2]],
    ['sonnet', [2, 10, 0.1]],
    ['haiku', [0.1, 0.5, 0.01]],
];
const FALLBACK_PRICE = [2, 10, 0.1];
const MIN_REPLIES = 5; // below this a per-reply average says nothing, so no "% saved" is shown

const file = () => process.env.YABTSP_USAGE_FILE || path.join(os.homedir(), '.cloudcli', 'yabtsp-usage.json');
const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

/** Tokens and dollars of one model's share of a reply. `input` counts fresh, cache-written and cache-read tokens. */
export function costOf(model, u) {
    const [inP, outP, readP] = PRICES.find(([k]) => String(model).toLowerCase().includes(k))?.[1] ?? FALLBACK_PRICE;
    const fresh = num(u.inputTokens), write = num(u.cacheCreationInputTokens), read = num(u.cacheReadInputTokens), output = num(u.outputTokens);
    return {
        input: fresh + write + read,
        output,
        inputUsd: (fresh * inP + write * inP * 1.25 + read * readP) / 1e6,
        outputUsd: (output * outP) / 1e6,
    };
}

function load() {
    try {
        const v = JSON.parse(fs.readFileSync(file(), 'utf8'));
        if (v && typeof v.buckets === 'object' && v.buckets) return v;
    }
    catch { } // first run or an unreadable file: start an empty ledger
    return { since: Date.now(), buckets: {}, last: null };
}

/**
 * Adds one finished reply (the SDK `result` message). Prefers `modelUsage` (every model that took part, subagents
 * included) and falls back to the reply's `usage` priced as `model`. Never throws: a ledger problem must not break a chat.
 */
export function record({ bucket, model, result }) {
    try {
        const entries = Object.entries(result?.modelUsage || {});
        const u = result?.usage || {};
        const parts = entries.length
            ? entries
            : [[model, { inputTokens: u.input_tokens, outputTokens: u.output_tokens, cacheCreationInputTokens: u.cache_creation_input_tokens, cacheReadInputTokens: u.cache_read_input_tokens }]];
        const sum = { input: 0, output: 0, inputUsd: 0, outputUsd: 0 };
        for (const [m, mu] of parts) {
            const c = costOf(m, mu);
            for (const k of Object.keys(sum)) sum[k] += c[k];
        }
        if (!sum.input && !sum.output) return; // an aborted turn that never reached the model
        const ms = num(result?.duration_ms);
        const turns = Math.max(1, num(result?.num_turns));
        const data = load();
        const b = (data.buckets[bucket] ??= { replies: 0, turns: 0, input: 0, output: 0, inputUsd: 0, outputUsd: 0, ms: 0 });
        b.replies += 1;
        b.turns += turns;
        b.ms += ms;
        for (const k of Object.keys(sum)) b[k] += sum[k];
        data.last = { bucket, ms, turns, at: Date.now() };
        fs.mkdirSync(path.dirname(file()), { recursive: true });
        const tmp = `${file()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data));
        fs.renameSync(tmp, file());
    }
    catch { }
}

/**
 * Buckets with per-reply averages. `saved` / `savedTokens` = share of money / of tokens per reply saved against the "off"
 * bucket (null until both have enough replies). They differ on purpose: shorter chats use fewer tokens, but a compaction
 * rewrites the prompt cache, so money can go up while tokens go down.
 */
export function summary() {
    const data = load();
    const off = data.buckets.off;
    const share = (b, f) => (off && f(off) > 0 ? 1 - f(b) / b.replies / (f(off) / off.replies) : null);
    const usd = (b) => b.inputUsd + b.outputUsd;
    const tokens = (b) => b.input + b.output;
    const rows = Object.entries(data.buckets).map(([name, b]) => {
        const comparable = name !== 'off' && off && off.replies >= MIN_REPLIES && b.replies >= MIN_REPLIES;
        return { name, ...b, avgMs: b.replies ? b.ms / b.replies : 0, saved: comparable ? share(b, usd) : null, savedTokens: comparable ? share(b, tokens) : null };
    });
    const all = rows.reduce((a, r) => ({ replies: a.replies + r.replies, ms: a.ms + r.ms }), { replies: 0, ms: 0 });
    return { since: data.since, minReplies: MIN_REPLIES, rows, last: data.last, avgMs: all.replies ? all.ms / all.replies : 0 };
}
