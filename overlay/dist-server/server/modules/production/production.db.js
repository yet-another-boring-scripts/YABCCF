// Production Server mode data: the mode flag, user roles, model groups and the per-instance model allowance.
// Tables and columns are created on first use, so there is no separate migration step.
import { getConnection } from '../database/connection.js';
import { appConfigDb } from '../database/repositories/app-config.js';

const MODE_KEY = 'production_mode:v1';
/** Key in a user's own instance DB: JSON list of {provider, modelId}. Absent = no limit (the admin's main instance). */
export const ALLOWED_KEY = 'yabccf_allowed_models:v1';

export class ProductionError extends Error {
    constructor(status, message, code = 'BAD_REQUEST') {
        super(message);
        this.status = status;
        this.code = code;
    }
}

let readyFor;
const db = () => {
    const conn = getConnection();
    if (readyFor !== conn) {
        conn.exec(`
CREATE TABLE IF NOT EXISTS model_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS model_group_items (
    group_id INTEGER NOT NULL,
    provider TEXT NOT NULL,
    model_id TEXT NOT NULL,
    PRIMARY KEY (group_id, provider, model_id)
);`);
        conn.exec('CREATE TABLE IF NOT EXISTS usage_daily (user_id INTEGER NOT NULL, day TEXT NOT NULL, tokens INTEGER NOT NULL DEFAULT 0, requests INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, day))');
        conn.exec('CREATE TABLE IF NOT EXISTS balances (user_id INTEGER PRIMARY KEY, tokens INTEGER NOT NULL DEFAULT 0)');
        conn.exec('CREATE TABLE IF NOT EXISTS key_ips (user_id INTEGER NOT NULL, ip TEXT NOT NULL, seen INTEGER NOT NULL, PRIMARY KEY (user_id, ip))');
        conn.exec('CREATE TABLE IF NOT EXISTS model_speed (model TEXT PRIMARY KEY, tps REAL NOT NULL, ttft_ms INTEGER NOT NULL, tokens INTEGER NOT NULL, at INTEGER NOT NULL)');
        conn.exec('CREATE TABLE IF NOT EXISTS frozen_users (user_id INTEGER PRIMARY KEY, at INTEGER NOT NULL, ips TEXT NOT NULL)');
        const groupColumns = new Set(conn.prepare('PRAGMA table_info(model_groups)').all().map((column) => column.name));
        for (const column of ['daily_tokens', 'pool_tokens', 'per_minute', 'concurrent', 'use_balance']) if (!groupColumns.has(column)) conn.exec(`ALTER TABLE model_groups ADD COLUMN ${column} INTEGER`);
        conn.exec('CREATE TABLE IF NOT EXISTS usage_extra_daily (user_id INTEGER NOT NULL, day TEXT NOT NULL, tokens INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, day))');
        if (!conn.prepare('PRAGMA table_info(model_group_items)').all().some((column) => column.name === 'daily_tokens')) conn.exec('ALTER TABLE model_group_items ADD COLUMN daily_tokens INTEGER');
        if (!groupColumns.has('system_prompt')) conn.exec('ALTER TABLE model_groups ADD COLUMN system_prompt TEXT');
        const columns = new Set(conn.prepare('PRAGMA table_info(users)').all().map((column) => column.name));
        if (!columns.has('role')) conn.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
        if (!columns.has('group_id')) conn.exec('ALTER TABLE users ADD COLUMN group_id INTEGER');
        if (!columns.has('extra_concurrent')) conn.exec('ALTER TABLE users ADD COLUMN extra_concurrent INTEGER NOT NULL DEFAULT 0');
        readyFor = conn;
    }
    return conn;
};

// ---- mode ----------------------------------------------------------------------------------------------------------
export const isProductionMode = () => appConfigDb.get(MODE_KEY) === '1';
export const setProductionMode = (enabled) => {
    appConfigDb.set(MODE_KEY, enabled ? '1' : '0');
    if (enabled) ensureAdmin();
};

