#!/usr/bin/env node
// Telegram bot that hands out free API keys for one YABCCF model (see bot/README.md).
// Every Telegram user becomes an "api" account (tg<id>) in one model group of a YABCCF Production Server; the group's
// limits (tokens a day per user, a shared daily pool, requests a minute) are set in the YABCCF admin panel and decide how
// much a free key can use. The bot only talks to the admin API of the server: it keeps no keys and no passwords of users.
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const KEY_NAME = 'bot';
const publicName = (modelId) => modelId.replace(/#\d+$/, ''); // "gpt-6.1-sol#2" is shown as "gpt-6.1-sol"
const html = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const number = (value) => new Intl.NumberFormat('ru-RU').format(value);

export function configFromEnv(env = process.env) {
    const need = (name) => {
        if (!env[name]) throw new Error(`${name} is not set`);
        return env[name];
    };
    const int = (name, fallback) => {
        const value = env[name] === undefined || env[name] === '' ? fallback : Number(env[name]);
        if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number from 1`);
        return value;
    };
    return {
        telegramToken: need('TELEGRAM_BOT_TOKEN'),
        serverUrl: (env.YABCCF_URL || 'http://127.0.0.1:3001').replace(/\/+$/, ''),
        adminUser: need('YABCCF_ADMIN_USER'),
        adminPassword: need('YABCCF_ADMIN_PASS'),
        publicApiUrl: need('PUBLIC_API_URL').replace(/\/+$/, ''), // what users put in their client, ends with /v1
        provider: env.FREE_MODEL_PROVIDER || 'codex',
        modelId: env.FREE_MODEL_ID || 'gpt-6.1-sol#2',
        groupName: env.FREE_GROUP || 'Free',
        // Used only when the group is created; after that the admin panel owns the limits.
        defaultLimits: { dailyTokens: int('FREE_DAILY_TOKENS', 500_000), poolTokens: int('FREE_POOL_TOKENS', 20_000_000), perMinute: int('FREE_PER_MINUTE', 10) },
        maxUsers: int('MAX_USERS', 1000),
        cooldownMs: 5000, // between two /key or /newkey of one person
        stateFile: env.STATE_FILE || 'free-keys-bot.state.json',
    };
}

export function createBot(config, { send, fetchImpl = fetch, log = console } = {}) {
    let token = null;
    let groupId = null;
    const userIds = new Map(); // telegram id -> account id, filled on first use
    const lastAsk = new Map(); // telegram id -> time of the last key request

    async function api(method, route, body, retried = false) {
        if (!token) token = await login();
        const res = await fetchImpl(`${config.serverUrl}/api/admin${route}`, {
            method,
            headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        if ((res.status === 401 || res.status === 403) && !retried) {
            token = null;
            return api(method, route, body, true);
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, code: data.code });
        return data;
    }

    async function login() {
        const res = await fetchImpl(`${config.serverUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: config.adminUser, password: config.adminPassword }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.token) throw new Error(`admin login failed (HTTP ${res.status})`);
        return data.token;
    }

    /** Checks the server is in Production mode and makes sure the free group exists. Called once at start. */
    async function prepare() {
        const status = await api('GET', '/status');
        if (!status.enabled) throw new Error('Production Server mode is off: switch it on at /admin first');
        const find = async () => (await api('GET', '/groups')).groups.find((group) => group.name === config.groupName);
        let group = await find();
        if (!group) {
            try {
                group = (await api('POST', '/groups', { name: config.groupName, items: [{ provider: config.provider, modelId: config.modelId }], limits: config.defaultLimits })).group;
                log.info?.(`created group "${config.groupName}" with ${JSON.stringify(config.defaultLimits)}`);
            }
            catch (error) {
                if (error.status !== 409) throw error;
                group = await find();
            }
        }
        else if (!group.items.some((item) => item.provider === config.provider && (item.modelId === config.modelId || item.modelId === '*'))) {
            log.warn?.(`group "${config.groupName}" does not hold ${config.provider}/${config.modelId}: its users cannot use the model`);
        }
        groupId = group.id;
        return group;
    }

    /** {id}, {full} when sign-ups are closed, {blocked} when the admin disabled the account, null when there is none and create is off.
     *  A fresh lookup reads the user list (it knows who was disabled); the cached id is enough for read-only commands. */
    async function accountOf(telegramId, { create, fresh = false }) {
        const name = `tg${telegramId}`;
        if (!fresh && userIds.has(telegramId)) return { id: userIds.get(telegramId) };
        const all = (await api('GET', '/users')).users;
        const found = all.find((user) => user.username === name);
        if (found) {
            userIds.set(telegramId, found.id);
            return found.active ? { id: found.id } : { blocked: true };
        }
        if (!create) return null;
        if (all.filter((user) => user.groupId === groupId).length >= config.maxUsers) return { full: true };
        const made = await api('POST', '/users', { username: name, password: randomBytes(24).toString('hex'), role: 'api', groupId });
        userIds.set(telegramId, made.user.id);
        return { id: made.user.id };
    }

    const keysOf = async (id) => (await api('GET', `/users/${id}/api-keys`)).keys.filter((key) => key.name === KEY_NAME);

    async function issue(id, rotate) {
        const existing = await keysOf(id);
        if (existing.length && !rotate) return { existing: existing[0] };
        for (const key of existing) await api('DELETE', `/users/${id}/api-keys/${key.id}`);
        return { key: (await api('POST', `/users/${id}/api-keys`, { name: KEY_NAME })).key.key };
    }

    const helpText = () => [
        `Бесплатный API-ключ для модели ${publicName(config.modelId)} (формат OpenAI).`,
        '',
        '/key — получить ключ',
        '/newkey — выпустить новый (старый перестанет работать)',
        '/me — сколько токенов осталось сегодня',
        '',
        `Адрес: ${config.publicApiUrl}`,
        `Модель: ${publicName(config.modelId)}`,
        '',
        'Пример:',
        `curl ${config.publicApiUrl}/chat/completions -H "Authorization: Bearer ВАШ_КЛЮЧ" -H "Content-Type: application/json" -d '{"model":"${publicName(config.modelId)}","messages":[{"role":"user","content":"Привет"}]}'`,
    ].join('\n');

    async function keyMessage(telegramId, rotate) {
        const now = Date.now();
        if (now - (lastAsk.get(telegramId) ?? 0) < config.cooldownMs) return { text: 'Не так быстро, подожди несколько секунд.' };
        lastAsk.set(telegramId, now);
        const account = await accountOf(telegramId, { create: true, fresh: true });
        if (account.blocked) return { text: 'Твой аккаунт отключён администратором.' };
        if (account.full) return { text: 'Бесплатные ключи закончились: набор закрыт. Попробуй позже.' };
        const { key, existing } = await issue(account.id, rotate);
        if (existing) return { text: `Ключ уже выдан: ${existing.preview}\nПолный ключ показывается один раз. Потерял? /newkey выпустит новый, старый перестанет работать.` };
        return {
            html: true,
            text: `Твой ключ (показан один раз, сохрани):\n<code>${html(key)}</code>\n\nАдрес: <code>${html(config.publicApiUrl)}</code>\nМодель: <code>${html(publicName(config.modelId))}</code>\n\nЛимиты смотри в /me.`,
        };
    }

    async function usageMessage(telegramId) {
        const account = await accountOf(telegramId, { create: false });
        if (!account) return { text: 'Ключа ещё нет. Набери /key.' };
        const usage = await api('GET', `/users/${account.id}/usage`);
        const { limits } = usage;
        const lines = [`Сегодня (день считается по UTC, сброс в 00:00 UTC):`, `использовано ${number(usage.tokens)} токенов, запросов: ${number(usage.requests)}`];
        if (limits?.dailyTokens) lines.push(`лимит: ${number(limits.dailyTokens)} токенов в день, осталось ${number(Math.max(0, limits.dailyTokens - usage.tokens))}`);
        if (limits?.perMinute) lines.push(`не больше ${number(limits.perMinute)} запросов в минуту`);
        if (limits?.poolTokens && usage.poolTokens >= limits.poolTokens) lines.push('Общий дневной лимит всех бесплатных ключей исчерпан, он обновится в 00:00 UTC.');
        return { text: lines.join('\n') };
    }

    /** One Telegram update. Never throws: a failure is logged and the user gets a short apology. */
    async function handle(update) {
        const message = update?.message;
        if (!message?.text || message.chat?.type !== 'private' || !message.from) return;
        const command = message.text.trim().split(/[\s@]/)[0].toLowerCase();
        const telegramId = message.from.id;
        try {
            let reply;
            if (command === '/start' || command === '/help') reply = { text: helpText() };
            else if (command === '/key') reply = await keyMessage(telegramId, false);
            else if (command === '/newkey') reply = await keyMessage(telegramId, true);
            else if (command === '/me' || command === '/usage') reply = await usageMessage(telegramId);
            else return;
            await send(message.chat.id, reply.text, reply.html ? { parse_mode: 'HTML' } : {});
        }
        catch (error) {
            log.error?.(`update ${update.update_id}: ${error.message}`);
            const text = error.status === 409 && error.code === 'CONFLICT' ? 'Аккаунт уже создаётся, повтори команду.' : 'Что-то пошло не так, попробуй через минуту.';
            await send(message.chat.id, text, {}).catch(() => {});
        }
    }

    return { prepare, handle };
}

// ---- Telegram long polling ---------------------------------------------------------------------------------------------
async function run() {
    const config = configFromEnv();
    const call = async (method, params) => {
        const res = await fetch(`https://api.telegram.org/bot${config.telegramToken}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) });
        const data = await res.json().catch(() => ({}));
        if (!data.ok) throw new Error(`telegram ${method}: ${data.description || res.status}`);
        return data.result;
    };
    const bot = createBot(config, { send: (chatId, text, extra) => call('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true, ...extra }) });
    await bot.prepare();
    let offset = 0;
    try { offset = JSON.parse(readFileSync(config.stateFile, 'utf8')).offset ?? 0; } catch { /* first start */ }
    console.info('free keys bot is running');
    for (;;) {
        let updates;
        try {
            updates = await call('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] });
        }
        catch (error) {
            console.error(error.message);
            await new Promise((resolve) => setTimeout(resolve, 5000));
            continue;
        }
        for (const update of updates) {
            await bot.handle(update);
            offset = update.update_id + 1;
        }
        if (updates.length) writeFileSync(config.stateFile, JSON.stringify({ offset }));
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    run().catch((error) => {
        console.error(error.message);
        process.exit(1);
    });
}
