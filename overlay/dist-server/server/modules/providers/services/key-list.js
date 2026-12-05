// A custom model's apiKey field may hold several keys of one endpoint (separated by comma, space or newline): every key has its
// own spending limit upstream, so requests rotate over them and a key that is out of quota is skipped for a while.
export const splitKeys = (value) => [...new Set(String(value ?? '').split(/[\s,;]+/).filter(Boolean))];

const turns = new Map(); // the field's text -> how many times it was asked
const coolingUntil = new Map(); // key -> time it may be used again

export const isCooling = (key) => (coolingUntil.get(key) ?? 0) > Date.now();
export const coolDown = (key, ms) => coolingUntil.set(key, Date.now() + ms);

/** The keys in the order to try: rotated for an even spread, keys that are cooling down last (never dropped: all may be fine again). */
export function keysToTry(value) {
    const all = splitKeys(value);
    if (all.length < 2) return all;
    const turn = turns.get(value) ?? 0;
    turns.set(value, turn + 1);
    const rotated = [...all.slice(turn % all.length), ...all.slice(0, turn % all.length)];
    const now = Date.now();
    const ready = (key) => (coolingUntil.get(key) ?? 0) <= now;
    return [...rotated.filter(ready), ...rotated.filter((key) => !ready(key))];
}