// ---- users ---------------------------------------------------------------------------------------------------------
const USER_SELECT = `SELECT u.id, u.username, u.role, u.group_id AS groupId, g.name AS groupName, u.is_active AS active,
    u.extra_concurrent AS extraConcurrent, COALESCE((SELECT tokens FROM balances WHERE user_id = u.id), 0) AS balance,
    u.created_at AS createdAt, u.last_login AS lastLogin
    FROM users u LEFT JOIN model_groups g ON g.id = u.group_id`;
const publicUser = (row) => row && { ...row, active: Boolean(row.active) };

/** Keeps at least one active admin: the lowest-id active user is promoted when none is left (e.g. the only user before this mode existed). */
export function ensureAdmin() {
    const conn = db();
    if (conn.prepare("SELECT 1 FROM users WHERE role = 'admin' AND is_active = 1").get()) return;
    conn.prepare("UPDATE users SET role = 'admin' WHERE id = (SELECT id FROM users WHERE is_active = 1 ORDER BY id LIMIT 1)").run();
}

export const listUsers = () => db().prepare(`${USER_SELECT} ORDER BY u.id`).all().map(publicUser);
export const getUser = (id) => publicUser(db().prepare(`${USER_SELECT} WHERE u.id = ?`).get(id));
export const isAdmin = (userId) => {
    ensureAdmin();
    return db().prepare("SELECT 1 FROM users WHERE id = ? AND role = 'admin' AND is_active = 1").get(userId) !== undefined;
};
const activeAdmins = () => db().prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND is_active = 1").get().n;

export const USERNAME = /^[A-Za-z0-9._-]{3,64}$/;
/** admin: the whole server. user: own workspace (an instance) plus the API. api: the API only, never gets a workspace. */
export const ROLES = ['admin', 'user', 'api'];
export const isApiOnly = (userId) => db().prepare("SELECT 1 FROM users WHERE id = ? AND role = 'api' AND is_active = 1").get(userId) !== undefined;
export const MIN_PASSWORD = 8;

export function createUser({ username, passwordHash, role = 'user', groupId = null }) {
    if (!USERNAME.test(username || '')) throw new ProductionError(400, 'Username: 3-64 characters, letters, digits, . _ -');
    if (!ROLES.includes(role)) throw new ProductionError(400, 'role must be "admin", "user" or "api"');
    if (groupId !== null && !db().prepare('SELECT 1 FROM model_groups WHERE id = ?').get(groupId)) throw new ProductionError(400, 'Unknown group');
    try {
        const result = db().prepare('INSERT INTO users (username, password_hash, role, group_id) VALUES (?, ?, ?, ?)').run(username, passwordHash, role, groupId);
        return getUser(result.lastInsertRowid);
    }
    catch (error) {
        if (String(error?.code).startsWith('SQLITE_CONSTRAINT')) throw new ProductionError(409, 'Username already exists', 'CONFLICT');
        throw error;
    }
}

export function updateUser(id, patch) {
    const conn = db();
    const user = getUser(id);
    if (!user) throw new ProductionError(404, 'No such user', 'NOT_FOUND');
    const next = { role: patch.role ?? user.role, groupId: patch.groupId === undefined ? user.groupId : patch.groupId, active: patch.active ?? user.active, extra: patch.extraConcurrent ?? user.extraConcurrent };
    if (!Number.isInteger(next.extra) || next.extra < 0 || next.extra > 100) throw new ProductionError(400, 'extraConcurrent: a whole number from 0 to 100');
    if (!ROLES.includes(next.role)) throw new ProductionError(400, 'role must be "admin", "user" or "api"');
    if (typeof next.active !== 'boolean') throw new ProductionError(400, 'active must be true or false');
    if (next.groupId !== null && !conn.prepare('SELECT 1 FROM model_groups WHERE id = ?').get(next.groupId)) throw new ProductionError(400, 'Unknown group');
    const stillAdmin = next.role === 'admin' && next.active;
    if (user.role === 'admin' && user.active && !stillAdmin && activeAdmins() <= 1) {
        throw new ProductionError(409, 'The last active admin cannot be demoted or deactivated', 'LAST_ADMIN');
    }
    conn.prepare('UPDATE users SET role = ?, group_id = ?, is_active = ?, extra_concurrent = ? WHERE id = ?').run(next.role, next.groupId, next.active ? 1 : 0, next.extra, id);
    return getUser(id);
}

