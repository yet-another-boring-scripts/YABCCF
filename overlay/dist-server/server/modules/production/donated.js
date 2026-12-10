// Keys handed in by people ("register an account for a bonus"): the bot pays for them, this ledger counts what passed through each key.
// Only a hash of the key is kept here; the key itself lives in its provider's records like any other.
import { createHash } from 'node:crypto';
import { getConnection } from '../database/connection.js';
import { providerModelsDb } from '../database/index.js';
import { splitKeys } from '../providers/services/key-list.js';

export const hashKey = (key) => createHash('sha256').update(String(key)).digest('hex');
let ready = false;
const conn = () => {
    const db = getConnection();
    if (!ready) {
        db.exec('CREATE TABLE IF NOT EXISTS donated_keys (hash TEXT PRIMARY KEY, host TEXT NOT NULL, tokens INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0, first_at INTEGER, last_at INTEGER)');
        ready = true;
    }
    return db;
};

export const addDonated = (key, host) => conn().prepare('INSERT OR IGNORE INTO donated_keys (hash, host) VALUES (?, ?)').run(hashKey(key), host);
export const listDonated = () => conn().prepare('SELECT hash, host, tokens, requests, first_at AS firstAt, last_at AS lastAt FROM donated_keys').all();

/** The gateway calls this after every answer served by `key`; a key that was not handed in matches no row and costs one cheap UPDATE. */
export function noteKeyUse(key, tokens) {
    if (!key) return;
    try {
        const at = Date.now();
        conn().prepare('UPDATE donated_keys SET tokens = tokens + ?, requests = requests + 1, first_at = COALESCE(first_at, ?), last_at = ? WHERE hash = ?').run(Math.max(0, Math.round(tokens) || 0), at, at, hashKey(key));
    }
    catch (error) { console.warn('[donated] could not count a request:', error.message); }
}

// A handed-in key that keeps failing leaves the pool: DEAD_AFTER failures in a row (the key's own: refused or provider errors, not a busy model or a rate limit).
// Not when its record's other keys are failing too: then the provider is down, not the key.
const DEAD_AFTER = Number(process.env.YABCCF_DONATED_FAILS) || 7;
const streaks = new Map(); // key -> failures in a row
const isDonated = (key) => Boolean(conn().prepare('SELECT 1 FROM donated_keys WHERE hash = ?').get(hashKey(key)));
export const keyWorked = (key) => { streaks.delete(key); };
/** `siblings` are the other keys of the record the failure was on. True when the key was taken out of the pool. */
export function keyFailed(key, siblings) {
    const n = (streaks.get(key) ?? 0) + 1;
    streaks.set(key, n);
    if (n < DEAD_AFTER || !isDonated(key) || siblings.every((other) => streaks.has(other))) return false;
    for (const provider of ['codex', 'claude']) {
        for (const record of providerModelsDb.listCustomProviderModels(provider)) {
            const keys = splitKeys(record.config?.apiKey);
            if (keys.includes(key)) providerModelsDb.updateCustomProviderModel(provider, record.recordId, { id: record.modelId, model: record.model, config: { ...record.config, apiKey: keys.filter((other) => other !== key).join('\n') } });
        }
    }
    streaks.delete(key);
    console.warn(`[donated] a handed-in key left the pool after ${n} failures in a row`);
    return true;
}
