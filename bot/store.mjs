// The bot's own memory: who is on which tier, applications, payments. One SQLite file (node:sqlite, built into Node 22+).
// API keys and passwords are not stored here: keys live on the YABCCF server, the bot only knows account ids.
import { DatabaseSync } from 'node:sqlite';

export function openStore(file) {
    const db = new DatabaseSync(file);
    db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS people (
    tg_id INTEGER PRIMARY KEY,
    username TEXT,
    name TEXT,
    account_id INTEGER,                      -- the tg<id> account on the YABCCF server
    base_tier INTEGER NOT NULL DEFAULT 0,    -- the highest tier earned (0 = no account yet); paid time comes on top
    first_seen INTEGER NOT NULL,
    last_checkin TEXT,                       -- UTC day of the last check-in
    weekly_next INTEGER,                     -- tier 4: when the next weekly refill is due
    paid_until INTEGER,
    pending_add INTEGER NOT NULL DEFAULT 0,  -- tokens decided but not yet credited on the server (retried until they are)
    pending_set INTEGER,                     -- a balance to set (admin) or to raise to when pending_floor = 1 (tiers), same idea
    synced_group INTEGER,                    -- what the server was last told
    synced_slots INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, tier INTEGER NOT NULL, answers TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL, decided INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (tg_id INTEGER PRIMARY KEY, tier INTEGER NOT NULL, step INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, product TEXT NOT NULL, provider TEXT NOT NULL, amount TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', external TEXT, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS slots (id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, until INTEGER NOT NULL);
-- "Bring your key": the key itself lives on the server (a private custom model); only a hash is kept here, to refuse the same key twice.
CREATE TABLE IF NOT EXISTS byok (
    id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, record_id INTEGER NOT NULL, model TEXT NOT NULL, host TEXT NOT NULL, key_hash TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,     -- the owner has checked that the model is the original
    alive INTEGER NOT NULL DEFAULT 1,        -- the last checks of the key passed
    fails INTEGER NOT NULL DEFAULT 0,        -- failed checks in a row
    status TEXT NOT NULL DEFAULT 'active',   -- active, removed (by the person), rejected (by the owner)
    created INTEGER NOT NULL, checked INTEGER NOT NULL DEFAULT 0
);
-- "Register an account for a bonus": a key a person handed in (it lives on the server); the bot pays for it (keys-bot.mjs, donateTick)
CREATE TABLE IF NOT EXISTS donations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, host TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, created INTEGER NOT NULL,
    first_paid INTEGER NOT NULL DEFAULT 0,   -- the first request through the key has been paid
    seen_tokens INTEGER NOT NULL DEFAULT 0,  -- tokens through the key already paid for
    checked INTEGER NOT NULL,                -- the last hourly check (the days between two passing checks are paid)
    alive INTEGER NOT NULL DEFAULT 1, earned INTEGER NOT NULL DEFAULT 0, frac REAL NOT NULL DEFAULT 0
);
-- one row per model per status scan (a few thousand a day), the base of the all-time uptime percentage
CREATE TABLE IF NOT EXISTS uptime (at INTEGER NOT NULL, model TEXT NOT NULL, ok INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS uptime_at ON uptime (at);
CREATE INDEX IF NOT EXISTS uptime_model ON uptime (model);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, admin INTEGER NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
`);
    // Columns added after the first release: databases made by an older bot get them here.
    const have = db.prepare('PRAGMA table_info(people)').all().map((column) => column.name);
    if (!have.includes('banned')) db.exec('ALTER TABLE people ADD COLUMN banned INTEGER NOT NULL DEFAULT 0');
    // required channels: unsub = the key is switched off because the person left them, sub_checked = when the clock looked last
    for (const [name, type] of [['unsub', 'INTEGER NOT NULL DEFAULT 0'], ['sub_checked', 'INTEGER']]) if (!have.includes(name)) db.exec(`ALTER TABLE people ADD COLUMN ${name} ${type}`);
    // referrals: who invited this person, when they came, and where the reward stands (pending, paid, capped, void, expired)
    for (const [name, type] of [['referrer', 'INTEGER'], ['ref_at', 'INTEGER'], ['ref_status', 'TEXT'], ['ref_checked', 'INTEGER'], ['ref_paid_at', 'INTEGER']]) if (!have.includes(name)) db.exec(`ALTER TABLE people ADD COLUMN ${name} ${type}`);
    // perks: boost_tier = the tier a chat boost gives now (0 = none), boost_count = boosts counted, boost_checked = when it was looked at, promo_day = the last day the daily promo was taken
    for (const [name, type] of [['boost_tier', 'INTEGER NOT NULL DEFAULT 0'], ['boost_count', 'INTEGER NOT NULL DEFAULT 0'], ['boost_checked', 'INTEGER'], ['promo_day', 'TEXT'], ['key_hash', 'TEXT'], ['github_id', 'INTEGER'], ['github_login', 'TEXT'], ['pending_floor', 'INTEGER NOT NULL DEFAULT 0']]) if (!have.includes(name)) db.exec(`ALTER TABLE people ADD COLUMN ${name} ${type}`);
    // a model that is not in our list (/byok -> "not in the list"): custom = 1, source = where the person got it; it is public only after the owner allowed it
    const haveByok = db.prepare('PRAGMA table_info(byok)').all().map((column) => column.name);
    for (const [name, type] of [['custom', 'INTEGER NOT NULL DEFAULT 0'], ['source', 'TEXT']]) if (!haveByok.includes(name)) db.exec(`ALTER TABLE byok ADD COLUMN ${name} ${type}`);
    const one = (sql) => { const statement = db.prepare(sql); return (...args) => statement.get(...args); };
    const all = (sql) => { const statement = db.prepare(sql); return (...args) => statement.all(...args); };
    const run = (sql) => { const statement = db.prepare(sql); return (...args) => statement.run(...args); };
    return {
        db,
        close: () => db.close(),
        kv: { get: (key) => one('SELECT value FROM kv WHERE key = ?')(key)?.value ?? null, set: (key, value) => run('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')(key, String(value)) },
        one: (sql, ...args) => one(sql)(...args),
        all: (sql, ...args) => all(sql)(...args),
        run: (sql, ...args) => run(sql)(...args),
    };
}