export function setPasswordHash(id, passwordHash) {
    if (!getUser(id)) throw new ProductionError(404, 'No such user', 'NOT_FOUND');
    db().prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, id);
}

export function deleteUser(id, actingUserId) {
    const conn = db();
    const user = getUser(id);
    if (!user) throw new ProductionError(404, 'No such user', 'NOT_FOUND');
    if (id === actingUserId) throw new ProductionError(409, 'You cannot delete your own account', 'SELF');
    if (user.role === 'admin' && user.active && activeAdmins() <= 1) throw new ProductionError(409, 'The last active admin cannot be deleted', 'LAST_ADMIN');
    // Explicit deletes: the schema has no ON DELETE CASCADE for these.
    conn.transaction(() => {
        for (const table of ['api_keys', 'user_credentials', 'user_notification_preferences', 'user_preferences', 'usage_daily', 'usage_extra_daily', 'balances']) {
            try { conn.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(id); } catch { /* table absent in this build */ }
        }
        conn.prepare('DELETE FROM users WHERE id = ?').run(id);
    })();
}

// ---- API keys (of any user; the panel manages them) ----------------------------------------------------------------
export const listKeys = (userId) => db().prepare('SELECT id, key_name AS name, api_key AS key, created_at AS createdAt, last_used AS lastUsed, is_active AS active FROM api_keys WHERE user_id = ? ORDER BY id').all(userId)
    .map((row) => ({ id: row.id, name: row.name, preview: `${row.key.slice(0, 7)}…${row.key.slice(-4)}`, createdAt: row.createdAt, lastUsed: row.lastUsed, active: Boolean(row.active) }));

// ---- model groups --------------------------------------------------------------------------------------------------
const PROVIDER = /^[a-z][a-z0-9_-]{0,31}$/;

/** [{provider, modelId, dailyTokens?}] (dailyTokens: the model has its own daily quota shared by all such models, not paid from the balance) with modelId "*" meaning every model of that provider. */
export function normalizeItems(items) {
    if (!Array.isArray(items)) throw new ProductionError(400, 'items must be an array of {provider, modelId}');
    const unique = new Map();
    for (const item of items) {
        const provider = typeof item?.provider === 'string' ? item.provider.trim() : '';
        const modelId = typeof item?.modelId === 'string' ? item.modelId.trim() : '';
        if (!PROVIDER.test(provider) || !modelId || modelId.length > 200) throw new ProductionError(400, 'Each item needs a provider and a modelId ("*" for all models of the provider)');
        const dailyTokens = item.dailyTokens ?? null;
        if (dailyTokens !== null && (!Number.isInteger(dailyTokens) || dailyTokens < 1 || dailyTokens > LIMIT_MAX)) throw new ProductionError(400, 'dailyTokens of an item must be a whole number from 1');
        unique.set(`${provider}\n${modelId}`, dailyTokens === null ? { provider, modelId } : { provider, modelId, dailyTokens });
    }
    return [...unique.values()];
}

const groupItems = (id) => db().prepare('SELECT provider, model_id AS modelId, daily_tokens AS dailyTokens FROM model_group_items WHERE group_id = ? ORDER BY provider, model_id').all(id).map(({ dailyTokens, ...item }) => (dailyTokens ? { ...item, dailyTokens } : item));
const withItems = (row) => row && { ...row, items: groupItems(row.id) };

const GROUP_SELECT = `SELECT g.id, g.name, g.daily_tokens AS dailyTokens, g.pool_tokens AS poolTokens, g.per_minute AS perMinute, g.concurrent AS concurrent, g.use_balance AS useBalance, g.system_prompt AS systemPrompt,
    (SELECT COUNT(*) FROM users WHERE group_id = g.id) AS userCount FROM model_groups g`;
// limits: null = unlimited. dailyTokens per user and day, poolTokens for the whole group and day (both UTC days), perMinute requests per user,
// concurrent requests running at once per user (plus the user's extraConcurrent). useBalance: every answer is paid from the user's token balance.
const withGroup = (row) => {
    if (!row) return row;
    const { dailyTokens, poolTokens, perMinute, concurrent, useBalance, ...rest } = row;
    return withItems({ ...rest, limits: { dailyTokens, poolTokens, perMinute, concurrent, useBalance: Boolean(useBalance) } });
};
export const listGroups = () => db().prepare(`${GROUP_SELECT} ORDER BY g.id`).all().map(withGroup);
export const getGroup = (id) => withGroup(db().prepare(`${GROUP_SELECT} WHERE g.id = ?`).get(id));

