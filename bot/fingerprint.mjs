// Is the upstream the model it claims to be? A model asked for hundreds of "random" integers shows a habit (which numbers it likes, how it repeats,
// how it spreads) that differs between models. The reference is the public library of lm.ikale.io (tools/build-fingerprint.mjs turns it into
// fingerprint-reference.json); a response is compared with the habit of the claimed model and scored 0-100 by how typical it is for that model.
import { readFileSync } from 'node:fs';

const HI = 355, BINS = 16;

export const numbersOf = (text) => (String(text).match(/\d+/g) ?? []).map(Number).filter((n) => n >= 1 && n <= HI);

/** The habit of one response as numbers: spread over the range, last digits, round numbers, repeats, order, length. */
export function features(text, expected) {
    const nums = numbersOf(text);
    const n = nums.length || 1;
    const bins = Array(BINS).fill(0), last = Array(10).fill(0);
    let round = 0, rising = 0, jump = 0, edges = 0, sum = 0, sumSq = 0;
    nums.forEach((v, i) => {
        bins[Math.min(BINS - 1, Math.floor(((v - 1) / HI) * BINS))] += 1;
        last[v % 10] += 1;
        if (v % 10 === 0) round += 1;
        if (v <= 12 || v >= HI - 12) edges += 1;
        const x = v / HI;
        sum += x; sumSq += x * x;
        if (i) { if (v > nums[i - 1]) rising += 1; jump += Math.abs(v - nums[i - 1]) / HI; }
    });
    const mean = sum / n;
    return [...bins.map((c) => c / n), ...last.map((c) => c / n), round / n, edges / n, 1 - new Set(nums).size / n, rising / n, jump / n, mean, Math.sqrt(Math.max(0, sumSq / n - mean * mean)), Math.min(2, nums.length / (expected || 1))];
}

let reference;
const loaded = (file = new URL('./fingerprint-reference.json', import.meta.url)) => (reference ??= prepare(JSON.parse(readFileSync(file, 'utf8'))));

export const dist = (a, b, scale) => Math.sqrt(a.reduce((total, x, i) => total + ((x - b[i]) / scale[i]) ** 2, 0) / a.length);

/** Per model: the centre of its samples, and how far each of its own samples is from it (to turn a distance into "how typical"). */
export function prepare(raw) {
    const dims = raw.challenges.length ? Object.values(raw.models)[0][0].length : 0;
    const all = Object.values(raw.models).flatMap((rows) => rows.map((row) => ({ row, centre: mean(rows) })));
    const scale = Array.from({ length: dims }, (_, i) => Math.max(1e-3, Math.sqrt(all.reduce((total, { row, centre }) => total + (row[i] - centre[i]) ** 2, 0) / all.length)));
    const models = {};
    for (const [id, rows] of Object.entries(raw.models)) {
        const centre = mean(rows);
        models[id] = { centre, own: rows.map((row) => dist(row, centre, scale)).sort((a, b) => a - b), count: rows.length };
    }
    return { challenges: raw.challenges, scale, models, twins: raw.twins ?? {} };
}
export const mean = (rows) => rows[0].map((_, i) => rows.reduce((total, row) => total + row[i], 0) / rows.length);

export const knownModels = () => Object.keys(loaded().models);
export const challenges = () => loaded().challenges;

/** The reference id for a name like "claude-sonnet-5:ABK#2" or "Claude-Sonnet-5": null when the library has no such model. */
export const referenceId = (name) => {
    const id = String(name).toLowerCase().replace(/#\d+$/, '').replace(/:abk$/, '').trim();
    const dotted = id.replace(/-(\d)-(\d)(?=-|$)/, '-$1.$2'); // records say "claude-sonnet-5-5", the library "claude-sonnet-5.5"
    return [id, dotted].find((candidate) => loaded().models[candidate]) ?? null;
};

const TEMPERATURE = 0.01; // calibrated on held-out records of the library (tools/build-fingerprint.mjs); lower is stricter

/** Squared distance of 5 responses (scaled to 5 when there are more) to the centre of every model. */
const spread = (texts, expected) => {
    const { models, scale } = loaded();
    const vectors = texts.map((text, i) => features(text, expected[i]));
    return Object.fromEntries(Object.entries(models).map(([id, m]) => [id, (5 * vectors.reduce((total, v) => total + dist(v, m.centre, scale) ** 2, 0)) / vectors.length]));
};

export const mass = (d2, ids) => {
    const best = Math.min(...Object.values(d2));
    const weight = (id) => Math.exp(-(d2[id] - best) / TEMPERATURE);
    return (100 * ids.reduce((total, id) => total + weight(id), 0)) / Object.keys(d2).reduce((total, id) => total + weight(id), 0);
};

/** 0-100: how likely the responses came from the claimed model or from one the library cannot tell apart from it (its "twins"). */
export const similarity = (id, texts, expected) => Math.round(mass(spread(texts, expected), loaded().twins[id] ?? [id]));

/** The library model the responses look most like (for the report when a provider fails). */
export const closest = (texts, expected) => Object.entries(spread(texts, expected)).sort((a, b) => a[1] - b[1])[0][0];