const LIMIT_MAX = 1e12;
/** A limit that is not mentioned keeps its current value (`current`); null clears it. */
function normalizeLimits(limits, current) {
    if (limits === null || typeof limits !== 'object' || Array.isArray(limits)) throw new ProductionError(400, 'limits must be an object: {dailyTokens, poolTokens, perMinute, concurrent, useBalance}');
    const clean = {};
    for (const name of ['dailyTokens', 'poolTokens', 'perMinute', 'concurrent']) {
        const value = limits[name] === undefined ? current[name] : limits[name];
        if (value !== null && !(Number.isInteger(value) && value >= 1 && value <= LIMIT_MAX)) throw new ProductionError(400, `${name}: a whole number from 1, or null for no limit`);
        clean[name] = value;
    }
    clean.useBalance = limits.useBalance === undefined ? current.useBalance : limits.useBalance;
    if (typeof clean.useBalance !== 'boolean') throw new ProductionError(400, 'useBalance must be true or false');
    return clean;
}

const PROMPT_MAX = 8000;
/** The text added to the system prompt of every request of this group's users; undefined keeps it, null or "" clears it. */
function normalizePrompt(value) {
    if (value === undefined) return undefined;
    if (value === null || (typeof value === 'string' && !value.trim())) return null;
    if (typeof value !== 'string' || value.length > PROMPT_MAX) throw new ProductionError(400, `systemPrompt: text of up to ${PROMPT_MAX} characters, or null`);
    return value.trim();
}

export function saveGroup(id, { name, items, limits, systemPrompt }) {
    const conn = db();
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName || cleanName.length > 64) throw new ProductionError(400, 'Group name: 1-64 characters');
    const cleanItems = items === undefined ? undefined : normalizeItems(items);
    const cleanPrompt = normalizePrompt(systemPrompt);
    const cleanLimits = limits === undefined ? undefined : normalizeLimits(limits, (id === null ? null : getGroup(id)?.limits) ?? { dailyTokens: null, poolTokens: null, perMinute: null, concurrent: null, useBalance: false });
    let groupId = id;
    try {
        conn.transaction(() => {
            if (id === null) groupId = conn.prepare('INSERT INTO model_groups (name) VALUES (?)').run(cleanName).lastInsertRowid;
            else if (!conn.prepare('UPDATE model_groups SET name = ? WHERE id = ?').run(cleanName, id).changes) throw new ProductionError(404, 'No such group', 'NOT_FOUND');
            if (cleanLimits) conn.prepare('UPDATE model_groups SET daily_tokens = ?, pool_tokens = ?, per_minute = ?, concurrent = ?, use_balance = ? WHERE id = ?')
                .run(cleanLimits.dailyTokens, cleanLimits.poolTokens, cleanLimits.perMinute, cleanLimits.concurrent, cleanLimits.useBalance ? 1 : 0, groupId);
            if (cleanPrompt !== undefined) conn.prepare('UPDATE model_groups SET system_prompt = ? WHERE id = ?').run(cleanPrompt, groupId);
            if (cleanItems) {
                conn.prepare('DELETE FROM model_group_items WHERE group_id = ?').run(groupId);
                const insert = conn.prepare('INSERT INTO model_group_items (group_id, provider, model_id, daily_tokens) VALUES (?, ?, ?, ?)');
                for (const item of cleanItems) insert.run(groupId, item.provider, item.modelId, item.dailyTokens ?? null);
            }
        })();
    }
    catch (error) {
        if (String(error?.code).startsWith('SQLITE_CONSTRAINT')) throw new ProductionError(409, 'A group with this name already exists', 'CONFLICT');
        throw error;
    }
    return getGroup(groupId);
}

export function deleteGroup(id) {
    const conn = db();
    if (!getGroup(id)) throw new ProductionError(404, 'No such group', 'NOT_FOUND');
    conn.transaction(() => {
        conn.prepare('UPDATE users SET group_id = NULL WHERE group_id = ?').run(id);
        conn.prepare('DELETE FROM model_group_items WHERE group_id = ?').run(id);
        conn.prepare('DELETE FROM model_groups WHERE id = ?').run(id);
    })();
}

export const usersInGroup = (groupId) => db().prepare('SELECT id FROM users WHERE group_id = ?').all(groupId).map((row) => row.id);

// ---- usage and limits ----------------------------------------------------------------------------------------------
const today = () => new Date().toISOString().slice(0, 10);
/** The limits of the user's group, or null for admins and users without a group (those are not limited here). */
export function limitsFor(userId) {
    if (isAdmin(userId)) return null;
    const row = db().prepare('SELECT g.id AS groupId, g.daily_tokens AS dailyTokens, g.pool_tokens AS poolTokens, g.per_minute AS perMinute, g.concurrent AS concurrent, g.use_balance AS useBalance, g.system_prompt AS systemPrompt, u.extra_concurrent AS extraConcurrent FROM users u JOIN model_groups g ON g.id = u.group_id WHERE u.id = ?').get(userId);
    return row && { ...row, useBalance: Boolean(row.useBalance) };
}

// ---- token balance (groups with useBalance spend it; the Telegram bot and the panel fill it) ----------------------------
export const balanceOf = (userId) => db().prepare('SELECT tokens FROM balances WHERE user_id = ?').get(userId)?.tokens ?? 0;
const BALANCE_MAX = 1e13;
/** {add} adds (a negative number takes away), {set} replaces; the balance never goes below zero. Returns the new balance. */
export function changeBalance(userId, { add, set }) {
    if (!getUser(userId)) throw new ProductionError(404, 'No such user', 'NOT_FOUND');
    const value = set === undefined ? add : set;
    if ((add === undefined) === (set === undefined) || !Number.isInteger(value) || Math.abs(value) > BALANCE_MAX || (set !== undefined && value < 0)) {
        throw new ProductionError(400, 'Send exactly one of add (a whole number) or set (a whole number from 0)');
    }
    const conn = db();
    if (set !== undefined) conn.prepare('INSERT INTO balances (user_id, tokens) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET tokens = excluded.tokens').run(userId, set);
    else conn.prepare('INSERT INTO balances (user_id, tokens) VALUES (?, MAX(0, ?)) ON CONFLICT (user_id) DO UPDATE SET tokens = MAX(0, tokens + ?)').run(userId, add, add);
    return balanceOf(userId);
}
export const spendBalance = (userId, tokens) => db().prepare('UPDATE balances SET tokens = MAX(0, tokens - ?) WHERE user_id = ?').run(Math.max(0, Math.round(tokens)), userId);
export function addUsage(userId, tokens) {
    db().prepare('INSERT INTO usage_daily (user_id, day, tokens, requests) VALUES (?, ?, ?, 1) ON CONFLICT (user_id, day) DO UPDATE SET tokens = tokens + excluded.tokens, requests = requests + 1').run(userId, today(), Math.max(0, Math.round(tokens)));
}
export function addExtraUsage(userId, tokens) {
    db().prepare('INSERT INTO usage_extra_daily (user_id, day, tokens) VALUES (?, ?, ?) ON CONFLICT (user_id, day) DO UPDATE SET tokens = tokens + excluded.tokens').run(userId, today(), Math.max(0, Math.round(tokens)));
}
export const extraUsageToday = (userId) => db().prepare('SELECT tokens FROM usage_extra_daily WHERE user_id = ? AND day = ?').get(userId, today())?.tokens ?? 0;
export const usageToday = (userId) => db().prepare('SELECT tokens, requests FROM usage_daily WHERE user_id = ? AND day = ?').get(userId, today()) ?? { tokens: 0, requests: 0 };
/** Successful requests of the user, all days (the bot's referral check asks for it). */
export const requestsTotal = (userId) => db().prepare('SELECT COALESCE(SUM(requests), 0) AS n FROM usage_daily WHERE user_id = ?').get(userId).n;
export const poolUsageToday = (groupId) => db().prepare('SELECT COALESCE(SUM(d.tokens), 0) AS tokens FROM usage_daily d JOIN users u ON u.id = d.user_id WHERE u.group_id = ? AND d.day = ?').get(groupId, today()).tokens;

// ---- what a user may run -------------------------------------------------------------------------------------------
/** null = everything (admins). Otherwise the items of the user's group; a user without a group may run nothing. */
export function allowanceFor(userId) {
    if (isAdmin(userId)) return null;
    return db().prepare('SELECT i.provider, i.model_id AS modelId, i.daily_tokens AS dailyTokens FROM users u JOIN model_group_items i ON i.group_id = u.group_id WHERE u.id = ?').all(userId);
}

/** A run without an explicit model uses the provider default, so it needs provider-wide access ("*"). */
export const modelAllowed = (allowance, provider, model) => allowance === null
    || allowance.some((item) => item.provider === provider && (item.modelId === '*' || (Boolean(model) && item.modelId === model)));

/** Inside a user's own instance: the allowance stored by the gateway, or null when this process is not limited. */
export function instanceAllowance() {
    const raw = appConfigDb.get(ALLOWED_KEY);
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    }
    catch {
        return []; // unreadable limit: allow nothing rather than everything
    }
}

/** Filters a provider catalog ({OPTIONS, DEFAULT, ...}) down to the models the instance may use. */
export function restrictCatalog(provider, catalog) {
    const allowance = instanceAllowance();
    if (allowance === null) return catalog;
    const options = catalog.OPTIONS.filter((option) => modelAllowed(allowance, provider, option.value));
    const keepsDefault = options.some((option) => option.value === catalog.DEFAULT);
    return { ...catalog, OPTIONS: options, DEFAULT: keepsDefault ? catalog.DEFAULT : (options[0]?.value ?? '') };
}

// ---- anti-abuse: one key shared by many people -----------------------------------------------------------------------
// shortcut: the limit is a constant (3 addresses in 24 h); make it a setting when the owner wants to tune it.
export const MAX_IPS = 3;
const IP_WINDOW_MS = 24 * 3600_000;
export const isFrozen = (userId) => db().prepare('SELECT 1 FROM frozen_users WHERE user_id = ?').get(userId) !== undefined;
export const listFrozen = () => db().prepare('SELECT f.user_id AS userId, u.username, f.at, f.ips FROM frozen_users f LEFT JOIN users u ON u.id = f.user_id ORDER BY f.at').all().map((row) => ({ ...row, ips: JSON.parse(row.ips) }));
export const unfreeze = (userId) => {
    db().prepare('DELETE FROM frozen_users WHERE user_id = ?').run(userId);
    db().prepare('DELETE FROM key_ips WHERE user_id = ?').run(userId); // a fresh count, otherwise the next request freezes them again
};
/** Records the address a key was used from; more than MAX_IPS different ones within 24 h freezes the user. Returns true when the user is (now) frozen. */
export function noteIp(userId, ip, now = Date.now()) {
    if (isFrozen(userId)) return true;
    if (!ip) return false;
    const conn = db();
    conn.prepare('DELETE FROM key_ips WHERE user_id = ? AND seen < ?').run(userId, now - IP_WINDOW_MS);
    conn.prepare('INSERT INTO key_ips (user_id, ip, seen) VALUES (?, ?, ?) ON CONFLICT (user_id, ip) DO UPDATE SET seen = excluded.seen').run(userId, ip, now);
    const ips = conn.prepare('SELECT ip FROM key_ips WHERE user_id = ?').all(userId).map((row) => row.ip);
    if (ips.length <= MAX_IPS) return false;
    conn.prepare('INSERT OR REPLACE INTO frozen_users (user_id, at, ips) VALUES (?, ?, ?)').run(userId, now, JSON.stringify(ips));
    return true;
}

/** The speed of the last real streamed answer of a model: output tokens per second after the first byte, and the wait for it. */
export const noteSpeed = (model, { tps, ttftMs, tokens }) => db().prepare('INSERT OR REPLACE INTO model_speed (model, tps, ttft_ms, tokens, at) VALUES (?, ?, ?, ?, ?)').run(model, tps, ttftMs, tokens, Date.now());
export const listSpeeds = () => db().prepare('SELECT model, tps, ttft_ms AS ttftMs, tokens, at FROM model_speed ORDER BY model').all();
