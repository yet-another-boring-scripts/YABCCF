#!/usr/bin/env node
// Telegram bot that sells and hands out API keys of one model on a YABCCF Production Server, in five tiers (see bot/README.md).
// Every person becomes an "api" account (tg<id>) on the server. The tier decides the model group (how many requests may run
// at once) and how the token balance is filled; the server spends the balance and stops a key at zero. The bot talks only to
// the admin API of the server and to Telegram, and keeps its own small SQLite file (store.mjs).
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { english } from './site-text.mjs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { byokTier, createByok } from './byok.mjs';
import { createAdmin } from './admin.mjs';
import { createCispay, cispayFromEnv } from './cispay.mjs';
import { BILLION, UNLIMITED_AT, ULTRA_SLOTS, SLOT_MAX, createPricing, parseProduct, pricingFromEnv, productOf } from './pricing.mjs';
import { createVerifier } from './verify.mjs';
import { legacyToRich, richRefused, table } from './rich.mjs';
import { openStore } from './store.mjs';
import { siteListener } from './site.mjs';
import { webhookFromEnv, webhookListener } from './webhook.mjs';

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const KEY_NAME = 'bot';

// grant: tokens credited once when the tier is reached. checkin: tokens a day for /checkin. weekly: the balance is set to this every week.
// extra: tokens a day on the extra models (config.extraModels), a quota apart from the balance; no `extra` = no limit.
// concurrent: requests that may run at once (parallel sub-agents count). unlimited: the group does not spend the balance.
const DEFAULT_TIERS = {
    1: { name: 'Проба', group: 'Tier 1 Trial', concurrent: 1, grant: 5_000_000, checkin: 500_000, extra: 5_000_000 },
    2: { name: 'Участник', group: 'Tier 2 Member', concurrent: 1, grant: 10_000_000, checkin: 1_000_000, extra: 30_000_000 },
    3: { name: 'Одобренный', group: 'Tier 3 Approved', concurrent: 1, grant: 50_000_000, checkin: 5_000_000, extra: 100_000_000 },
    4: { name: 'Проверенный', group: 'Tier 4 Verified', concurrent: 2, weekly: 150_000_000, extra: 300_000_000 },
    5: { name: 'Безлимит', group: 'Tier 5 Paid', concurrent: 5, unlimited: true },
    6: { name: 'Безлимитище', group: 'Tier 6 Elite', concurrent: null, unlimited: true }, // not for sale and not on the list of tiers: the owner hands it to a few people
};
export const TIERS = DEFAULT_TIERS;

const PRODUCTS = {
    unlimited: { title: 'Безлимит (тир 5)', note: 'без лимита токенов, 5 запросов одновременно', en: { title: 'Unlimited (tier 5)', note: 'no token limit, 5 requests at once' } },
    slot: { title: '+1 запрос одновременно', note: 'ещё один параллельный запрос к модели (для суб-агентов)', en: { title: '+1 request at once', note: 'one more parallel request to the model (for sub-agents)' } },
};
export const REF_TIER_MAX = 4;
/** "2=1,3=3,4=6" -> { 2: 1, 3: 3, 4: 6 }: tier 2 for the first counted friend, tier 3 for the third, tier 4 for the sixth. */
export function refTiersOf(text) {
    if (text === undefined || text === '') return { 2: 1, 3: 3, 4: 6 };
    if (String(text).trim().toLowerCase() === 'none') return {}; // no early tiers, friends bring tokens only
    const entries = String(text).split(/[\s,]+/).filter(Boolean).map((item) => /^([2-9])=(\d{1,4})$/.exec(item));
    if (entries.includes(null) || entries.some(([, tier, need]) => Number(tier) > REF_TIER_MAX || Number(need) < 1)) throw new Error(`REF_TIERS must look like "2=1,3=3,4=6": tiers 2 to ${REF_TIER_MAX}, friends from 1`);
    return Object.fromEntries(entries.map(([, tier, need]) => [Number(tier), Number(need)]));
}
const product = (key, en) => (en ? PRODUCTS[key].en : PRODUCTS[key]);

// Application forms: tier -> questions asked one by one, then a selfie when `photo` is set.
const FORMS = {
    3: { questions: ['Для чего тебе нужен доступ и что будешь делать с моделью? Одним сообщением.'], photo: false, en: ['What do you need access for and what will you do with the model? One message.'] },
    4: {
        questions: ['Кто ты и чем занимаешься?', 'Зачем тебе такой объём (1 млрд токенов в неделю): какой проект или задача?', 'Ссылка на твой профиль или проект (GitHub, сайт, канал).'],
        photo: true,
        en: ['Who are you and what do you do?', 'Why do you need this volume (1 billion tokens a week): which project or task?', 'A link to your profile or project (GitHub, website, channel).'],
    },
};

const publicName = (modelId) => modelId.replace(/#\d+$/, ''); // "gpt-6.1-sol#2" is shown as "gpt-6.1-sol"
const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const decimal = (x, en) => String(Math.round(x * 100) / 100).replace('.', en ? '.' : ',');
const fmt = (n, en = false) => (n >= 1e9 ? `${decimal(n / 1e9, en)}${en ? 'B' : ' млрд'}` : n >= 1e6 ? `${decimal(n / 1e6, en)}${en ? 'M' : ' млн'}` : new Intl.NumberFormat(en ? 'en-US' : 'ru-RU').format(n));
const EN_TIERS = { 1: 'Trial', 2: 'Member', 3: 'Approved', 4: 'Verified', 5: 'Unlimited', 6: 'Elite' };
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const button = (text, data) => ({ text, callback_data: data });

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
    const price = (name) => {
        if (env[name] === undefined || env[name] === '') return null;
        const value = Number(env[name]);
        if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
        return value;
    };
    return {
        telegramToken: need('TELEGRAM_BOT_TOKEN'),
        reserveToken: env.RESERVE_BOT_TOKEN || null, // a second bot that answers the people who wrote to it and takes over when the main token is rejected
        serverUrl: (env.YABCCF_URL || 'http://127.0.0.1:3001').replace(/\/+$/, ''),
        adminUser: need('YABCCF_ADMIN_USER'),
        adminPassword: need('YABCCF_ADMIN_PASS'),
        publicApiUrl: need('PUBLIC_API_URL').replace(/\/+$/, ''), // what people put in their client, ends with /v1
        provider: env.MODEL_PROVIDER || 'codex',
        modelId: env.MODEL_ID || 'gpt-6.1-sol#2',
        channels: (env.REQUIRED_CHANNELS || '').split(',').map((name) => name.trim()).filter(Boolean), // for tier 2: "@channel,@other"
        ownerId: env.OWNER_ID ? int('OWNER_ID', 0) : null,
        claimCode: env.OWNER_CLAIM_CODE || null, // the first person to send "/owner <code>" becomes the owner (receives applications)
        maxPeople: int('MAX_PEOPLE', 5000),
        stateDb: env.STATE_DB || 'keys-bot.sqlite',
        paidDays: int('PAID_DAYS', 30),
        // Prices; a product with no price is not offered. Stars only: Telegram allows digital goods to be sold for Stars alone.
        prices: { unlimited: { stars: price('PRICE_STARS') }, slot: { stars: price('SLOT_PRICE_STARS') } },
        // The website (site.mjs): the same products for roubles through cisPay, with the key as the login, so people can pay when the bot is gone
        siteUrl: (env.SITE_URL || '').replace(/\/+$/, ''), siteTitle: env.SITE_TITLE || 'API keys', cispay: cispayFromEnv(env),
        pricing: pricingFromEnv(env), // roubles: tokens by volume (5 billion = unlimited) and slots by how many a person owns; the page shows them with or without cisPay
        cooldownMs: 3000, // between two requests of one person that touch the server
        tier2Days: env.TIER2_DAYS === undefined || env.TIER2_DAYS === '' ? 3 : int('TIER2_DAYS', 3),
        // Referrals: both get tokens once the invited person has been in the channels for refHours and made a request
        refOn: env.REF_ON !== '0', // the owner's choice; Telegram's bot terms list "social growth manipulation" among forbidden practices, so this is a risk he took
        refInviter: 100_000_000, refInvited: 50_000_000, refHours: 1, refMax: 50,
        // Counted friends lift the inviter early: tier -> friends needed. Never above tier 4 (REF_TIER_MAX); past that a friend brings tokens only
        refTiers: refTiersOf(env.REF_TIERS),
        // Extra models (other upstreams, ids as on the server) get a daily quota of their own per tier; the panel edits both
        extraModels: (env.EXTRA_MODELS || '').split(',').map((name) => name.trim()).filter(Boolean),
        // Frontier models: on the list above, but only tiers from frontierFrom up get them
        // ids of records on the Anthropic protocol (/v1/messages, Claude Code): they are put in the tiers too, next to the OpenAI ones above
        claudeModels: (env.CLAUDE_MODELS || '').split(',').map((name) => name.trim()).filter(Boolean),
        modelTiers: {}, providerTiers: {}, // panel only: name -> first tier that has the model, endpoint host -> first tier that uses the provider
        frontierModels: (env.FRONTIER_MODELS || '').split(',').map((name) => name.trim()).filter(Boolean), frontierFrom: Number(env.FRONTIER_FROM) >= 1 ? Math.floor(Number(env.FRONTIER_FROM)) : 1, // 1 = every model on every tier; the tier quotas still apply
        // Premium models ("premium/<name>" on the server; the owner pays the upstream): only a person with a paid subscription (bought, or handed over with the 💎 button) gets them, tier 5 given by hand is not enough.
        // premiumDaily = tokens a day per person per premium model (0 = no cap)
        premiumModels: (env.PREMIUM_MODELS || '').split(',').map((name) => name.trim()).filter(Boolean), premiumDaily: env.PREMIUM_DAILY_TOKENS === undefined || env.PREMIUM_DAILY_TOKENS === '' ? 3_000_000 : Number(env.PREMIUM_DAILY_TOKENS),
        statusEveryMs: env.STATUS_EVERY_MS === undefined || env.STATUS_EVERY_MS === '' ? 600_000 : Number(env.STATUS_EVERY_MS), // 0 = no background scan
        byokEveryMs: env.BYOK_CHECK_MINUTES === undefined || env.BYOK_CHECK_MINUTES === '' ? 600_000 : int('BYOK_CHECK_MINUTES', 10) * 60_000, // how often each brought key is tried
        statusRefreshMs: 60_000, probeTimeoutMs: 120_000,
        systemPrompt: null, // set from the admin panel only; it is never kept in the repo
        promptOn: true,
        // Perks: a word that must stand in the person's name (and, for the promo, in the bio); the owner sets them in the environment
        perkNameMark: env.PERK_NAME_MARK || null, perkBioMark: env.PERK_BIO_MARK || null, promoMin: 1_000_000, promoTokens: 30_000_000, // a daily roll from the minimum to the top, in whole millions
        
        donateFirst: int('DONATE_FIRST', 1_000_000), donateDaily: int('DONATE_DAILY', 500_000), donateShare: int('DONATE_SHARE_PERCENT', 75) / 100, // /reg: tokens when a handed-in key first serves a request, per day it works, and the share of what passes through it
        githubTokens: int('GITHUB_BONUS', 5_000_000), githubMonths: int('GITHUB_MONTHS', 12), githubToken: env.GITHUB_TOKEN || null, powBits: int('POW_BITS', 18), githubClientId: env.GITHUB_CLIENT_ID || null, githubClientSecret: env.GITHUB_CLIENT_SECRET || null, // one-time bonus for a GitHub account at least `githubMonths` old; 0 = off; the token only lifts GitHub's rate limit
        boostChats: (env.BOOST_CHATS || '').split(',').map((name) => name.trim()).filter(Boolean), // groups/channels where a boost counts; the bot must be an admin there
        boostTier5From: env.BOOST_TIER5_FROM === undefined || env.BOOST_TIER5_FROM === '' ? 3 : int('BOOST_TIER5_FROM', 3), // boosts: 1..from-1 = tier 4, from and more = tier 5
        richOn: env.RICH_MESSAGES !== '0', // rich messages (Bot API 10); "0" = plain messages only
        signups: env.SIGNUPS !== 'closed', // "closed": nobody new gets a key (the admin panel switches it too)
        broadcastDelayMs: 50, // between two messages of a broadcast (Telegram allows about 30 a second)
    };
}

export function createBot(givenConfig, { tg: tgMain, tgReserve = null, fetchImpl = fetch, now = Date.now, log = console, restart = () => {}, verifier: givenVerifier, cispay: givenCispay } = {}) {
    const config = structuredClone(givenConfig); // the admin panel changes these live; the caller's copy stays as it was
    const TIERS = structuredClone(DEFAULT_TIERS);
    const store = openStore(config.stateDb);
    // Language: Russian unless the person chose English (/lang) or, for a new person, Telegram says their app is not in a Russian-speaking language.
    const isEn = (who) => store.kv.get(`lang:${typeof who === 'object' ? who.tg_id : who}`) === 'en';
    const L = (who) => { const en = isEn(who); return (ru, english) => (en ? english : ru); };
    // Two Telegram bots: "main" and, when given, "reserve". Everyone is answered by the bot they wrote to last (kv via:<id>; a person
    // with no record is an old user of the reserve). A bot whose token Telegram rejects (401) is skipped for 10 minutes and the other one speaks.
    const bots = { main: { call: tgMain, dead: false, deadUntil: 0 }, ...(tgReserve ? { reserve: { call: tgReserve, dead: false, deadUntil: 0 } } : {}) };
    const names = {}; // bot -> @username
    let current = 'main'; // the bot the update being handled came through (callback answers must go back through it)
    const viaOf = (chat) => { const via = store.kv.get(`via:${chat}`); return bots[via] ? via : bots.reserve ? 'reserve' : 'main'; };
    const mainDead = () => Boolean(bots.reserve) && bots.main.dead && bots.main.deadUntil > now();
    function markDead(name) {
        const bot = bots[name];
        const was = bot.dead;
        bot.dead = true;
        bot.deadUntil = now() + 600_000;
        if (!was && bots.reserve) {
            log.error?.(`bot ${name}: token rejected (401)`);
            const owner = Number(store.kv.get('owner')) || null;
            if (owner) void tg('sendMessage', { chat_id: owner, text: `⚠️ Бот «${name === 'main' ? 'основной' : 'резервный'}» не отвечает (401). Работает ${name === 'main' ? 'резервный' : 'основной'}.` }).catch(() => {});
        }
    }
    function markAlive(name) {
        const bot = bots[name];
        if (!bot.dead) return;
        bot.dead = false;
        bot.deadUntil = 0;
        const owner = Number(store.kv.get('owner')) || null;
        if (owner && bots.reserve) void tg('sendMessage', { chat_id: owner, text: `✅ Бот «${name === 'main' ? 'основной' : 'резервный'}» снова отвечает.` }).catch(() => {});
    }
    async function tg(method, params = {}, timeoutMs) {
        const sticky = method === 'answerCallbackQuery' || method === 'answerPreCheckoutQuery'; // a query id belongs to one bot
        const first = sticky ? current : typeof params.chat_id === 'number' && params.chat_id > 0 ? viaOf(params.chat_id) : bots.main.dead && bots.reserve ? 'reserve' : 'main';
        const order = sticky ? [first] : [first, ...Object.keys(bots).filter((name) => name !== first)];
        const live = order.filter((name) => !bots[name].dead || bots[name].deadUntil <= now());
        let failure;
        for (const name of live.length ? live : order) {
            try {
                const result = await bots[name].call(method, params, timeoutMs);
                markAlive(name);
                return result;
            }
            catch (error) {
                failure ??= error;
                if (error.code !== 401) throw error;
                markDead(name);
            }
        }
        throw failure;
    }
    /** Asks Telegram about each bot: a rejected token marks it dead, an answer brings it back. Run it every few minutes. */
    async function health() {
        for (const [name, bot] of Object.entries(bots)) {
            try { const me = await bot.call('getMe'); markAlive(name); if (me?.username) { names[name] = me.username; store.kv.set(`botname:${name}`, me.username); } }
            catch (error) { if (error.code === 401) markDead(name); }
        }
    }
    const cispay = givenCispay ?? (config.cispay ? createCispay(config.cispay, fetchImpl) : null);
    const groupIds = {}; // tier -> group id on the server
    const premiumIds = {}; // tier (5 and 6) -> the same group plus the premium models, for people with a paid subscription
    const lastAsk = new Map();
    let token = null;
    let chain = Promise.resolve();

    // Everything that changes state runs one at a time; the timer tick takes the lock one row at a time, so it never holds up a command for long.
    const exclusive = (job) => {
        const next = chain.then(job);
        chain = next.catch(() => {});
        return next;
    };

    // ---- the YABCCF admin API ------------------------------------------------------------------------------------------
    async function login() {
        const res = await fetchImpl(`${config.serverUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: config.adminUser, password: config.adminPassword }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.token) throw new Error(`admin login failed (HTTP ${res.status})`);
        return data.token;
    }
    async function api(method, route, body, retried = false) {
        if (!token) token = await login();
        const res = await fetchImpl(`${config.serverUrl}/api/admin${route}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(200_000) }); // an "ask" of the authenticity check takes minutes; a server that restarted must not hang the caller forever
        if ((res.status === 401 || res.status === 403) && !retried) {
            token = null;
            return api(method, route, body, true);
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, code: data.code });
        return data;
    }

    /** Checks Production mode is on and makes sure there is a group for each tier. Called once at start. */
    async function prepare() {
        if (!(await api('GET', '/status')).enabled) throw new Error('Production Server mode is off: switch it on at /admin first');
        const groups = (await api('GET', '/groups')).groups;
        for (const [tier, spec] of Object.entries(TIERS)) {
            let group = groups.find((item) => item.name === spec.group);
            if (!group) {
                group = (await api('POST', '/groups', { name: spec.group, items: [{ provider: config.provider, modelId: config.modelId }], limits: { concurrent: spec.concurrent, useBalance: !spec.unlimited } })).group;
                log.info?.(`created group "${spec.group}"`);
            }
            else if (!group.items.some((item) => item.provider === config.provider && (item.modelId === config.modelId || item.modelId === '*'))) {
                log.warn?.(`group "${spec.group}" does not hold ${config.provider}/${config.modelId}: its users cannot use the model`);
            }
            else if (group.limits?.concurrent !== spec.concurrent) await api('PATCH', `/groups/${group.id}`, { limits: { concurrent: spec.concurrent } }); // the panel changed it
            groupIds[tier] = group.id;
        }
        for (const tier of [5, 6]) {
            const spec = TIERS[tier];
            const name = `${spec.group} Premium`;
            let group = groups.find((item) => item.name === name);
            if (!group) group = (await api('POST', '/groups', { name, items: groups.find((item) => item.id === groupIds[tier])?.items ?? [{ provider: config.provider, modelId: config.modelId }], limits: { concurrent: spec.concurrent, useBalance: !spec.unlimited } })).group;
            else if (group.limits?.concurrent !== spec.concurrent) await api('PATCH', `/groups/${group.id}`, { limits: { concurrent: spec.concurrent } });
            premiumIds[tier] = group.id;
        }
        if (config.ownerId) store.kv.set('owner', config.ownerId);
        await pushModels();
        await admin.pushPrompt(); // the panel's system prompt goes on the tier groups (after a restart too)
        for (const name of Object.keys(bots)) names[name] = store.kv.get(`botname:${name}`) || (name === 'main' ? config.botUsername : undefined);
        await health();
        await publishCommands();
    }

    // The list behind the "/" button next to the input field (and the menu button on the left): every command of the bot, in plain words.
    const COMMANDS = [
        ['start', 'Что умеет бот', 'What the bot does'], ['menu', 'Меню со всеми разделами', 'Menu with every section'], ['free', 'Бесплатные токены: все способы', 'Free tokens: every way'], ['key', 'Получить ключ API', 'Get an API key'], ['newkey', 'Выдать новый ключ', 'Issue a new key'], ['me', 'Баланс и лимиты', 'Balance and limits'],
        ['checkin', 'Ежедневный чекин за токены', 'Daily check-in for tokens'], ['tiers', 'Тиры и как их получить', 'Tiers and how to get them'], ['buy', 'Безлимит и доп. запросы за Stars', 'Unlimited and extra requests for Stars'],
        ['apply', 'Заявка на тир 3', 'Apply for tier 3'], ['strict', 'Заявка на тир 4', 'Apply for tier 4'], ['byok', 'Подключить свой ключ', 'Connect your own key'], ['reg', 'Аккаунт за бонус', 'Register an account for a bonus'], ['boost', 'Тир за буст чата', 'A tier for boosting the chat'], ['promo', 'Акция: 1–30 млн токенов в день', 'Promo: 1–30M tokens a day'], ['github', 'Бонус за GitHub-аккаунт', 'Bonus for a GitHub account'], ['ref', 'Пригласить друга', 'Invite a friend'], ['top', 'Рефконкурс: таблица', 'Referral contest: standings'],
        ['status', 'Какие модели сейчас работают', 'Which models work now'], ['privacy', 'Конфиденциальность и данные', 'Privacy and data'], ['terms', 'Условия использования', 'Terms of use'], ['paysupport', 'Вопрос по оплате', 'A payment question'],
        ['forget', 'Удалить мои данные', 'Delete my data'], ['lang', 'Язык / Language', 'Language / Язык'], ['cancel', 'Отменить текущее действие', 'Cancel the current action'],
    ];
    const ADMIN_COMMANDS = [...COMMANDS, ['admin', 'Панель админа', 'Admin panel'], ['verify', 'Проверка оригинальности моделей', 'Check that the models are original'], ['contest', 'Рефконкурс: запуск и итоги', 'Referral contest: start and results'], ['zkey', 'Принять z.ai-ключ: /zkey @ник КЛЮЧ', 'Hand in a z.ai key for a person'], ['zkeys', 'Учёт z.ai-ключей', 'z.ai keys ledger']];
    const shown = (list, en = false) => list.filter(([name]) => (!['ref', 'top'].includes(name) || config.refOn) && (name !== 'github' || config.githubTokens > 0 || oauthOn())).map(([command, ru, english]) => ({ command, description: en ? english : ru }));
    async function publishCommands() {
        for (const [name, bot] of Object.entries(bots)) {
            const set = (params) => bot.call('setMyCommands', params);
            await set({ commands: shown(COMMANDS) }).catch((error) => log.warn?.(`setMyCommands ${name}: ${error.message}`));
            await set({ commands: shown(COMMANDS, true), language_code: 'en' }).catch((error) => log.warn?.(`setMyCommands en ${name}: ${error.message}`)); // Telegram apps set to English
            for (const id of new Set([ownerId(), ...admin.adminIds()].filter(Boolean))) await set({ commands: shown(ADMIN_COMMANDS), scope: { type: 'chat', chat_id: id } }).catch(() => {}); // an admin who never wrote to the bot has no chat yet
        }
    }

    // ---- Telegram helpers ----------------------------------------------------------------------------------------------
    // Rich message (Bot API 10) when switched on; a refusal from Telegram (old bot API, a message it cannot parse) falls back to the plain message.
    let richOffUntil = 0;
    const say = async (chat, text, rows, richHtml) => {
        const markup = rows ? { reply_markup: { inline_keyboard: rows === menu ? menuFor(chat) : rows } } : {};
        if (config.richOn && now() >= richOffUntil) {
            try { return await tg('sendRichMessage', { chat_id: chat, rich_message: { html: richHtml ?? legacyToRich(text) }, ...markup }); }
            catch (error) {
                if (!richRefused(error)) throw error;
                if (error.code !== 400) richOffUntil = now() + 3_600_000; // the method does not exist: stop trying for an hour
                log.warn?.(`rich message refused (${error.message}), plain instead`);
            }
        }
        return tg('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, ...markup });
    };
    // Someone who blocked the bot (or deleted the chat) is never written to again until they write first: a bot that keeps messaging
    // people who left is what Telegram treats as spam.
    const notify = (chat, text, rows) => {
        if (Number(chat) <= 0 || store.kv.get(`blocked:${chat}`)) return Promise.resolve(); // a web account (negative id) has no Telegram chat
        return say(chat, text, rows).catch((error) => {
            if (error.code === 403) store.kv.set(`blocked:${chat}`, now());
            log.warn?.(`cannot message ${chat}: ${error.message}`);
        });
    };
    const ownerId = () => Number(store.kv.get('owner')) || null;
    const tooFast = (id, name = 'ask') => {
        const key = `${id}:${name}`;
        const wait = (lastAsk.get(key) ?? 0) + config.cooldownMs - now();
        if (wait > 0) return true;
        lastAsk.set(key, now());
        return false;
    };

    // ---- people, tiers, tokens -----------------------------------------------------------------------------------------
    const person = (id) => store.one('SELECT * FROM people WHERE tg_id = ?', id);
    const touch = (from) => {
        if (!person(from.id) && !store.kv.get(`lang:${from.id}`) && from.language_code && !/^(ru|uk|be|kk|uz|ky|tg|az|hy|ka)\b/i.test(from.language_code)) store.kv.set(`lang:${from.id}`, 'en');
        store.run('INSERT INTO people (tg_id, username, name, first_seen) VALUES (?, ?, ?, ?) ON CONFLICT (tg_id) DO UPDATE SET username = excluded.username, name = excluded.name', from.id, from.username ?? null, from.first_name ?? null, now());
        return person(from.id);
    };
    const tierOf = (p) => Math.max(p.base_tier >= 6 ? 6 : p.paid_until && p.paid_until > now() ? 5 : Math.max(1, p.base_tier), byokTier(store, p.tg_id), p.boost_tier || 0); // a working key of their own lifts a person (byok.mjs)
    const isPaid = (p) => Boolean(p.paid_until && p.paid_until > now()); // bought or handed over by the owner; a tier given by hand does not count
    const groupOf = (p) => { const tier = tierOf(p); return config.premiumModels.length && isPaid(p) && premiumIds[tier] ? premiumIds[tier] : groupIds[tier]; };
    const slotsOf = (id) => store.one('SELECT COUNT(*) AS n FROM slots WHERE tg_id = ? AND until > ?', id, now()).n;
    // z.ai Coding Plan keys: every Z_PAIR working keys add a request at once for as long as they work; Z_TIER keys lift the tier; a key's first payment grows with the person's key count
    const Z_HOST = 'api.z.ai', Z_PAIR = 2, Z_TIER = [20, 4], Z_PAY = [[20, 50_000_000], [5, 30_000_000]]; // [keys, tokens per key]
    const zAlive = (id) => store.one('SELECT COUNT(*) AS n FROM donations WHERE tg_id = ? AND host = ? AND alive = 1', id, Z_HOST).n;
    const zSlots = (id) => Math.floor(zAlive(id) / Z_PAIR);
    const slotsAll = (id) => slotsOf(id) + zSlots(id);
    const zFirst = (row) => Z_PAY.find(([keys]) => store.one('SELECT COUNT(*) AS n FROM donations WHERE tg_id = ? AND host = ? AND id <= ?', row.tg_id, Z_HOST, row.id).n >= keys)?.[1] ?? config.donateFirst;
    const label = (tier, en = false) => `${tier} · ${en ? EN_TIERS[tier] : TIERS[tier].name}`;

    /** Records tokens to credit. They stay recorded until the server accepted them, so a failed call is retried by the next tick. */
    function queueTokens(id, { add = 0, set = null, floor = null }) {
        // set = exactly this balance (admin); floor = at least this balance, a bigger one stays (tiers: earned or bought tokens must not be cut). Either replaces everything older.
        if (set !== null || floor !== null) store.run('UPDATE people SET pending_set = ?, pending_floor = ?, pending_add = 0 WHERE tg_id = ?', set ?? floor, set === null ? 1 : 0, id);
        if (add) store.run('UPDATE people SET pending_add = pending_add + ? WHERE tg_id = ?', add, id);
    }
    async function flush(id) {
        const p = person(id);
        if (!p?.account_id) return;
        if (p.pending_set !== null) {
            const have = p.pending_floor ? (await api('GET', `/users/${p.account_id}/usage`)).balance : -1;
            if (!(have >= p.pending_set)) await api('POST', `/users/${p.account_id}/balance`, { set: p.pending_set });
            store.run('UPDATE people SET pending_set = NULL WHERE tg_id = ? AND pending_set = ?', id, p.pending_set);
        }
        if (p.pending_add > 0) {
            await api('POST', `/users/${p.account_id}/balance`, { add: p.pending_add });
            store.run('UPDATE people SET pending_add = pending_add - ? WHERE tg_id = ?', p.pending_add, id);
        }
    }
    /** Tells the server which group (tier) and how many extra simultaneous requests the person has now. */
    async function sync(id) {
        const p = person(id);
        if (!p?.account_id) return;
        const group = groupOf(p);
        const slots = slotsAll(id);
        const patch = {};
        if (p.synced_group !== group) patch.groupId = group;
        if (p.synced_slots !== slots) patch.extraConcurrent = slots;
        if (!Object.keys(patch).length) return;
        await api('PATCH', `/users/${p.account_id}`, patch);
        store.run('UPDATE people SET synced_group = ?, synced_slots = ? WHERE tg_id = ?', group, slots, id);
    }
    /** The person's account on the server; null when sign-ups are closed (MAX_PEOPLE). */
    async function ensureAccount(p) {
        if (p.account_id) return p.account_id;
        if (!config.signups || store.one('SELECT COUNT(*) AS n FROM people WHERE account_id IS NOT NULL').n >= config.maxPeople) return null;
        const username = `tg${p.tg_id}`;
        let accountId;
        let created = true;
        try {
            accountId = (await api('POST', '/users', { username, password: randomBytes(24).toString('hex'), role: 'api', groupId: groupIds[1] })).user.id;
        }
        catch (error) {
            if (error.status !== 409) throw error;
            created = false; // the account exists already (the bot's memory was lost): adopt it, the group is fixed by the next sync
            accountId = (await api('GET', '/users')).users.find((user) => user.username === username)?.id;
            if (!accountId) throw error;
        }
        store.run('UPDATE people SET account_id = ?, synced_group = ? WHERE tg_id = ?', accountId, created ? groupIds[1] : null, p.tg_id);
        return accountId;
    }
    /** Moves a person up to `tier` and queues what the tier gives. Never moves down. */
    function promote(id, tier) {
        if (!store.run('UPDATE people SET base_tier = ? WHERE tg_id = ? AND base_tier < ?', tier, id, tier).changes) return false;
        const spec = TIERS[tier];
        if (spec.weekly) {
            queueTokens(id, { floor: spec.weekly });
            store.run('UPDATE people SET weekly_next = ? WHERE tg_id = ?', now() + WEEK, id);
        }
        else if (spec.grant) queueTokens(id, { add: spec.grant });
        return true;
    }
    const settle = async (id) => { await sync(id); await flush(id); };

    // ---- commands ------------------------------------------------------------------------------------------------------
    const menu = []; // a marker: say() puts the real buttons here (menuFor), in the person's language
    const menuFor = (chat) => {
        const t = L(chat);
        return [
            ...(bots.reserve && viaOf(chat) === 'reserve' && names.main ? [[{ text: t('➡️ Перейти в новый бот', '➡️ Go to the new bot'), url: `https://t.me/${names.main}` }]] : []),
            [button(t('🔑 Мой ключ', '🔑 My key'), 'menu:key'), button(t('📊 Баланс', '📊 Balance'), 'menu:me')],
            [button(t('✅ Чекин', '✅ Check-in'), 'menu:checkin'), button(t('⬆️ Тиры', '⬆️ Tiers'), 'menu:tiers')],
            [button(t('💎 Безлимит', '💎 Unlimited'), 'menu:buy'), config.refOn ? button(t('🤝 Пригласить', '🤝 Invite'), 'menu:ref') : button(t('🔒 Приватность', '🔒 Privacy'), 'menu:privacy')], // the invite button exists only while the program is on
            [button(t('🎁 Бесплатные токены', '🎁 Free tokens'), 'menu:free')],
            [button(t('🔌 Свой ключ', '🔌 My own key'), 'menu:byok'), button(t('📡 Статус API', '📡 API status'), 'menu:status')],
            [button('🌐 Язык / Language', 'menu:lang'), button(t('📋 Все разделы', '📋 All sections'), 'nav:home')],
        ];
    };

    // The big menu: /menu (and the "📋 Меню" button under the input field) shows sections; a section replaces the same message, a button inside runs the command.
    const NAV = [
        ['keys', '🔑', 'Ключ и баланс', 'Key and balance', [['key', '🔑'], ['newkey', '🔄'], ['me', '📊'], ['checkin', '✅']]],
        ['tiers', '⬆️', 'Тиры и оплата', 'Tiers and payment', [['tiers', '⬆️'], ['buy', '💎'], ['apply', '📝'], ['strict', '🛡']]],
        ['bonus', '🎁', 'Бонусы и свои ключи', 'Bonuses and own keys', [['free', '🎁'], ['reg', '🎟'], ['byok', '🔌'], ['promo', '🔥'], ['boost', '🚀'], ['github', '🐙'], ['ref', '🤝'], ['top', '🏆']]],
        ['info', 'ℹ️', 'Инфо', 'Info', [['status', '📡'], ['privacy', '🔒'], ['terms', '📄'], ['paysupport', '💬'], ['lang', '🌐'], ['forget', '🗑']]],
    ];
    const navScreen = (p, id) => {
        const t = L(p);
        const live = new Map(shown(COMMANDS, isEn(p)).map((c) => [c.command, c.description])); // the same filter as the "/" list: no invite button while the program is off
        const section = NAV.find((item) => item[0] === id);
        if (section) return { text: `${section[1]} <b>${t(section[2], section[3])}</b>`, rows: [...section[4].filter(([name]) => live.has(name)).map(([name, icon]) => [button(`${icon} ${live.get(name)}`, `go:${name}`)]), [button(t('◀️ Меню', '◀️ Menu'), 'nav:home')]] };
        const cells = NAV.map(([sid, icon, ru, english]) => button(`${icon} ${t(ru, english)}`, `nav:${sid}`));
        const rows = [];
        for (let i = 0; i < cells.length; i += 2) rows.push(cells.slice(i, i + 2));
        if (admin.isAdmin(p.tg_id)) rows.push([button(t('🛠 Панель админа', '🛠 Admin panel'), 'go:admin')]);
        return { text: t('📋 <b>Меню</b>\nВыбери раздел. Команды тоже работают: кнопка «/» рядом с полем ввода.', '📋 <b>Menu</b>\nPick a section. Commands work too: the "/" button next to the input field.'), rows };
    };
    async function openNav(p, id, query) {
        const { text, rows } = navScreen(p, id);
        const params = { chat_id: p.tg_id, text, parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } };
        if (query?.message) {
            try { return await tg('editMessageText', { ...params, message_id: query.message.message_id }); }
            catch (error) { if (/not modified/.test(error.message)) return undefined; } // anything else (an old or deleted message): a fresh one below
        }
        return tg('sendMessage', params);
    }
    // One persistent button under the input field, sent once per person; its text arrives as a plain message (see onMessage).
    async function pinMenuButton(p) {
        if (store.kv.get(`kb:${p.tg_id}`)) return;
        store.kv.set(`kb:${p.tg_id}`, '1');
        const t = L(p);
        await tg('sendMessage', { chat_id: p.tg_id, text: t('👇 Кнопка «Меню» теперь всегда под рукой.', '👇 The "Menu" button is always at hand now.'), reply_markup: { keyboard: [[{ text: t('📋 Меню', '📋 Menu') }]], resize_keyboard: true, is_persistent: true } }).catch((error) => log.warn?.(`menu button ${p.tg_id}: ${error.message}`));
    }
    const tierLines = (en = false) => {
        const t = (ru, english) => (en ? english : ru);
        const f = (n) => fmt(n, en);
        return [
            t(`1 · Проба: ${f(TIERS[1].grant)} токенов сразу и ${f(TIERS[1].checkin)} в день за чекин, без заявки`, `1 · Trial: ${f(TIERS[1].grant)} tokens at once and ${f(TIERS[1].checkin)} a day for a check-in, no application`),
            t(`2 · Участник: ${f(TIERS[2].grant)} сразу и ${f(TIERS[2].checkin)} в день за чекин. Нужно: ${config.tier2Days} дн. в боте${config.channels.length ? ' и подписка на каналы' : ''}`, `2 · Member: ${f(TIERS[2].grant)} at once and ${f(TIERS[2].checkin)} a day for a check-in. Needed: ${config.tier2Days} days in the bot${config.channels.length ? ' and a subscription to the channels' : ''}`),
            t(`3 · Одобренный: ${f(TIERS[3].grant)} сразу и ${f(TIERS[3].checkin)} в день за чекин. Нужно: тир 2 и заявка, решает владелец`, `3 · Approved: ${f(TIERS[3].grant)} at once and ${f(TIERS[3].checkin)} a day for a check-in. Needed: tier 2 and an application, the owner decides`),
            t(`4 · Проверенный: ${f(TIERS[4].weekly)} токенов каждую неделю. Нужно: строгая заявка с селфи`, `4 · Verified: ${f(TIERS[4].weekly)} tokens every week. Needed: a strict application with a selfie`),
            t('5 · Безлимит: без лимита токенов, платный (⭐ Stars)', '5 · Unlimited: no token limit, paid (⭐ Stars)'),
            t('🔌 Свой ключ (/byok): временный тир 4, после проверки владельцем тир 5, пока ключ работает', '🔌 Your own key (/byok): a temporary tier 4, tier 5 after the owner checks it, while the key works'),
            ...(config.boostChats.length ? [t('🚀 Бусты (/boost): буст нашего чата даёт тир 4, а несколько бустов тир 5, пока они действуют', '🚀 Boosts (/boost): boosting our chat gives tier 4, several boosts tier 5, while they last')] : []),
            ...(config.githubTokens ? [t(`🐙 GitHub (/github): +${fmt(config.githubTokens)} токенов один раз за аккаунт старше ${config.githubMonths} мес.`, `🐙 GitHub (/github): +${fmt(config.githubTokens, true)} tokens once for an account older than ${config.githubMonths} months`)] : []),
            ...(config.perkNameMark && config.perkBioMark ? [t(`🎁 Акция (/promo): от ${fmt(config.promoMin)} до ${fmt(config.promoTokens)} токенов в день`, `🎁 Promo (/promo): ${fmt(config.promoMin, true)} to ${fmt(config.promoTokens, true)} tokens a day`)] : []),
            '',
            t(`Запросов одновременно: ${TIERS[1].concurrent} на тирах 1–3, ${TIERS[4].concurrent} на тире 4, ${TIERS[5].concurrent} на тире 5; ещё можно докупить.`, `Requests at once: ${TIERS[1].concurrent} on tiers 1–3, ${TIERS[4].concurrent} on tier 4, ${TIERS[5].concurrent} on tier 5; more can be bought.`),
            t('Чем выше тир, тем больше моделей и провайдеров открыто.', 'The higher the tier, the more models and providers are open.'),
            t('Запрос = один вызов модели; агент с суб-агентами делает несколько сразу.', 'A request = one call of the model; an agent with sub-agents makes several at once.'),
        ].join('\n');
    };

    async function start(p) {
        await pinMenuButton(p);
        const t = L(p), en = isEn(p);
        const reserveNote = bots.reserve && viaOf(p.tg_id) === 'reserve' ? [t(`🔁 <b>Этот бот резервный</b>, на случай сноса предыдущего бота.${mainDead() ? ' Основной сейчас не отвечает, поэтому работаю я.' : ''} Переходите в новый бот по кнопке ниже${names.main ? ` (@${esc(names.main)})` : ''}.`, `🔁 <b>This is the reserve bot</b>, in case the previous bot is taken down.${mainDead() ? ' The main bot does not answer now, so I am working in its place.' : ''} Please move to the new bot with the button below${names.main ? ` (@${esc(names.main)})` : ''}.`), ''] : [];
        await say(p.tg_id, [...reserveNote, t(`Бесплатные и платные API-ключи для модели <b>${esc(publicName(config.modelId))}</b> (OpenAI Responses API).`, `Free and paid API keys for the model <b>${esc(publicName(config.modelId))}</b> (OpenAI Responses API).`), '', tierLines(en), '', t('Начни с /key: ключ и пробные токены выдаются сразу.', 'Start with /key: the key and trial tokens are issued at once.'), '', t('Конфиденциальность и данные: /privacy · условия: /terms · оплата и возвраты: /paysupport · удалить мои данные: /forget · язык: /lang', 'Privacy and data: /privacy · terms: /terms · payments and refunds: /paysupport · delete my data: /forget · language: /lang'), ...(config.siteUrl ? ['', t(`🌐 Сайт: ${config.siteUrl}/ (оплата рублями, ключ = вход)`, `🌐 Website: ${config.siteUrl}/ (pay in roubles, the key is the login)`)] : []), ...(admin.isAdmin(p.tg_id) ? ['', t('/admin: панель админа', '/admin: the admin panel')] : [])].join('\n'), menu);
    }

    async function keyCommand(p, rotate) {
        const t = L(p);
        if (tooFast(p.tg_id)) return say(p.tg_id, t('Не так быстро, подожди пару секунд.', 'Not so fast, wait a couple of seconds.'));
        const accountId = await ensureAccount(p);
        if (!accountId) return say(p.tg_id, t('Набор закрыт: ключи закончились. Попробуй позже.', 'Sign-ups are closed: the keys have run out. Try again later.'));
        if (!(await api('GET', `/users/${accountId}`)).user.active) return say(p.tg_id, t('Твой аккаунт отключён администратором.', 'Your account was disabled by the administrator.'));
        if (person(p.tg_id).base_tier === 0) promote(p.tg_id, 1); // the trial
        await settle(p.tg_id);
        const existing = (await api('GET', `/users/${accountId}/api-keys`)).keys.filter((key) => key.name === KEY_NAME);
        if (existing.length && !rotate) {
            return say(p.tg_id, t(`Ключ уже выдан: <code>${esc(existing[0].preview)}</code>\nПолный ключ показывается один раз. Потерял? /newkey выпустит новый, старый перестанет работать.`, `The key was already issued: <code>${esc(existing[0].preview)}</code>\nThe full key is shown once. Lost it? /newkey issues a new one and the old one stops working.`), menu);
        }
        for (const key of existing) await api('DELETE', `/users/${accountId}/api-keys/${key.id}`);
        const made = (await api('POST', `/users/${accountId}/api-keys`, { name: KEY_NAME })).key.key;
        store.run('UPDATE people SET key_hash = ? WHERE tg_id = ?', createHash('sha256').update(made).digest('hex'), p.tg_id);
        const model = esc(publicName(config.modelId));
        return say(p.tg_id, [
            t('Твой ключ (показан один раз, сохрани):', 'Your key (shown once, save it):'), `<code>${esc(made)}</code>`, '',
            t('Адрес', 'Address') + `: <code>${esc(config.publicApiUrl)}</code>`, t('Модель', 'Model') + `: <code>${model}</code>`, ...(config.extraModels.length ? [t('Ещё модели', 'More models') + `: ${[...new Set(modelsFor(tierOf(p)).map(publicName))].map((id) => `<code>${esc(id)}</code>`).join(', ')}`] : []), ...(isPaid(p) && config.premiumModels.length ? [t('Премиум (платная подписка)', 'Premium (paid subscription)') + `: ${config.premiumModels.map((id) => `<code>${esc(id)}</code>`).join(', ')}`] : []), '',
            t('Пример', 'Example') + `: <code>curl ${esc(config.publicApiUrl)}/responses -H "Authorization: Bearer ${t('КЛЮЧ', 'KEY')}" -H "Content-Type: application/json" -d '{"model":"${model}","input":"${t('Привет', 'Hello')}"}'</code>`, t('API: OpenAI Responses (/responses), как в Codex CLI.', 'API: OpenAI Responses (/responses), as in Codex CLI.'), '',
            t('Баланс и лимиты: /me', 'Balance and limits: /me'),
        ].join('\n'), [[{ text: t('📋 Скопировать ключ', '📋 Copy the key'), copy_text: { text: made } }], ...menuFor(p.tg_id)]);
    }

    async function meCommand(p) {
        const t = L(p), en = isEn(p), f = (n) => fmt(n, en);
        if (!p.account_id) return say(p.tg_id, t('Ключа ещё нет. Набери /key.', 'No key yet. Send /key.'), menu);
        if (tooFast(p.tg_id, 'me')) return say(p.tg_id, t('Не так быстро, подожди пару секунд.', 'Not so fast, wait a couple of seconds.'));
        const usage = await api('GET', `/users/${p.account_id}/usage`);
        const tier = tierOf(p);
        const spec = TIERS[tier];
        const slots = slotsOf(p.tg_id), zs = zSlots(p.tg_id);
        const lines = [t(`Тир ${label(tier)}`, `Tier ${label(tier, en)}`)];
        lines.push(spec.unlimited ? t(`Токены: без лимита${tier === 6 || !(p.paid_until > now()) ? '' : ` (до ${day(p.paid_until)})`}`, `Tokens: no limit${tier === 6 || !(p.paid_until > now()) ? '' : ` (until ${day(p.paid_until)})`}`) : t(`Баланс: <b>${f(usage.balance)}</b> токенов`, `Balance: <b>${f(usage.balance)}</b> tokens`));
        if (spec.unlimited && usage.balance > 0) lines.push(t(`Остаток на обычных тирах: ${f(usage.balance)}`, `Left for the regular tiers: ${f(usage.balance)}`));
        lines.push(t(`Сегодня (UTC): потрачено ${f(usage.tokens)} токенов, запросов ${usage.requests}`, `Today (UTC): ${f(usage.tokens)} tokens spent, ${usage.requests} requests`));
        if (config.extraModels.length) lines.push(spec.extra ? t(`Доп. модели: сегодня ${f(usage.extraTokens ?? 0)} из ${f(spec.extra)} токенов`, `Extra models: ${f(usage.extraTokens ?? 0)} of ${f(spec.extra)} tokens today`) : t('Доп. модели: без лимита', 'Extra models: no limit'));
        lines.push(spec.concurrent === null ? t('Запросов одновременно: без ограничений', 'Requests at once: unlimited') : t(`Запросов одновременно: ${spec.concurrent + slots + zs}${slots || zs ? ` (${[slots && `докуплено ${slots}`, zs && `за ключи ${zs}`].filter(Boolean).join(', ')})` : ''}`, `Requests at once: ${spec.concurrent + slots + zs}${slots || zs ? ` (${[slots && `${slots} bought`, zs && `${zs} for keys`].filter(Boolean).join(', ')})` : ''}`));
        const base = TIERS[p.base_tier];
        if (base?.checkin) lines.push(p.last_checkin === day(now()) ? t('Чекин сегодня уже получен.', 'Today\'s check-in is already taken.') : t(`Чекин доступен: /checkin (+${f(base.checkin)})`, `Check-in available: /checkin (+${f(base.checkin)})`));
        if (base?.weekly) lines.push(t(`Следующее недельное пополнение: ${day(p.weekly_next)}`, `Next weekly refill: ${day(p.weekly_next)}`));
        if (p.paid_until > now() && spec.unlimited) lines.push(t(`Безлимит до ${day(p.paid_until)}`, `Unlimited until ${day(p.paid_until)}`));
        return say(p.tg_id, lines.join('\n'), menu);
    }

    // "Free tokens": every way to earn them in one place, with what each gives, and a button to start it.
    async function freeCommand(p) {
        const t = L(p), f = (n) => fmt(n, isEn(p));
        const checkin = TIERS[p.base_tier]?.checkin;
        const ways = [
            ...(checkin ? [[t(`✅ Ежедневный чекин: +${f(checkin)}`, `✅ Daily check-in: +${f(checkin)}`), 'checkin']] : []),
            ...(config.perkNameMark && config.perkBioMark ? [[t(`🔥 Акция: от ${f(config.promoMin)} до ${f(config.promoTokens)} в день`, `🔥 Promo: ${f(config.promoMin)} to ${f(config.promoTokens)} a day`), 'promo']] : []),
            ...(config.donateFirst || config.donateDaily ? [[t(`🎟 Зарегистрируй аккаунт: +${f(config.donateFirst)} сразу, +${f(config.donateDaily)} в сутки и доля с запросов`, `🎟 Register an account: +${f(config.donateFirst)} at once, +${f(config.donateDaily)} a day and a share of requests`), 'reg']] : []),
            ...(config.refOn ? [[t(`🤝 Пригласи друга: +${f(config.refInviter)} тебе, +${f(config.refInvited)} ему`, `🤝 Invite a friend: +${f(config.refInviter)} for you, +${f(config.refInvited)} for them`), 'ref']] : []),
            ...(config.githubTokens > 0 || oauthOn() ? [[t(`🐙 GitHub-аккаунт старше года: +${f(config.githubTokens)}`, `🐙 A GitHub account over a year old: +${f(config.githubTokens)}`), 'github']] : []),
            [t('🚀 Буст чата: тир выше, пока буст стоит', '🚀 Boost the chat: a higher tier while it stands'), 'boost'],
            [t('🔌 Свой ключ: тир выше за подключённый ключ', '🔌 Your own key: a higher tier for a key you connect'), 'byok'],
            [t('📝 Заявка на тир 3 или 4: больше токенов и запросов', '📝 Apply for tier 3 or 4: more tokens and requests'), 'tiers'],
        ];
        const head = t('🎁 <b>Бесплатные токены</b>\nВыбери способ, под каждым написано, сколько он даёт:', '🎁 <b>Free tokens</b>\nPick a way, each line says what it gives:');
        return say(p.tg_id, head, [...ways.map(([label, name]) => [button(label.slice(0, 64), `menu:${name}`)]), [button(t('◀️ Меню', '◀️ Menu'), 'nav:home')]]);
    }
    async function checkinCommand(p) {
        const t = L(p), f = (n) => fmt(n, isEn(p));
        const spec = TIERS[p.base_tier];
        if (!spec?.checkin) {
            const text = spec?.weekly ? t(`На твоём тире токены пополняются сами раз в неделю (следующий раз ${day(p.weekly_next)}).`, `On your tier the tokens are refilled by themselves once a week (next time ${day(p.weekly_next)}).`) : t('Чекин открывается с тира 2: /upgrade.', 'The check-in opens at tier 2: /upgrade.');
            return say(p.tg_id, text, menu);
        }
        if (tooFast(p.tg_id)) return say(p.tg_id, t('Не так быстро, подожди пару секунд.', 'Not so fast, wait a couple of seconds.'));
        if (!store.run('UPDATE people SET last_checkin = ? WHERE tg_id = ? AND (last_checkin IS NULL OR last_checkin <> ?)', day(now()), p.tg_id, day(now())).changes) {
            return say(p.tg_id, t('Сегодня чекин уже был. Новый откроется в 00:00 UTC.', 'You already checked in today. The next one opens at 00:00 UTC.'), menu);
        }
        queueTokens(p.tg_id, { add: spec.checkin });
        await flush(p.tg_id);
        return say(p.tg_id, t(`Чекин: +${f(spec.checkin)} токенов. Баланс смотри в /me.`, `Check-in: +${f(spec.checkin)} tokens. See the balance in /me.`), menu);
    }

    async function subscriptions(userId) {
        const missing = [];
        if (userId <= 0) return missing; // a web account has no Telegram to look in
        for (const channel of config.channels) {
            try {
                const member = await tg('getChatMember', { chat_id: channel, user_id: userId });
                if (!['creator', 'administrator', 'member'].includes(member.status) && !(member.status === 'restricted' && member.is_member)) missing.push(channel);
            }
            catch (error) {
                log.warn?.(`cannot check ${channel}: ${error.message} (is the bot an admin there?)`);
                missing.push(`${channel} (не удалось проверить)`);
            }
        }
        return missing;
    }

    // The required channels hold always: the bot and the key work only for people who stay subscribed. A check that cannot be made
    // (the bot is not an admin there, Telegram is down) locks nobody out.
    const subCache = new Map(); // tg_id -> { at, missing }
    const chatInfo = new Map(); // channel -> { title, url }
    async function missingChannels(id, fresh = false) {
        const hit = subCache.get(id);
        if (!fresh && hit && now() - hit.at < 300_000) return hit.missing;
        const missing = (await subscriptions(id)).filter((name) => !name.includes('не удалось проверить'));
        subCache.set(id, { at: now(), missing });
        return missing;
    }
    async function channelLine(channel) {
        if (!chatInfo.has(channel)) {
            const chat = await tg('getChat', { chat_id: channel }).catch(() => null);
            chatInfo.set(channel, { title: chat?.title || channel, url: chat?.username ? `https://t.me/${chat.username}` : chat?.invite_link || (channel.startsWith('@') ? `https://t.me/${channel.slice(1)}` : null) });
        }
        return chatInfo.get(channel);
    }
    async function subscribePrompt(id, missing, intro) {
        const t = L(id);
        const infos = await Promise.all(missing.map(channelLine));
        return say(id, `${intro ?? t('Чтобы пользоваться ботом и ключом, подпишись:', 'To use the bot and the key, subscribe:')}\n${infos.map((info) => `• ${esc(info.title)}`).join('\n')}\n\n${t('После подписки нажми кнопку.', 'Press the button after subscribing.')}`, [...infos.filter((info) => info.url).map((info) => [{ text: `📢 ${info.title}`, url: info.url }]), [button(t('✅ Я подписался', '✅ I subscribed'), 'sub:ok')]]);
    }
    async function mustSubscribe(p) {
        if (!config.channels.length || admin.isAdmin(p.tg_id)) return false;
        const missing = await missingChannels(p.tg_id);
        if (!missing.length) return false;
        await subscribePrompt(p.tg_id, missing);
        return true;
    }

    async function tier2(p) {
        const t = L(p), en = isEn(p), f = (n) => fmt(n, en);
        if (p.base_tier >= 2) return say(p.tg_id, t(`У тебя уже тир ${label(p.base_tier)}.`, `You already have tier ${label(p.base_tier, en)}.`), menu);
        if (p.base_tier === 0) return say(p.tg_id, t('Сначала возьми пробный ключ: /key.', 'Take the trial key first: /key.'), menu);
        if (tooFast(p.tg_id)) return say(p.tg_id, t('Не так быстро, подожди пару секунд.', 'Not so fast, wait a couple of seconds.'));
        const waitDays = Math.ceil((p.first_seen + config.tier2Days * DAY - now()) / DAY);
        const missing = await subscriptions(p.tg_id);
        if (waitDays > 0 || missing.length) {
            const lines = [t('Тир 2 пока недоступен:', 'Tier 2 is not available yet:')];
            if (waitDays > 0) lines.push(t(`• в боте нужно побыть ${config.tier2Days} дн., осталось ${waitDays}`, `• you need to be in the bot for ${config.tier2Days} days, ${waitDays} left`));
            if (missing.length) lines.push(t(`• подпишись: ${missing.map(esc).join(', ')}`, `• subscribe: ${missing.map((name) => esc(name.replace('не удалось проверить', 'could not check'))).join(', ')}`));
            return say(p.tg_id, lines.join('\n'), [[button(t('Проверить снова', 'Check again'), 'up:2')]]);
        }
        promote(p.tg_id, 2);
        await settle(p.tg_id);
        return say(p.tg_id, t(`Тир ${label(2)}: +${f(TIERS[2].grant)} токенов. Теперь каждый день /checkin даёт ещё ${f(TIERS[2].checkin)}.`, `Tier ${label(2, en)}: +${f(TIERS[2].grant)} tokens. Now /checkin gives you ${f(TIERS[2].checkin)} more every day.`), menu);
    }

    async function tiersCommand(p) {
        const t = L(p), en = isEn(p);
        const rows = [];
        if (p.base_tier < 2) rows.push([button(t('Тир 2: проверить условия', 'Tier 2: check the conditions'), 'up:2')]);
        if (p.base_tier < 3) rows.push([button(t('Тир 3: подать заявку', 'Tier 3: apply'), 'apply:3')]);
        if (p.base_tier < 4) rows.push([button(t('Тир 4: строгая заявка с селфи', 'Tier 4: a strict application with a selfie'), 'apply:4')]);
        if (p.base_tier < 6) rows.push([button(t('Тир 5: купить безлимит', 'Tier 5: buy unlimited'), 'menu:buy')]);
        return say(p.tg_id, t(`${tierLines()}\n\nТвой тир: <b>${label(tierOf(p))}</b>`, `${tierLines(true)}\n\nYour tier: <b>${label(tierOf(p), en)}</b>`), rows);
    }

    // ---- applications (tier 3 and 4) -------------------------------------------------------------------------------
    const questionsOf = (tier, en) => (en ? FORMS[tier].en : FORMS[tier].questions); // the owner always reads the Russian ones
    async function startForm(p, tier) {
        const t = L(p), en = isEn(p);
        if (p.base_tier >= tier) return say(p.tg_id, t(`У тебя уже тир ${label(p.base_tier)}.`, `You already have tier ${label(p.base_tier, en)}.`), menu);
        if (p.base_tier < 2) return say(p.tg_id, t('Заявки принимаются с тира 2. Сначала получи его: /upgrade.', 'Applications are accepted from tier 2. Get it first: /upgrade.'), menu);
        if (!ownerId()) return say(p.tg_id, t('Приём заявок пока не настроен, попробуй позже.', 'Applications are not set up yet, try again later.'));
        const open = store.one("SELECT id FROM applications WHERE tg_id = ? AND status = 'pending'", p.tg_id);
        if (open) return say(p.tg_id, t(`Твоя заявка №${open.id} ещё на рассмотрении.`, `Your application #${open.id} is still under review.`));
        const refused = store.one("SELECT decided FROM applications WHERE tg_id = ? AND tier = ? AND status = 'rejected' ORDER BY id DESC LIMIT 1", p.tg_id, tier);
        if (refused && now() - refused.decided < DAY) return say(p.tg_id, t('Заявку отклонили недавно. Подай новую через сутки.', 'Your application was rejected recently. Apply again in a day.'));
        store.run('INSERT INTO sessions (tg_id, tier, step, data) VALUES (?, ?, 0, ?) ON CONFLICT (tg_id) DO UPDATE SET tier = excluded.tier, step = 0, data = excluded.data', p.tg_id, tier, '[]');
        return say(p.tg_id, t(`Заявка на тир ${label(tier)}. Отменить: /cancel\n\n${questionsOf(tier, false)[0]}`, `Application for tier ${label(tier, en)}. Cancel: /cancel\n\n${questionsOf(tier, true)[0]}`));
    }

    async function formInput(p, message, session) {
        const t = L(p), form = FORMS[session.tier], questions = questionsOf(session.tier, isEn(p));
        const answers = JSON.parse(session.data);
        if (session.step < form.questions.length) {
            const text = (message.text ?? '').trim();
            if (!text || text.length > 1000) return say(p.tg_id, t('Нужен текст до 1000 символов.', 'Send text up to 1000 characters.'));
            answers.push(text);
            const step = session.step + 1;
            store.run('UPDATE sessions SET step = ?, data = ? WHERE tg_id = ?', step, JSON.stringify(answers), p.tg_id);
            if (step < form.questions.length) return say(p.tg_id, questions[step]);
            if (form.photo) return say(p.tg_id, t(`Теперь селфи: лицо и листок с твоим @username и сегодняшней датой (${day(now())}). Отправляя фото, ты соглашаешься, что его увидит только владелец ради проверки заявки; бот его не хранит. Передумал: /cancel.`, `Now a selfie: your face and a sheet of paper with your @username and today's date (${day(now())}). By sending the photo you agree that only the owner will see it, to check the application; the bot does not store it. Changed your mind: /cancel.`));
            return submit(p, session, answers, null);
        }
        const photo = message.photo?.at(-1)?.file_id;
        if (!photo) return say(p.tg_id, t('Пришли фото (селфи), или /cancel.', 'Send a photo (selfie), or /cancel.'));
        return submit(p, session, answers, photo);
    }

    async function submit(p, session, answers, photo) {
        const id = Number(store.run('INSERT INTO applications (tg_id, tier, answers, created) VALUES (?, ?, ?, ?)', p.tg_id, session.tier, JSON.stringify(answers), now()).lastInsertRowid);
        store.run('DELETE FROM sessions WHERE tg_id = ?', p.tg_id);
        const owner = ownerId();
        const who = `${esc(p.name ?? '')} ${p.username ? `(@${esc(p.username)}, ` : '('}id ${p.tg_id})`;
        const questions = FORMS[session.tier].questions;
        const body = [`Заявка №${id} на тир <b>${label(session.tier)}</b>`, `От: ${who}`, `Сейчас: тир ${label(tierOf(p))}, в боте с ${day(p.first_seen)}`, '', ...answers.map((answer, i) => `<b>${esc(questions[i])}</b>\n${esc(answer)}`)].join('\n');
        if (photo) await tg('sendPhoto', { chat_id: owner, photo, caption: `Селфи к заявке №${id}` });
        await say(owner, body, [[button('✅ Одобрить', `app:ok:${id}`), button('❌ Отклонить', `app:no:${id}`)]]);
        return say(p.tg_id, L(p)(`Заявка №${id} отправлена владельцу. Ответ придёт сюда.`, `Application #${id} was sent to the owner. The answer will come here.`), menu);
    }

    async function decide(query, verdict, id) {
        if (!admin.isAdmin(query.from.id)) return tg('answerCallbackQuery', { callback_query_id: query.id, text: 'Заявки решает владелец.' });
        const app = store.one('SELECT * FROM applications WHERE id = ?', id);
        if (!app || !store.run("UPDATE applications SET status = ?, decided = ? WHERE id = ? AND status = 'pending'", verdict === 'ok' ? 'approved' : 'rejected', now(), id).changes) {
            return tg('answerCallbackQuery', { callback_query_id: query.id, text: 'Эта заявка уже решена.' });
        }
        await tg('answerCallbackQuery', { callback_query_id: query.id, text: verdict === 'ok' ? 'Одобрено' : 'Отклонено' });
        const t = L(app.tg_id), en = isEn(app.tg_id);
        if (verdict === 'no') return notify(app.tg_id, t(`Заявку №${id} на тир ${label(app.tier)} отклонили. Новую можно подать через сутки.`, `Your application #${id} for tier ${label(app.tier, en)} was rejected. You can apply again in a day.`));
        const p = person(app.tg_id);
        await ensureAccount(p);
        promote(app.tg_id, app.tier);
        await settle(app.tg_id).catch((error) => log.error?.(`settle ${app.tg_id}: ${error.message}`)); // the tick retries what failed
        return notify(app.tg_id, t(`Заявка №${id} одобрена: у тебя тир <b>${label(app.tier)}</b>. Подробности в /me.`, `Application #${id} was approved: you now have tier <b>${label(app.tier, en)}</b>. Details in /me.`), menu);
    }

    // ---- extra models and the API status ----------------------------------------------------------------------------
    const minTierOf = (modelId) => config.modelTiers[publicName(modelId)] ?? (config.frontierModels.includes(modelId) ? config.frontierFrom : 1);
    const modelsFor = (tier) => config.extraModels.filter((modelId) => minTierOf(modelId) <= tier);

    const premiumItems = () => config.premiumModels.map((modelId) => ({ provider: /claude/i.test(modelId) ? 'claude' : config.provider, modelId, ...(config.premiumDaily ? { dailyTokens: config.premiumDaily } : {}) }));
    /** Puts the extra models, each with its tier's daily quota, in every tier group (what the group held before stays); the premium groups get the same plus the premium models. */
    async function pushModels() {
        const groups = (await api('GET', '/groups')).groups;
        const shape = (items) => JSON.stringify(items.map((item) => [item.provider, item.modelId, item.dailyTokens ?? null]).sort());
        const put = async (id, want) => {
            const group = groups.find((item) => item.id === id);
            if (group && shape(want) !== shape(group.items)) await api('PATCH', `/groups/${id}`, { items: want }); // shortcut: a model removed from the list stays in tiers without a quota, remove it in the server's group editor (premium ones are dropped here)
        };
        for (const [tier, id] of Object.entries(groupIds)) {
            const group = groups.find((item) => item.id === id);
            if (!group) continue;
            const keep = group.items.filter((item) => !item.dailyTokens && item.provider !== 'except-host' && !String(item.modelId ?? '').startsWith('premium/') && !config.extraModels.includes(item.modelId) && !config.claudeModels.includes(item.modelId));
            const quota = TIERS[tier].extra ? { dailyTokens: TIERS[tier].extra } : {};
            const want = [...keep, ...modelsFor(Number(tier)).map((modelId) => ({ provider: config.provider, modelId, ...quota })), ...config.claudeModels.filter((modelId) => minTierOf(modelId) <= Number(tier)).map((modelId) => ({ provider: 'claude', modelId, ...quota })),
                // providers above this tier: the gateway keeps the group off their records
                ...Object.entries(config.providerTiers).filter(([, from]) => from > Number(tier)).map(([host]) => ({ provider: 'except-host', modelId: host }))];
            await put(id, want);
            if (premiumIds[tier]) await put(premiumIds[tier], [...want, ...premiumItems()]);
        }
    }
    // The status is measured through the real gateway with a key of the bot's own admin account, one tiny request per model.
    async function probeKey() {
        const saved = store.kv.get('probekey');
        if (saved) return saved;
        const me = (await api('GET', '/users')).users.find((user) => user.username === config.adminUser);
        if (!me) throw new Error('the bot\'s admin account is not in the user list');
        const made = (await api('POST', `/users/${me.id}/api-keys`, { name: 'bot-status' })).key.key;
        store.kv.set('probekey', made);
        return made;
    }
    async function probe(modelId, key) {
        const started = Date.now();
        const ask = async (route, body) => {
            const res = await fetchImpl(`${config.serverUrl}/v1/${route}`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(config.probeTimeoutMs) });
            const text = await res.text().catch(() => '');
            // an upstream that serves coding clients only answers a probe with this: it is up, the probe is just not a coding client
            return res.status === 403 && text.includes('client_not_allowed') ? 200 : res.status;
        };
        let code = 0;
        try {
            code = await ask('chat/completions', { model: modelId, messages: [{ role: 'user', content: 'Reply with one word: ok' }], max_tokens: 16 });
            if (code < 200 || code >= 300) code = (await ask('responses', { model: modelId, input: 'Reply with one word: ok', max_output_tokens: 16 })) || code; // some upstreams have chat switched off
        }
        catch { code = 0; }
        return { model: publicName(modelId), ok: code >= 200 && code < 300, code, ms: Date.now() - started };
    }
    /** Per public model: how many of its records answer a one-word request (a provider that serves coding clients only counts as answering, unsure). */
    async function recordCounts() {
        const counts = new Map();
        try {
            const queue = (await api('GET', '/records')).records.filter((record) => record.usable && !/^(byok-|quarantine:)/.test(record.modelId) && !/:ABK(#\d+)?$/i.test(record.modelId));
            for (const record of queue) counts.set(publicName(record.modelId), { total: 0, alive: 0, unsure: 0, ...counts.get(publicName(record.modelId)) });
            const work = [...queue];
            await Promise.all(Array.from({ length: 6 }, async () => {
                for (let record = work.shift(); record; record = work.shift()) {
                    const reply = await api('POST', `/records/${record.provider}/${record.recordId}/ask`, { prompt: 'Reply with one word: ok', maxTokens: 16 }).catch(() => null);
                    const entry = counts.get(publicName(record.modelId));
                    entry.total += 1;
                    if (reply?.ok || reply?.codingOnly) { entry.alive += 1; if (!reply.ok) entry.unsure += 1; }
                }
            }));
        }
        catch (error) { log.error?.(`status records: ${error.message}`); }
        return counts;
    }
    // Uptime: the share of all status scans since they were first kept where the model answered (a coding-clients-only answer counts as up). Scans closer than 5 minutes
    // (people pressing "check") are not counted again, and under 3 samples there is no percentage yet.
    function recordUptime(rows) {
        if (now() - (store.one('SELECT MAX(at) AS at FROM uptime')?.at ?? 0) >= 300_000) for (const row of rows) if (row.model) store.run('INSERT INTO uptime (at, model, ok) VALUES (?, ?, ?)', now(), row.model, row.ok ? 1 : 0);
    }
    function uptimeOf(model) {
        const { n, up } = store.one('SELECT COUNT(*) AS n, COALESCE(SUM(ok), 0) AS up FROM uptime WHERE model = ?', model);
        return n >= 3 ? Math.round((100 * up) / n) : null;
    }
    let scanning = null;
    function scan() {
        scanning ??= (async () => {
            try {
                const key = await probeKey();
                const names = [...new Set([config.modelId, ...config.extraModels].map(publicName))]; // "name#2" records stand behind the public "name"
                const queue = [...names];
                const results = new Map();
                // a few at a time: dozens of probes at once trip the upstreams' own rate limits and show false reds
                await Promise.all(Array.from({ length: 3 }, async () => { for (let modelId = queue.shift(); modelId; modelId = queue.shift()) results.set(modelId, await probe(modelId, key)); }));
                const counts = await recordCounts();
                const speeds = new Map(((await api('GET', '/speeds').catch(() => null))?.speeds ?? []).map((speed) => [speed.model, speed.tps]));
                const rows = names.map((name) => ({ ...results.get(name), ...counts.get(name), tps: speeds.get(name) }));
                if (rows.some((row) => row.code === 401)) store.kv.set('probekey', ''); // the key was removed: make a new one next time
                recordUptime(rows);
                store.kv.set('status', JSON.stringify({ at: now(), rows: rows.map((row) => ({ ...row, uptime: uptimeOf(row.model) })) }));
            }
            catch (error) { log.error?.(`status scan: ${error.message}`); }
            finally { scanning = null; }
        })();
        return scanning;
    }
    const lastStatus = () => { try { return JSON.parse(store.kv.get('status')); } catch { return null; } };
    // Models of one family stand together (families in the order they first appear), the main model first, then smaller to bigger Claude, then by name.
    const family = (model) => model.split(/[-\d]/)[0]; // "claude-opus-5-5" -> "claude", "qwen3.8-max" -> "qwen"
    const sizeOf = (model) => ['haiku', 'sonnet', 'opus', 'fable'].findIndex((size) => model.includes(size));
    const grouped = (rows) => {
        const order = [...new Set(rows.map((row) => family(row.model)))];
        const main = publicName(config.modelId);
        return rows.toSorted((a, b) => order.indexOf(family(a.model)) - order.indexOf(family(b.model)) || (b.model === main) - (a.model === main) || sizeOf(a.model) - sizeOf(b.model) || a.model.localeCompare(b.model, 'en', { numeric: true }));
    };
    // One row per model: a coloured dot, the name, then what matters (answer time, speed, how many of its servers answer) in plain words.
    const mark = (row) => (row.ok ? (row.alive > 0 && row.alive === row.unsure ? '🟡' : '🟢') : '🔴');
    const statusNumbers = (row, en) => {
        const t = (ru, english) => (en ? english : ru);
        if (!row.ok) return { time: t('не отвечает', 'no answer'), speed: '', up: row.uptime == null ? '' : `${row.uptime}%`, nodes: row.total ? `0 ${t('из', 'of')} ${row.total}` : '' };
        return { time: `${row.ms} ${t('мс', 'ms')}`, speed: row.tps ? `${row.tps} tps` : '', up: row.uptime == null ? '' : `${row.uptime}%`, nodes: row.total && row.alive < row.total ? `${row.alive} ${t('из', 'of')} ${row.total} ${t('узлов', 'nodes')}` : '' };
    };
    const statusParts = (saved, en) => {
        const t = (ru, english) => (en ? english : ru);
        const rows = grouped(saved.rows);
        const up = rows.filter((row) => row.ok).length;
        const ago = Math.max(0, Math.round((now() - saved.at) / 60_000));
        const every = Math.round(config.statusEveryMs / 60_000) || 1;
        const head = `${up === rows.length ? '✅' : up ? '⚠️' : '⛔'} ${t(`Работает ${up} из ${rows.length}`, `${up} of ${rows.length} working`)}`;
        const foot = t(`Проверено ${ago ? `${ago} мин назад` : 'только что'}.${config.statusEveryMs > 0 ? ` Дальше автоматически раз в ${every} мин.` : ' Автопроверка выключена, обновить можно кнопкой.'}`, `Checked ${ago ? `${ago} min ago` : 'just now'}.${config.statusEveryMs > 0 ? ` Then automatically every ${every} min.` : ' The automatic check is off, use the button to refresh.'}`);
        const legend = t('🟢 работает · 🟡 отвечает только кодинг-клиентам · 🔴 не отвечает · % — аптайм за всё время', '🟢 working · 🟡 answers coding clients only · 🔴 no answer · % — uptime of all time');
        const families = [];
        for (const row of rows) { if (family(families.at(-1)?.[0]?.model ?? '') !== family(row.model) || !families.length) families.push([]); families.at(-1).push(row); }
        return { head, foot, legend, families, t };
    };
    const statusScreen = (saved, en = false) => {
        const { head, foot, legend, families, t } = statusParts(saved, en);
        const lines = families.map((rows) => rows.map((row) => { const n = statusNumbers(row, en); return `${mark(row)} <code>${esc(row.model)}</code> · ${[n.time, n.speed, n.up, n.nodes].filter(Boolean).join(' · ')}`; }).join('\n'));
        return [t('📡 <b>Статус API</b>', '📡 <b>API status</b>'), head, '', lines.join('\n\n'), '', legend, foot].join('\n');
    };
    /** The same screen as a rich message: a table per model family. */
    const statusRich = (saved, en = false) => {
        const { head, foot, legend, families, t } = statusParts(saved, en);
        const tables = families.map((rows) => `<h4>${esc(family(rows[0].model).toUpperCase())}</h4>${table(['', t('Модель', 'Model'), t('Ответ', 'Reply'), t('Скорость', 'Speed'), t('Аптайм', 'Uptime'), t('Узлы', 'Nodes')], rows.map((row) => { const n = statusNumbers(row, en); return [mark(row), `<code>${esc(row.model)}</code>`, n.time, n.speed || '—', n.up || '—', n.nodes || '✓']; }))}`).join('');
        return `<h2>${t('📡 Статус API', '📡 API status')}</h2><p><b>${head}</b></p>${tables}<blockquote>${legend}<br>${foot}</blockquote>`;
    };
    /** Shows the last scan; the button asks for a new one, but not more often than every statusRefreshMs. */
    async function statusCommand(p, refresh = false) {
        const t = L(p), en = isEn(p);
        const refreshButton = [[button(t('🔄 Обновить', '🔄 Refresh'), 'st:go')]];
        let saved = lastStatus();
        const wait = saved ? saved.at + config.statusRefreshMs - now() : 0;
        if (!saved || (refresh && wait <= 0)) {
            await say(p.tg_id, t('Проверяю, это займёт до полуминуты…', 'Checking, this takes up to half a minute…'));
            scan().then(() => say(p.tg_id, lastStatus() ? statusScreen(lastStatus(), en) : t('Проверить не удалось, попробуй позже.', 'The check failed, try again later.'), refreshButton, lastStatus() ? statusRich(lastStatus(), en) : undefined)).catch(() => {}); // not awaited: the bot keeps answering others
            return;
        }
        const slow = refresh ? t(`Обновлять можно раз в минуту, статус один на всех. Следующий раз через ${Math.ceil(wait / 1000)} сек.`, `You can refresh once a minute, the status is the same for everyone. Next time in ${Math.ceil(wait / 1000)} s.`) : '';
        return say(p.tg_id, `${statusScreen(saved, en)}${slow ? `\n\n${slow}` : ''}`, refreshButton, `${statusRich(saved, en)}${slow ? `<p>${slow}</p>` : ''}`);
    }

    // ---- referrals -------------------------------------------------------------------------------------------------
    const botName = async () => names.main || config.botUsername || (await health(), names.main); // links bring new people to the main bot
    /** A new person who came through a link "?start=ref<id>" is tied to the inviter; the reward comes later (checkReferral). */
    function setReferrer(id, refId) {
        if (!config.refOn || !refId || refId === id || !person(refId)) return false;
        return store.run("UPDATE people SET referrer = ?, ref_at = ?, ref_status = 'pending' WHERE tg_id = ? AND referrer IS NULL", refId, now(), id).changes > 0;
    }
    const registerReferral = (p, payload) => setReferrer(p.tg_id, Number(/^ref(\d+)$/.exec(payload ?? '')?.[1]));
    /** Which early tier counted friends open; the text of "/ref" and of the page. */
    const refTierText = (en) => {
        const list = Object.entries(config.refTiers).sort((a, b) => a[1] - b[1]);
        return list.length ? (en ? ` Friends also lift you early: ${list.map(([tier, need]) => `${need} → tier ${tier}`).join(', ')}; past tier ${REF_TIER_MAX} only tokens.` : ` Друзья ещё и поднимают тир досрочно: ${list.map(([tier, need]) => `${need} → тир ${tier}`).join(', ')}; выше тира ${REF_TIER_MAX} только токены.`) : '';
    };
    const refTerms = (en = false) => (en
        ? `Terms: a friend comes through your link, takes a key (/key), stays ${config.refHours} h in the ${config.channels.length ? 'group and channel' : 'bot'} and makes at least one request to the model. Then you get +${fmt(config.refInviter, true)} tokens and they get +${fmt(config.refInvited, true)}.${refTierText(true)}`
        : `Условия: друг приходит по твоей ссылке, берёт ключ (/key), остаётся ${config.refHours} ч в ${config.channels.length ? 'группе и канале' : 'боте'} и делает хотя бы один запрос к модели. Тогда тебе +${fmt(config.refInviter)} токенов, ему +${fmt(config.refInvited)}.${refTierText(false)}`);
    async function refCommand(p) {
        const t = L(p), en = isEn(p);
        if (!config.refOn) return say(p.tg_id, t('Реферальная программа сейчас выключена.', 'The referral program is off at the moment.'), menu);
        const name = await botName();
        const mine = store.all('SELECT ref_status FROM people WHERE referrer = ?', p.tg_id);
        const contest = contestOf();
        const count = (status) => mine.filter((row) => row.ref_status === status).length;
        return say(p.tg_id, [
            t('🤝 <b>Пригласи друга</b>', '🤝 <b>Invite a friend</b>'), name ? t('Твоя ссылка', 'Your link') + `: <code>https://t.me/${esc(name)}?start=ref${p.tg_id}</code>` : t('Ссылка пока недоступна, попробуй позже.', 'The link is not available yet, try again later.'), '', refTerms(en),
            t(`Больше ${config.refMax} засчитанных друзей награда тебе не начисляется (другу она всё равно придёт).`, `After ${config.refMax} counted friends you get no more rewards (the friend still gets theirs).`), '',
            t(`Приглашено: ${mine.length} · засчитано: ${count('paid') + count('capped')} · ждут условий: ${count('pending')}`, `Invited: ${mine.length} · counted: ${count('paid') + count('capped')} · waiting for the terms: ${count('pending')}`),
            ...(contest && !contest.done ? ['', t(`🏆 Идёт рефконкурс до ${day(contest.to)}: таблица и призы в /top`, `🏆 A referral contest runs until ${day(contest.to)}: standings and prizes in /top`)] : []),
        ].join('\n'), menu);
    }
    /** Counted friends lift the inviter to the tier they have earned (never above REF_TIER_MAX, never down). */
    async function refTier(inviter) {
        const friends = store.one("SELECT COUNT(*) AS n FROM people WHERE referrer = ? AND ref_status IN ('paid', 'capped')", inviter.tg_id).n;
        const tier = Math.max(0, ...Object.entries(config.refTiers).filter(([, need]) => friends >= need).map(([level]) => Number(level)));
        if (!tier || !promote(inviter.tg_id, Math.min(tier, REF_TIER_MAX))) return;
        await ensureAccount(inviter).catch(() => {});
        await settle(inviter.tg_id).catch((error) => log.error?.(`referral tier ${inviter.tg_id}: ${error.message}`)); // the tick retries what failed
        await notify(inviter.tg_id, L(inviter)(`🤝 Друзей засчитано: ${friends}. Твой тир поднялся до <b>${label(tier)}</b>.`, `🤝 Friends counted: ${friends}. Your tier went up to <b>${label(tier, isEn(inviter))}</b>.`));
    }
    async function checkReferral(p) {
        const hours = config.refHours * 3600_000;
        store.run('UPDATE people SET ref_checked = ? WHERE tg_id = ?', now(), p.tg_id);
        const inviter = person(p.referrer);
        const settleStatus = (status) => store.run("UPDATE people SET ref_status = ? WHERE tg_id = ? AND ref_status = 'pending'", status, p.tg_id).changes > 0;
        if (p.banned || !inviter || inviter.banned) return void settleStatus('void');
        if (now() - p.ref_at > 14 * DAY) return void settleStatus('expired');
        if (!p.account_id) return;
        if ((((u) => u.totalRequests ?? u.requests ?? 0)(await api('GET', `/users/${p.account_id}/usage`))) < 1) return;
        if ((await subscriptions(p.tg_id)).length) return;
        if (!settleStatus('paid')) return;
        store.run('UPDATE people SET ref_paid_at = ? WHERE tg_id = ?', now(), p.tg_id); // the contest counts friends by this moment
        const capped = store.one("SELECT COUNT(*) AS n FROM people WHERE referrer = ? AND ref_status = 'paid' AND tg_id <> ?", inviter.tg_id, p.tg_id).n >= config.refMax;
        if (capped) store.run("UPDATE people SET ref_status = 'capped' WHERE tg_id = ?", p.tg_id);
        queueTokens(p.tg_id, { add: config.refInvited });
        if (!capped) queueTokens(inviter.tg_id, { add: config.refInviter });
        await ensureAccount(inviter).catch(() => {});
        for (const id of capped ? [p.tg_id] : [p.tg_id, inviter.tg_id]) await flush(id).catch((error) => log.error?.(`referral flush ${id}: ${error.message}`)); // the tick retries what failed
        await notify(p.tg_id, L(p)(`🤝 Бонус за приглашение: +${fmt(config.refInvited)} токенов. Баланс: /me`, `🤝 Invitation bonus: +${fmt(config.refInvited, true)} tokens. Balance: /me`));
        if (!capped) await notify(inviter.tg_id, L(inviter)(`🤝 Твой друг ${esc(p.name || p.username || p.tg_id)} выполнил условия: +${fmt(config.refInviter)} токенов. Баланс: /me`, `🤝 Your friend ${esc(p.name || p.username || p.tg_id)} met the terms: +${fmt(config.refInviter, true)} tokens. Balance: /me`));
        await refTier(inviter); // after the tokens: the tier notice is the last word
    }

    // ---- referral contest: the owner starts it, whoever has the most counted friends in the period wins -------------------
    const contestOf = () => { try { return JSON.parse(store.kv.get('contest') ?? 'null'); } catch { return null; } };
    const saveContest = (contest) => store.kv.set('contest', JSON.stringify(contest));
    /** Friends count when checkReferral settled them inside the period; a tie goes to whoever reached the number first. */
    const standings = (contest, limit = 10) => store.all("SELECT i.tg_id, i.name, i.username, COUNT(*) AS n, MAX(r.ref_paid_at) AS last FROM people r JOIN people i ON i.tg_id = r.referrer WHERE r.ref_status IN ('paid', 'capped') AND r.ref_paid_at >= ? AND r.ref_paid_at < ? AND COALESCE(r.banned, 0) = 0 AND COALESCE(i.banned, 0) = 0 GROUP BY i.tg_id ORDER BY n DESC, last ASC LIMIT ?", contest.from, contest.to, limit);
    const rawName = (row) => String(row.name || (row.username ? `@${row.username}` : `id${row.tg_id}`)).slice(0, 24);
    const shortName = (row) => esc(rawName(row));
    const prizeText = (prize, en = false) => (prize.days ? (en ? `${prize.days} days of unlimited` : `${prize.days} дн. безлимита`) : (en ? `${fmt(prize.tokens, true)} tokens` : `${fmt(prize.tokens)} токенов`));
    const MEDALS = ['🥇', '🥈', '🥉'];
    const placeOf = (index) => MEDALS[index] ?? `${index + 1}.`;
    async function topCommand(p) {
        const t = L(p), en = isEn(p), contest = contestOf();
        if (!config.refOn || !contest) return say(p.tg_id, t('Сейчас рефконкурса нет. Пригласить друга всё равно можно: /ref', 'There is no referral contest right now. You can still invite a friend: /ref'), menu);
        const prizes = contest.prizes.map((prize, i) => `${placeOf(i)} ${prizeText(prize, en)}`).join(' · ');
        if (contest.done) {
            const winners = (contest.winners ?? []).map((w, i) => `${placeOf(i)} ${esc(w.name)} — ${w.n}`).join('\n') || t('Победителей нет: никто никого не привёл.', 'No winners: nobody brought a friend.');
            return say(p.tg_id, [t('🏆 <b>Рефконкурс завершён</b>', '🏆 <b>Referral contest is over</b>'), t(`Призы: ${prizes}`, `Prizes: ${prizes}`), '', winners, '', t('Следующий конкурс объявят в боте. Пока друзей можно приглашать: /ref', 'The next contest will be announced in the bot. You can keep inviting friends: /ref')].join('\n'), menu);
        }
        const rows = standings(contest);
        const mine = standings(contest, 1_000_000).findIndex((row) => row.tg_id === p.tg_id);
        const left = Math.max(0, Math.ceil((contest.to - now()) / DAY));
        return say(p.tg_id, [
            t('🏆 <b>Рефконкурс</b>', '🏆 <b>Referral contest</b>'), t(`До ${day(contest.to)} (${left <= 1 ? 'последний день' : `ещё ${left} дн.`}). Побеждает тот, чьи друзья выполнили условия /ref раньше и в большем числе.`, `Until ${day(contest.to)} (${left <= 1 ? 'the last day' : `${left} days left`}). Whoever has the most friends who met the /ref terms wins; a tie goes to the one who got there first.`),
            t(`Призы: ${prizes}`, `Prizes: ${prizes}`), '',
            rows.length ? rows.map((row, i) => `${placeOf(i)} ${shortName(row)} — ${row.n}`).join('\n') : t('Пока никого. Ты можешь стать первым: /ref', 'Nobody yet. You can be the first: /ref'), '',
            mine >= 0 ? t(`Ты на ${mine + 1} месте, друзей: ${standings(contest, 1_000_000)[mine].n}.`, `You are number ${mine + 1}, friends: ${standings(contest, 1_000_000)[mine].n}.`) : t('У тебя пока нет засчитанных друзей. Ссылка: /ref', 'You have no counted friends yet. Your link: /ref'),
        ].join('\n'), menu);
    }
    /** Pays the prizes once: the contest is marked done before anything is paid, so a crash never pays twice. */
    async function finishContest(contest) {
        const top = standings(contest, contest.prizes.length);
        saveContest({ ...contest, done: true, winners: top.map((row) => ({ id: row.tg_id, name: String(row.name || (row.username ? `@${row.username}` : `id${row.tg_id}`)).slice(0, 24), n: row.n })) });
        for (const [i, row] of top.entries()) {
            const prize = contest.prizes[i], p = person(row.tg_id);
            try {
                await ensureAccount(p);
                if (prize.days) store.run('UPDATE people SET paid_until = ? WHERE tg_id = ?', Math.max(p.paid_until ?? 0, now()) + prize.days * DAY, p.tg_id);
                else queueTokens(p.tg_id, { add: prize.tokens });
                await (prize.days ? settle(p.tg_id) : flush(p.tg_id)).catch((error) => log.error?.(`contest prize ${p.tg_id}: ${error.message}`)); // the tick retries queued tokens
            } catch (error) { log.error?.(`contest prize ${p.tg_id}: ${error.message}`); }
            await notify(p.tg_id, L(p)(`🏆 Ты занял ${i + 1} место в рефконкурсе (друзей: ${row.n}). Приз: ${prizeText(prize)}. Баланс: /me`, `🏆 You took place ${i + 1} in the referral contest (friends: ${row.n}). Prize: ${prizeText(prize, true)}. Balance: /me`));
        }
        if (ownerId()) await notify(ownerId(), `🏆 Рефконкурс завершён.\n${top.map((row, i) => `${i + 1}. ${shortName(row)} (${row.tg_id}) — ${row.n}, приз: ${prizeText(contest.prizes[i])}`).join('\n') || 'Победителей нет.'}`);
    }
    const PRIZE = /^(\d+)\s*(d|д|m|м)$/i;
    const CONTEST_HELP = 'Рефконкурс: /contest start <дней> <приз 1 места> [приз 2 места] …\nПриз: 30d (30 дней безлимита) или 500m (500 млн токенов). Пример: /contest start 7 30d 7d 500m\n/contest end: завершить сейчас и выдать призы\n/contest stop: отменить без призов';
    async function contestCommand(p, text) {
        if (!admin.isAdmin(p.tg_id)) return undefined;
        const [, action, days, ...rest] = text.trim().split(/\s+/);
        const contest = contestOf(), live = contest && !contest.done;
        if (!action) return say(p.tg_id, `${live ? `Идёт: до ${day(contest.to)}, призов ${contest.prizes.length}, участников ${standings(contest, 1_000_000).length}. Таблица: /top\n\n` : ''}${CONTEST_HELP}`);
        if (action === 'stop' || action === 'end') {
            if (!live) return say(p.tg_id, 'Сейчас нет идущего конкурса.');
            if (action === 'end') { await finishContest(contest); return say(p.tg_id, 'Готово, призы выданы.'); }
            store.kv.set('contest', 'null');
            return say(p.tg_id, 'Конкурс отменён, призы не выданы.');
        }
        const prizes = rest.map((word) => PRIZE.exec(word)).map((m) => (m ? (/^[dд]$/i.test(m[2]) ? { days: Number(m[1]) } : { tokens: Number(m[1]) * 1_000_000 }) : null));
        const length = Number(days);
        if (action !== 'start' || !(length > 0 && length <= 90) || !prizes.length || prizes.some((prize) => !prize || !(prize.days ?? prize.tokens))) return say(p.tg_id, `Не понял.\n\n${CONTEST_HELP}`);
        if (live) return say(p.tg_id, 'Конкурс уже идёт: сначала /contest end или /contest stop.');
        saveContest({ from: now(), to: now() + length * DAY, prizes, done: false });
        return say(p.tg_id, `Конкурс запущен до ${day(now() + length * DAY)}. Считаются друзья, которые выполнят условия /ref с этого момента.${config.refOn ? '' : '\n⚠️ Реферальная программа выключена (REF_ON), друзья не будут засчитываться.'}\nТаблица для всех: /top`);
    }

    // ---- perks: a tier for boosting a chat, and the daily promo -----------------------------------------------------
    const hasMark = (text, mark) => !mark || String(text ?? '').toLowerCase().includes(mark.toLowerCase());
    const profileOf = async (id) => { const chat = await tg('getChat', { chat_id: id }); return { nick: [chat.first_name, chat.last_name, chat.username].filter(Boolean).join(' '), bio: chat.bio ?? '' }; };
    /** Boosts the person has on the configured chats now; null when Telegram could not say (then nothing is taken away). */
    async function boostsOf(id) {
        let count = 0;
        for (const chat of config.boostChats) {
            try { count += ((await tg('getUserChatBoosts', { chat_id: chat, user_id: id })).boosts ?? []).filter((boost) => !boost.expiration_date || boost.expiration_date * 1000 > now()).length; }
            catch (error) { log.warn?.(`cannot read boosts in ${chat}: ${error.message} (is the bot an admin there?)`); return null; }
        }
        return count;
    }
    /** Looks at the person's boosts and name and sets the tier they give; 1..from-1 boosts = tier 4, more = tier 5, only while the name mark stands. */
    async function refreshBoost(p) {
        store.run('UPDATE people SET boost_checked = ? WHERE tg_id = ?', now(), p.tg_id);
        const [{ nick }, count] = await Promise.all([profileOf(p.tg_id), boostsOf(p.tg_id)]);
        if (count === null) return { tier: p.boost_tier, count: p.boost_count, mark: true, unknown: true };
        const mark = hasMark(nick, config.perkNameMark);
        const tier = !mark ? 0 : count >= config.boostTier5From ? 5 : count >= 1 ? 4 : 0;
        store.run('UPDATE people SET boost_tier = ?, boost_count = ? WHERE tg_id = ?', tier, count, p.tg_id);
        if (tier) {
            await ensureAccount(p);
            if (tier === 4 && p.boost_tier !== 4 && p.base_tier < 4) { queueTokens(p.tg_id, { floor: TIERS[4].weekly }); store.run('UPDATE people SET weekly_next = ? WHERE tg_id = ?', now() + WEEK, p.tg_id); }
        }
        if (tier !== p.boost_tier) await settle(p.tg_id).catch((error) => log.error?.(`settle ${p.tg_id}: ${error.message}`));
        return { tier, count, mark };
    }
    async function boostCommand(p) {
        const t = L(p), en = isEn(p);
        if (!config.boostChats.length) return say(p.tg_id, t('Тир за бусты пока не настроен.', 'The tier for boosts is not set up yet.'), menu);
        if (tooFast(p.tg_id, 'boost')) return say(p.tg_id, t('Не так быстро, подожди пару секунд.', 'Not so fast, wait a couple of seconds.'));
        const result = await refreshBoost(p);
        const chats = (await Promise.all(config.boostChats.map(channelLine))).map((info) => (info.url ? `<a href="${esc(info.url)}">${esc(info.title)}</a>` : esc(info.title))).join(', ');
        const rule = t(`Забусти ${chats}: от 1 буста тир 4, от ${config.boostTier5From} бустов тир 5, пока бусты действуют.${config.perkNameMark ? ` В имени или нике должно быть «${esc(config.perkNameMark)}».` : ''}`, `Boost ${chats}: 1 boost or more is tier 4, ${config.boostTier5From} or more is tier 5, while the boosts last.${config.perkNameMark ? ` Your name or nickname must contain “${esc(config.perkNameMark)}”.` : ''}`);
        const state = result.tier ? t(`✅ Сейчас: бустов ${result.count}, тир <b>${label(result.tier)}</b>. Бусты и имя перепроверяются сами.`, `✅ Now: ${result.count} boosts, tier <b>${label(result.tier, en)}</b>. The boosts and the name are rechecked automatically.`)
            : !result.mark ? t(`❌ Бусты есть (${result.count}), но в имени нет «${esc(config.perkNameMark)}».`, `❌ You have boosts (${result.count}) but your name has no “${esc(config.perkNameMark)}”.`)
                : t('❌ Бустов пока нет.', '❌ No boosts yet.');
        return say(p.tg_id, `${rule}\n\n${state}${result.unknown ? t('\n(Telegram не ответил, показано прежнее.)', '\n(Telegram did not answer, the previous state is shown.)') : ''}`, menu);
    }
    async function promoCommand(p) {
        const t = L(p), f = (n) => fmt(n, isEn(p));
        if (!config.perkNameMark || !config.perkBioMark) return say(p.tg_id, t('Акции сейчас нет.', 'There is no promo now.'), menu);
        const rule = t(`🎁 <b>Акция</b>: от ${f(config.promoMin)} до ${f(config.promoTokens)} токенов каждый день (выпадает случайно). Нужно, чтобы в имени или нике было «${esc(config.perkNameMark)}», а в описании профиля «${esc(config.perkBioMark)}». Забирать раз в сутки: /promo.`, `🎁 <b>Promo</b>: ${f(config.promoMin)} to ${f(config.promoTokens)} tokens every day (a random roll). Your name or nickname must contain “${esc(config.perkNameMark)}” and your profile bio “${esc(config.perkBioMark)}”. Take it once a day: /promo.`);
        if (!p.account_id) return say(p.tg_id, `${rule}\n\n${t('Сначала возьми ключ: /key.', 'Take a key first: /key.')}`, menu);
        if (tooFast(p.tg_id, 'promo')) return say(p.tg_id, t('Не так быстро, подожди пару секунд.', 'Not so fast, wait a couple of seconds.'));
        const { nick, bio } = await profileOf(p.tg_id);
        if (!hasMark(nick, config.perkNameMark)) return say(p.tg_id, `${rule}\n\n${t(`❌ В имени нет «${esc(config.perkNameMark)}».`, `❌ Your name has no “${esc(config.perkNameMark)}”.`)}`, menu);
        if (!hasMark(bio, config.perkBioMark)) return say(p.tg_id, `${rule}\n\n${t(`❌ В описании профиля нет «${esc(config.perkBioMark)}».`, `❌ Your bio has no “${esc(config.perkBioMark)}”.`)}`, menu);
        if (!store.run('UPDATE people SET promo_day = ? WHERE tg_id = ? AND (promo_day IS NULL OR promo_day <> ?)', day(now()), p.tg_id, day(now())).changes) return say(p.tg_id, t('Сегодня акция уже получена. Новая откроется в 00:00 UTC.', 'Today\'s promo is already taken. The next one opens at 00:00 UTC.'), menu);
        const won = randomInt(config.promoMin / 1e6, config.promoTokens / 1e6 + 1) * 1e6;
        queueTokens(p.tg_id, { add: won });
        await flush(p.tg_id);
        return say(p.tg_id, t(`🎁 +${f(won)} токенов. Баланс: /me`, `🎁 +${f(won)} tokens. Balance: /me`), menu);
    }

    // ---- GitHub: an account old enough (proved by a code in its bio) gives a one-time bonus ----------------------------------------
    const githubSecret = () => { let secret = store.kv.get('github:secret'); if (!secret) { secret = randomBytes(16).toString('hex'); store.kv.set('github:secret', secret); } return secret; };
    const githubCode = (id) => `yabccf-${createHash('sha256').update(`${githubSecret()}:${id}`).digest('hex').slice(0, 8)}`; // bound to the Telegram id: a copied code opens nothing
    const githubUsedKey = (githubId) => `github:${createHash('sha256').update(String(githubId)).digest('hex').slice(0, 32)}`; // kept after /forget: one GitHub account, one bonus
    let githubHits = [];
    /** The public profile of a GitHub login -> { id, login, type, created, bio } or { error: 'none' | 'busy' }. */
    async function githubUser(login, share = 1) {
        githubHits = githubHits.filter((at) => at > now() - 3600_000);
        if (githubHits.length >= (config.githubToken ? 4000 : 50) * share) return { error: 'busy' }; // GitHub allows 60 calls an hour without a token; the website gets only a share, so /github keeps working
        githubHits.push(now());
        const res = await fetchImpl(`https://api.github.com/users/${login}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'yabccf-bot', ...(config.githubToken ? { authorization: `Bearer ${config.githubToken}` } : {}) }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
        if (res?.status === 404) return { error: 'none' };
        const user = res?.ok ? await res.json().catch(() => null) : null;
        return user?.id && user.created_at ? { id: user.id, login: user.login, type: user.type, created: Date.parse(user.created_at), bio: user.bio ?? '' } : { error: 'busy' };
    }
    /** When a GitHub account becomes old enough (githubMonths); 0 if it is already. */
    function githubOpens(user) {
        const border = new Date(now()); border.setUTCMonth(border.getUTCMonth() - config.githubMonths);
        if (user.created <= border.getTime()) return 0;
        const opens = new Date(user.created); opens.setUTCMonth(opens.getUTCMonth() + config.githubMonths);
        return opens.getTime();
    }
    const oauthOn = () => Boolean(config.githubClientId && config.githubClientSecret && config.siteUrl);
    const oauthCallback = () => `${config.siteUrl.replace(/\/+$/, '')}/auth/github/callback`;
    const webFail = (message, status = 400) => Object.assign(new Error(message), { status });
    /** Throws unless the hour's cap and the switch allow a new web account. */
    const webOpen = () => { if (!config.signups || store.one('SELECT COUNT(*) AS n FROM people WHERE tg_id < 0 AND first_seen > ?', now() - 3600_000).n >= 20) throw webFail('Новые аккаунты сейчас не выдаются, попробуй попозже', 429); };
    /** The id of whoever already got a key or the bonus for this GitHub account (0 = nobody); throws when the account does not qualify. */
    function webOwner(user) {
        if (user.type !== 'User') throw webFail('Нужен личный аккаунт GitHub, не организация');
        const opens = githubOpens(user);
        if (opens) throw webFail(`Аккаунту ${user.login} меньше ${config.githubMonths} месяцев (создан ${day(user.created)}); подойдёт с ${day(opens)}`);
        return Number(store.kv.get(githubUsedKey(user.id)) ?? 0);
    }
    /** A new web account for a GitHub user that webOwner() let through (`ref` = who invited them); returns { id, key }. */
    async function webAccount(user, ref = 0) {
        webOpen();
        const id = -(Number(store.kv.get('webid') ?? 0) + 1);
        store.kv.set('webid', -id);
        store.run('INSERT INTO people (tg_id, name, first_seen) VALUES (?, ?, ?)', id, user.login, now());
        if (!(await ensureAccount(person(id)))) { store.run('DELETE FROM people WHERE tg_id = ?', id); throw webFail('Набор закрыт: ключи закончились', 429); }
        promote(id, 1);
        store.kv.set(githubUsedKey(user.id), id);
        store.run('UPDATE people SET github_id = ?, github_login = ? WHERE tg_id = ?', user.id, user.login, id);
        setReferrer(id, ref);
        await settle(id);
        return { id, key: await issueKey(person(id)) };
    }
    const githubWebCode = (login, session) => `yabccf-${createHash('sha256').update(`${githubSecret()}:web:${login.toLowerCase()}:${session}`).digest('hex').slice(0, 8)}`; // bound to the browser's secret: a code seen in somebody's bio opens nothing
    async function githubCommand(p, text) {
        const t = L(p), f = (n) => fmt(n, isEn(p)), months = config.githubMonths;
        if (oauthOn()) { // the site proves the GitHub account (OAuth) and links it to this person: one account for the site and the bot
            if (p.github_login) return say(p.tg_id, t(`GitHub ${esc(p.github_login)} уже привязан: сайт и бот — один аккаунт.`, `GitHub ${esc(p.github_login)} is already linked: the site and the bot are one account.`), menu);
            if (!p.account_id) return say(p.tg_id, t('Сначала возьми ключ: /key.', 'Take a key first: /key.'), menu);
            if (tooFast(p.tg_id, 'github')) return say(p.tg_id, t('Не так быстро, подожди пару секунд.', 'Not so fast, wait a couple of seconds.'));
            const link = `${config.siteUrl.replace(/\/+$/, '')}/auth/github?link=${tokenPut('ghlink', p.tg_id, 16)}`;
            return say(p.tg_id, t(`🐙 <b>Привяжи GitHub</b> (аккаунту ${months}+ месяцев, один GitHub на один аккаунт). Тогда сайт и бот — один аккаунт: общие баланс и чекин${config.githubTokens ? `, и +${f(config.githubTokens)} токенов` : ''}.\n\nСсылка работает 10 минут: ${link}`,
                `🐙 <b>Link GitHub</b> (the account must be ${months}+ months old, one GitHub per account). Then the site and the bot are one account: shared balance and check-in${config.githubTokens ? `, and +${f(config.githubTokens)} tokens` : ''}.\n\nThe link works for 10 minutes: ${link}`), menu);
        }
        if (!config.githubTokens) return say(p.tg_id, t('Бонус за GitHub сейчас выключен.', 'The GitHub bonus is off at the moment.'), menu);
        const code = githubCode(p.tg_id);
        const rule = t(`🐙 <b>Бонус за GitHub</b>: +${f(config.githubTokens)} токенов один раз, если аккаунту GitHub ${months} месяцев и больше (младше бонус не начисляется).\n\n1. На GitHub открой Settings → Public profile и впиши в Bio код <code>${code}</code> (потом его можно убрать).\n2. Пришли сюда: <code>/github твой_логин</code>\n\nОдин GitHub-аккаунт даёт бонус один раз, личный код подходит только тебе.`,
            `🐙 <b>GitHub bonus</b>: +${f(config.githubTokens)} tokens once, if your GitHub account is ${months} months old or more (a younger one gets nothing).\n\n1. On GitHub open Settings → Public profile and put the code <code>${code}</code> into Bio (you can remove it later).\n2. Send here: <code>/github your_login</code>\n\nOne GitHub account gives the bonus once, your code works only for you.`);
        if (p.github_login) return say(p.tg_id, t(`Бонус за GitHub уже получен (${esc(p.github_login)}).`, `The GitHub bonus is already taken (${esc(p.github_login)}).`), menu);
        if (!p.account_id) return say(p.tg_id, `${rule}\n\n${t('Сначала возьми ключ: /key.', 'Take a key first: /key.')}`, menu);
        const login = (text.trim().split(/\s+/)[1] ?? '').replace(/^https?:\/\/github\.com\//i, '').replace(/^@/, '').replace(/\/+$/, '');
        if (!login) return say(p.tg_id, rule, menu);
        if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) return say(p.tg_id, `${rule}\n\n${t('❌ Логин GitHub выглядит неверно.', '❌ That does not look like a GitHub login.')}`, menu);
        if (tooFast(p.tg_id, 'github')) return say(p.tg_id, t('Не так быстро, подожди пару секунд.', 'Not so fast, wait a couple of seconds.'));
        const user = await githubUser(login);
        const no = (ru, en) => say(p.tg_id, t(ru, en), menu);
        if (user.error === 'none') return no('❌ Такого аккаунта на GitHub нет.', '❌ There is no such account on GitHub.');
        if (user.error) return no('GitHub сейчас не отвечает, попробуй чуть позже.', 'GitHub does not answer now, try a bit later.');
        if (user.type !== 'User') return no('❌ Нужен личный аккаунт GitHub, не организация.', '❌ A personal GitHub account is needed, not an organization.');
        const opens = githubOpens(user);
        if (opens) {
            return no(`❌ Аккаунту ${esc(user.login)} меньше ${months} месяцев (создан ${day(user.created)}). Бонус не начисляется; станет доступен ${day(opens)}.`, `❌ The account ${esc(user.login)} is younger than ${months} months (created ${day(user.created)}). No bonus; it opens on ${day(opens)}.`);
        }
        if (!user.bio.includes(code)) return say(p.tg_id, `${rule}\n\n${t(`❌ В Bio аккаунта ${esc(user.login)} нет кода. Если только что добавил, подожди минуту: GitHub отдаёт профиль с задержкой.`, `❌ The bio of ${esc(user.login)} has no code. If you just added it, wait a minute: GitHub serves the profile with a delay.`)}`, menu);
        const used = githubUsedKey(user.id);
        if (store.kv.get(used)) return no('❌ Этот аккаунт GitHub уже получил бонус.', '❌ This GitHub account has already taken the bonus.');
        store.kv.set(used, p.tg_id);
        store.run('UPDATE people SET github_id = ?, github_login = ? WHERE tg_id = ?', user.id, user.login, p.tg_id);
        queueTokens(p.tg_id, { add: config.githubTokens });
        await flush(p.tg_id).catch((error) => log.error?.(`github flush ${p.tg_id}: ${error.message}`)); // the tick retries what failed
        return say(p.tg_id, t(`🐙 Аккаунт ${esc(user.login)} старше ${months} месяцев: +${f(config.githubTokens)} токенов. Баланс: /me`, `🐙 The account ${esc(user.login)} is older than ${months} months: +${f(config.githubTokens)} tokens. Balance: /me`), menu);
    }

    // ---- "Register an account for a bonus" (/reg and the site): a person registers an account at a provider through the owner's referral link and hands the key in.
    // The server checks the key (a provider of the pool, one real request) and adds it to the provider's records; the person is paid here: donateFirst when the key
    // first serves a request, donateDaily for every day it works (idle too) and donateShare of the tokens that pass through it.
    const DONATE_PER_DAY = 10;
    const donateError = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra }); // retry: the key may start working later; detail: what the provider answered
    const donateRefs = () => kvJson('donate:refs') ?? {}; // { "api.example.com": "https://api.example.com/register?aff=…" }
    async function donateHosts() {
        const { hosts } = await api('GET', '/donate/hosts');
        const refs = donateRefs(), listed = hosts.filter((host) => refs[host]);
        return (listed.length ? listed : hosts).map((host) => ({ host, ref: refs[host] ?? null }));
    }
    async function donateKey(p, host, apiKey, owner = false) { // owner: the owner hands in a key for a person, the provider need not be in the /reg list
        if (!p?.account_id) throw donateError('Ключ не найден', 401);
        if (!config.donateFirst && !config.donateDaily && !config.donateShare) throw donateError('Бонус за ключи сейчас выключен');
        const key = String(apiKey ?? '').trim();
        if (!/^\S{8,500}$/.test(key)) throw donateError('Ключ выглядит неверно');
        const hash = createHash('sha256').update(key).digest('hex');
        if (store.one('SELECT 1 FROM donations WHERE key_hash = ?', hash)) throw donateError('Этот ключ уже сдан', 409);
        if (store.one('SELECT COUNT(*) AS n FROM donations WHERE tg_id = ? AND created > ?', p.tg_id, now() - DAY).n >= DONATE_PER_DAY) throw donateError('Сегодня ключей уже хватит, приходи завтра', 429);
        if (!owner && !(await donateHosts().catch(() => [])).some((entry) => entry.host === host)) throw donateError('Такого провайдера нет в списке');
        const result = await api('POST', '/donate', { host, apiKey: key }).catch((error) => { throw donateError(error.status === 409 ? 'Этот ключ уже в пуле' : 'Сервер сейчас не отвечает, попробуй позже', error.status === 409 ? 409 : 400, { retry: error.status !== 409 }); });
        if (!result.ok) { const refused = result.status === 401 || result.status === 403; throw donateError(refused ? 'Провайдер не принял ключ' : 'Не удалось проверить ключ, попробуй позже', 400, { retry: !refused, detail: result.status }); }
        store.run('INSERT INTO donations (tg_id, host, key_hash, created, checked) VALUES (?, ?, ?, ?, ?)', p.tg_id, host, hash, now(), now());
        return { host, first: config.donateFirst, daily: config.donateDaily, share: config.donateShare };
    }
    // The more has passed through a key, the bigger the share for the next tokens: the base share, +25 points after 50M carried, +50 after 500M.
    const shareOver = (from, to) => [0, 50_000_000, 500_000_000, Infinity].slice(0, 3).reduce((sum, edge, i, edges) => sum + Math.max(0, Math.min(to, edges[i + 1] ?? Infinity) - Math.max(from, edge)) * (config.donateShare + i * 0.25), 0);
    const donations = (id) => store.all('SELECT * FROM donations WHERE tg_id = ? ORDER BY id', id);
    async function regCommand(p, text, message) {
        const t = L(p), f = (n) => fmt(n, isEn(p));
        if (!config.donateFirst && !config.donateDaily && !config.donateShare) return say(p.tg_id, t('Бонус за ключи сейчас выключен.', 'The bonus for keys is off at the moment.'), menu);
        if (!p.account_id) return say(p.tg_id, t('Сначала возьми ключ: /key.', 'Take a key first: /key.'), menu);
        const [, number, secret] = text.trim().split(/\s+/);
        const hosts = await donateHosts().catch(() => null);
        if (!hosts) return say(p.tg_id, t('Сервер сейчас не отвечает, попробуй позже.', 'The server does not answer now, try later.'), menu);
        const rules = t(`🧾 <b>Зарегистрируй аккаунт за бонус</b>\nЗарегистрируйся у провайдера по ссылке и пришли ключ, который он выдал. Если ключ работает, он попадает в наш общий пул, а тебе:\n• +${f(config.donateFirst)} токенов, когда по ключу пройдёт первый запрос любого пользователя;\n• +${f(config.donateDaily)} токенов за каждые сутки, пока ключ работает (даже без запросов);\n• ${Math.round(config.donateShare * 100)}% всех токенов, что пройдут через ключ; чем больше через него прошло, тем выше доля: после 50 млн +25 пунктов, после 500 млн +50.`,
            `🧾 <b>Register an account for a bonus</b>\nRegister at a provider through the link and send the key it gives you. If the key works it joins our shared pool, and you get:\n• +${f(config.donateFirst)} tokens when the first request of any user passes through the key;\n• +${f(config.donateDaily)} tokens for every day the key works (idle too);\n• ${Math.round(config.donateShare * 100)}% of all tokens that pass through the key; the more has passed, the higher the share: +25 points after 50M, +50 after 500M.`);
        if (!number) {
            const list = hosts.map((entry, i) => `${i + 1}. <code>${esc(entry.host)}</code>${entry.ref ? ` · <a href="${esc(entry.ref)}">${t('регистрация', 'register')}</a>` : ''}`).join('\n');
            const mine = donations(p.tg_id).map((row) => `• <code>${esc(row.host)}</code> · ${row.alive ? '✅' : '⚠️'} · +${f(row.earned)}`).join('\n');
            const rows = [...hosts.slice(0, 8).flatMap((entry, i) => [...(entry.ref ? [[{ text: t(`📝 Зарегистрироваться: ${entry.host}`, `📝 Register: ${entry.host}`), url: entry.ref }]] : []), [button(t(`🔑 Сдать ключ: ${entry.host}`, `🔑 Hand in a key: ${entry.host}`), `reg:${i}`)]]), ...menuFor(p.tg_id)];
            return say(p.tg_id, `${rules}\n\n${t(`💸 <b>Пример:</b> один ключ за месяц приносит около ${f(config.donateFirst + 30 * config.donateDaily)} токенов только за то, что он живой, плюс доля с каждого запроса. Нажми «Зарегистрироваться», получи ключ у провайдера и нажми «Сдать ключ».`, `💸 <b>Example:</b> one key brings about ${f(config.donateFirst + 30 * config.donateDaily)} tokens a month just for staying alive, plus a share of every request. Press "Register", get a key at the provider, then press "Hand in a key".`)}\n\n${list}\n\n${t('Пришли ключ так: <code>/reg НОМЕР КЛЮЧ</code>, например <code>/reg 1 sk-…</code> (сообщение с ключом я удалю).', 'Send the key like this: <code>/reg NUMBER KEY</code>, for example <code>/reg 1 sk-…</code> (I delete the message with the key).')}${mine ? `\n\n${t('Твои ключи:', 'Your keys:')}\n${mine}` : ''}`, rows);
        }
        const entry = hosts[Number(number) - 1];
        if (!entry || !secret) {
            if (message) tg('deleteMessage', { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
            return say(p.tg_id, t('Нужно так: <code>/reg НОМЕР КЛЮЧ</code>, номер из списка в /reg.', 'It is: <code>/reg NUMBER KEY</code>, the number is from the list in /reg.'), menu);
        }
        return submitKey(p, entry.host, secret, message);
    }
    // The key arrives either with the command ("/reg 1 sk-…") or as the next message after the host button; the message with it is deleted.
    async function submitKey(p, host, secret, message) {
        const t = L(p), f = (n) => fmt(n, isEn(p));
        if (message) tg('deleteMessage', { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
        if (tooFast(p.tg_id, 'reg')) return say(p.tg_id, t('Не так быстро, подожди пару секунд.', 'Not so fast, wait a couple of seconds.'));
        await say(p.tg_id, t('Проверяю ключ…', 'Checking the key…'));
        try { await donateKey(p, host, secret); }
        catch (error) { if (error.status >= 500) throw error; return say(p.tg_id, `❌ ${esc(isEn(p) ? english(error.message) : error.message)}`, menu); }
        return say(p.tg_id, t(`✅ Ключ принят и работает в пуле. +${f(config.donateFirst)} токенов придут, когда по нему пройдёт первый запрос; дальше +${f(config.donateDaily)} в сутки и ${Math.round(config.donateShare * 100)}% проходящих токенов. Список: /reg`,
            `✅ The key is accepted and works in the pool. +${f(config.donateFirst)} tokens come when the first request passes through it; then +${f(config.donateDaily)} a day and ${Math.round(config.donateShare * 100)}% of the tokens that pass. The list: /reg`), menu);
    }
    /** Every tick: what passed through each handed-in key is paid, and once an hour each key answers a real request ("works" = the day is paid). */
    // ---- z.ai Coding Plan keys, handed in by the owner for a person (/zkey @name KEY). A key that does not work yet (a fresh trial card, the provider busy) waits in kv "donate:wait"
    // and is tried again every 10 minutes for 3 days. /zkeys is the ledger: keys, how many work, what passed through them and what was paid.
    const handle = (p) => (p.username ? `@${p.username}` : String(p.tg_id));
    const zAccepted = (p) => notify(p.tg_id, L(p)(
        `🔑 Твой z.ai-ключ принят в пул. Награда: +${fmt(config.donateFirst)} токенов, когда по ключу пройдёт первый запрос; с ${Z_PAY[1][0]}-го ключа по ${fmt(Z_PAY[1][1])}, с ${Z_PAY[0][0]}-го по ${fmt(Z_PAY[0][1])} и тир ${Z_TIER[1]}. Каждые ${Z_PAIR} живых ключа дают +1 запрос одновременно, пока они работают. Список: /reg`,
        `🔑 Your z.ai key joined the pool. Reward: +${fmt(config.donateFirst, true)} tokens when the first request passes through it; from the ${Z_PAY[1][0]}th key ${fmt(Z_PAY[1][1], true)} each, from the ${Z_PAY[0][0]}th ${fmt(Z_PAY[0][1], true)} each and tier ${Z_TIER[1]}. Every ${Z_PAIR} working keys add +1 simultaneous request for as long as they work. The list: /reg`));
    async function donateWait() {
        const keep = [];
        for (const item of kvJson('donate:wait') ?? []) {
            if (now() - item.last < 600_000) { keep.push(item); continue; }
            const p = person(item.tg_id);
            try {
                await donateKey(p, item.host, item.key, true);
                await zAccepted(p);
                if (ownerId()) await notify(ownerId(), `✅ z.ai-ключ ${esc(handle(p))} заработал и принят.`);
            }
            catch (error) {
                if (error.retry && now() - item.at < 3 * DAY) keep.push({ ...item, last: now() });
                else if (ownerId()) await notify(ownerId(), `⚠️ z.ai-ключ ${esc(handle(p))} не принят: ${esc(error.message)}. Убрал из очереди.`);
            }
        }
        if (keep.length || store.kv.get('donate:wait')) store.kv.set('donate:wait', JSON.stringify(keep));
    }
    async function zKeyCommand(p, text, message) {
        if (!admin.isAdmin(p.tg_id)) return undefined;
        if (message) tg('deleteMessage', { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {}); // the key is a secret
        const [, who, secret] = text.trim().split(/\s+/);
        const target = who && secret ? store.one('SELECT * FROM people WHERE tg_id = ? OR lower(username) = ?', Number(who) || 0, who.replace(/^@/, '').toLowerCase()) : null;
        if (!target?.account_id) return say(p.tg_id, 'Нужно так: <code>/zkey @ник КЛЮЧ</code>. Человек должен был сначала взять ключ у бота (/key).');
        try {
            await donateKey(target, Z_HOST, secret, true);
            await zAccepted(target);
            return say(p.tg_id, `✅ Ключ принят для ${esc(handle(target))}. Учёт: /zkeys`);
        }
        catch (error) {
            if (!error.retry) return say(p.tg_id, `❌ ${esc(error.message)}`);
            store.kv.set('donate:wait', JSON.stringify([...(kvJson('donate:wait') ?? []).filter((item) => item.key !== secret), { tg_id: target.tg_id, host: Z_HOST, key: secret, at: now(), last: now() }]));
            return say(p.tg_id, `⏳ z.ai пока не принимает ключ ${esc(handle(target))} (ответ ${error.detail ?? 'нет'}): ${esc(error.message)}. Перепроверяю каждые 10 минут до 3 суток и напишу, когда он заработает. Очередь: /zkeys`);
        }
    }
    function zKeysCommand(p) {
        if (!admin.isAdmin(p.tg_id)) return undefined;
        const by = new Map();
        for (const row of store.all('SELECT d.*, p.username FROM donations d JOIN people p ON p.tg_id = d.tg_id WHERE d.host = ? ORDER BY d.id', Z_HOST)) by.set(row.tg_id, [...(by.get(row.tg_id) ?? []), row]);
        const lines = [...by].map(([id, rows]) => {
            const alive = rows.filter((row) => row.alive).length, sum = (field) => rows.reduce((total, row) => total + row[field], 0);
            return `${esc(handle(rows[0]))}: ключей ${rows.length}, живых ${alive} · прошло ${fmt(sum('seen_tokens'))} · выдано ${fmt(sum('earned'))} токенов · +${zSlots(id)} запр. одновременно${alive >= Z_TIER[0] ? ` · тир ${Z_TIER[1]}` : ''}`;
        });
        const waiting = (kvJson('donate:wait') ?? []).map((item) => `${esc(handle(person(item.tg_id)))} (${Math.round((now() - item.at) / 60_000)} мин)`);
        return say(p.tg_id, `🔑 <b>z.ai-ключи</b>\n${lines.join('\n') || 'Пока ни одного принятого ключа.'}${waiting.length ? `\n\n⏳ Ждут (проверка каждые 10 минут, до 3 суток): ${waiting.join(', ')}` : ''}\n\nСдать: <code>/zkey @ник КЛЮЧ</code>. Награда: с ${Z_PAY[1][0]}-го ключа по ${fmt(Z_PAY[1][1])}, с ${Z_PAY[0][0]}-го по ${fmt(Z_PAY[0][1])} и тир ${Z_TIER[1]}; каждые ${Z_PAIR} живых ключа +1 запрос одновременно.`);
    }
    async function donateTick(each) {
        await donateWait();
        if (!store.one('SELECT 1 FROM donations LIMIT 1')) return;
        const used = new Map(((await api('GET', '/donate/usage')).keys ?? []).map((key) => [key.hash, key]));
        await each(store.all('SELECT * FROM donations ORDER BY checked LIMIT 40'), async (row) => {
            const usage = used.get(row.key_hash);
            let owed = row.frac, first = 0;
            const rate = row.host === Z_HOST ? zFirst(row) : config.donateFirst;
            if (usage) {
                if (!row.first_paid && usage.tokens > 0) { owed += rate; first = 1; }
                owed += shareOver(row.seen_tokens, usage.tokens);
            }
            let alive = row.alive, checked = row.checked;
            if (row.checked <= now() - 3600_000) {
                const answer = usage?.present ? await api('POST', '/donate/probe', { hash: row.key_hash }).catch(() => null) : null;
                if (answer === null && usage?.present) return; // the server did not answer: neither paid nor blamed, the next tick asks again
                alive = answer?.ok ? 1 : 0;
                if (alive) owed += (config.donateDaily * Math.min(now() - row.checked, 2 * 3600_000)) / DAY;
                checked = now();
            }
            const pay = Math.floor(owed);
            store.run('UPDATE donations SET first_paid = first_paid OR ?, seen_tokens = ?, frac = ?, earned = earned + ?, alive = ?, checked = ? WHERE id = ?', first, usage ? Math.max(usage.tokens, row.seen_tokens) : row.seen_tokens, owed - pay, pay, alive, checked, row.id);
            if (row.alive && !alive && usage && !usage.present) await notify(row.tg_id, L(row)(`Твой ключ (${esc(row.host)}) отлетел: он выдал много ошибок подряд, и я убрал его из пула. Бонус за него больше не копится. Сдать новый: /reg`, `Your key (${esc(row.host)}) was dropped: it failed too many times in a row and I took it out of the pool. No more bonus accrues for it. Hand in a new one: /reg`));
            if (alive && row.host === Z_HOST && zAlive(row.tg_id) >= Z_TIER[0] && promote(row.tg_id, Z_TIER[1])) {
                await settle(row.tg_id).catch((error) => log.error?.(`z tier ${row.tg_id}: ${error.message}`)); // the tick retries what failed
                await notify(row.tg_id, L(row)(`🏅 У тебя ${Z_TIER[0]} живых z.ai-ключей: тир ${Z_TIER[1]} выдан. Спасибо!`, `🏅 You have ${Z_TIER[0]} working z.ai keys: tier ${Z_TIER[1]} is yours. Thank you!`));
            }
            if (pay <= 0) return;
            queueTokens(row.tg_id, { add: pay });
            await flush(row.tg_id).catch((error) => log.error?.(`donation flush ${row.tg_id}: ${error.message}`)); // the tick retries what failed
            if (first) await notify(row.tg_id, L(row)(`🧾 По твоему ключу (${esc(row.host)}) прошёл первый запрос: +${fmt(rate)} токенов. Дальше начисляю за каждые сутки и за проходящие токены: /reg`, `🧾 The first request passed through your key (${esc(row.host)}): +${fmt(rate, true)} tokens. Then I pay for every day and for the tokens that pass: /reg`));
        });
    }

    // ---- one account for the site and the bot: sessions and the links between a web account (GitHub) and a Telegram person --------
    const sha = (text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 32);
    const kvJson = (key) => { try { return JSON.parse(store.kv.get(key) ?? 'null'); } catch { return null; } };
    /** A login on the site: only a hash of the cookie is kept, so a copy of the database opens nothing. */
    function sessionStart(id) {
        const sid = randomBytes(24).toString('hex');
        store.kv.set(`sess:${sha(sid)}`, JSON.stringify({ id, exp: now() + 30 * DAY }));
        return sid;
    }
    function personBySession(sid) {
        const data = /^[0-9a-f]{48}$/.test(sid ?? '') ? kvJson(`sess:${sha(sid)}`) : null;
        const p = data && data.exp >= now() ? person(data.id) : null;
        return p?.account_id && !p.banned ? p : null;
    }
    const sessionEnd = (sid) => store.run('DELETE FROM kv WHERE key = ?', `sess:${sha(sid)}`);
    /** Whoever a site call is from: a key (a string) or a login ({ sid }). */
    const personByAuth = (auth) => (auth && typeof auth === 'object' ? personBySession(auth.sid) : personByKey(auth));
    /** One-time tokens that live ten minutes: 'ghlink' (a Telegram person may attach a GitHub) and 'tglink' (a web account may attach a Telegram). */
    function tokenPut(kind, id, bytes) {
        const token = randomBytes(bytes).toString('hex');
        store.kv.set(`${kind}:${token}`, JSON.stringify({ id, exp: now() + 600_000 }));
        return token;
    }
    function tokenTake(kind, token) {
        if (!/^[0-9a-f]{8,32}$/.test(token ?? '')) return null;
        const data = kvJson(`${kind}:${token}`);
        store.run('DELETE FROM kv WHERE key = ?', `${kind}:${token}`);
        return data && data.exp >= now() ? data : null;
    }
    /** The web account `webId` joins Telegram person `p`: tokens, tier, paid time, slots, payments, friends and the GitHub link move over, and the web account goes. Returns true when the web account itself became p's account (p had none), false when its tokens were moved into p's account and its key died. */
    async function mergeWeb(webId, p) {
        const web = person(webId);
        if (!web || web.tg_id >= 0 || p.tg_id <= 0) return false;
        const adopted = !p.account_id;
        if (adopted) store.run('UPDATE people SET account_id = ?, key_hash = ?, synced_group = ?, synced_slots = ?, pending_add = ?, pending_set = ?, pending_floor = ?, weekly_next = ? WHERE tg_id = ?', web.account_id, web.key_hash, web.synced_group, web.synced_slots, web.pending_add, web.pending_set, web.pending_floor, web.weekly_next, p.tg_id);
        else {
            const have = (await api('GET', `/users/${web.account_id}/usage`)).balance;
            await api('DELETE', `/users/${web.account_id}`); // before anything is moved: if it fails, nothing is half done
            queueTokens(p.tg_id, { add: Math.max(0, have ?? 0) + web.pending_add });
        }
        store.run("UPDATE people SET base_tier = MAX(base_tier, ?), paid_until = NULLIF(MAX(COALESCE(paid_until, 0), ?), 0), last_checkin = NULLIF(MAX(COALESCE(last_checkin, ''), ?), ''), github_id = ?, github_login = ? WHERE tg_id = ?",
            web.base_tier, web.paid_until ?? 0, web.last_checkin ?? '', web.github_id, web.github_login, p.tg_id);
        store.run("UPDATE people SET referrer = ?, ref_at = ?, ref_status = ?, ref_paid_at = ?, ref_checked = ? WHERE tg_id = ? AND referrer IS NULL AND ? <> ?", web.referrer, web.ref_at, web.ref_status, web.ref_paid_at, web.ref_checked, p.tg_id, web.referrer ?? p.tg_id, p.tg_id);
        store.run('UPDATE people SET referrer = ? WHERE referrer = ?', p.tg_id, webId);
        for (const table of ['slots', 'payments', 'byok', 'donations', 'applications']) store.run(`UPDATE ${table} SET tg_id = ? WHERE tg_id = ?`, p.tg_id, webId);
        if (web.github_id) store.kv.set(githubUsedKey(web.github_id), p.tg_id);
        store.run("UPDATE kv SET value = json_set(value, '$.id', ?) WHERE key LIKE 'sess:%' AND json_extract(value, '$.id') = ?", p.tg_id, webId);
        store.run('DELETE FROM people WHERE tg_id = ?', webId);
        await settle(p.tg_id).catch((error) => log.error?.(`merge settle ${p.tg_id}: ${error.message}`)); // the tick retries what failed
        return adopted;
    }
    /** What GitHub said about the visitor (an OAuth code) -> { id, login, type, created }. */
    async function githubExchange(code) {
        const headers = { accept: 'application/json', 'user-agent': 'yabccf-bot' };
        const token = (await (await fetchImpl('https://github.com/login/oauth/access_token', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ client_id: config.githubClientId, client_secret: config.githubClientSecret, code, redirect_uri: oauthCallback() }), signal: AbortSignal.timeout(10_000) }).catch(() => null))?.json().catch(() => null))?.access_token;
        if (!token) throw webFail('GitHub не подтвердил вход, нажми кнопку ещё раз');
        const res = await fetchImpl('https://api.github.com/user', { headers: { ...headers, authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
        const data = res?.ok ? await res.json().catch(() => null) : null; // the token has no scopes and is dropped here
        if (!data?.id || !data.created_at) throw webFail('GitHub сейчас не отвечает, попробуй чуть позже', 503);
        return { id: data.id, login: data.login, type: data.type, created: Date.parse(data.created_at) };
    }
    /** A Telegram person attaches the GitHub account they just proved: a bonus once, or the site account of that GitHub joins them. */
    async function githubLink(p, user) {
        if (!p?.account_id || p.tg_id <= 0) throw webFail('Сначала возьми ключ в боте: /key');
        const owner = webOwner(user);
        if (p.github_id && p.github_id !== user.id) throw webFail(`К этому Telegram уже привязан другой GitHub (${p.github_login})`, 409);
        if (owner === p.tg_id) return { sid: sessionStart(p.tg_id), notice: 'GitHub уже привязан' };
        if (owner > 0) throw webFail('Этот аккаунт GitHub уже привязан к другому Telegram', 409);
        if (owner < 0) {
            if (!person(owner)?.account_id) throw webFail('Этот аккаунт GitHub уже получил ключ', 409);
            await mergeWeb(owner, p);
            return { sid: sessionStart(p.tg_id), notice: 'Аккаунт с сайта объединён с твоим Telegram' };
        }
        store.kv.set(githubUsedKey(user.id), p.tg_id);
        store.run('UPDATE people SET github_id = ?, github_login = ? WHERE tg_id = ?', user.id, user.login, p.tg_id);
        if (config.githubTokens) {
            queueTokens(p.tg_id, { add: config.githubTokens });
            await flush(p.tg_id).catch((error) => log.error?.(`github flush ${p.tg_id}: ${error.message}`)); // the tick retries what failed
        }
        return { sid: sessionStart(p.tg_id), notice: `GitHub ${user.login} привязан${config.githubTokens ? `: +${fmt(config.githubTokens)} токенов` : ''}` };
    }
    /** In the bot: the code from the site's "Привязать Telegram" (also /start link_<code>) joins the web account to this person. */
    async function linkTelegram(p, code) {
        const t = L(p), en = isEn(p);
        const data = tokenTake('tglink', code);
        const web = data ? person(data.id) : null;
        if (!web?.account_id || web.tg_id >= 0) return say(p.tg_id, t('Код не подошёл или устарел. Возьми новый на сайте: Аккаунт → «Привязать Telegram».', 'The code did not fit or has expired. Take a new one on the site: Account → "Link Telegram".'), menu);
        if (p.github_id && web.github_id && p.github_id !== web.github_id) return say(p.tg_id, t(`К этому Telegram уже привязан другой GitHub (${esc(p.github_login)}).`, `Another GitHub (${esc(p.github_login)}) is already linked to this Telegram.`), menu);
        const login = web.github_login;
        const adopted = await mergeWeb(web.tg_id, p);
        return say(p.tg_id, t(`✅ Готово: сайт (GitHub ${esc(login)}) и бот теперь один аккаунт, баланс и чекин общие. ${adopted ? 'Ключ остался прежним.' : 'Ключ с сайта больше не работает: твой ключ тот, что в боте (/newkey выпустит новый).'} Баланс: /me`,
            `✅ Done: the site (GitHub ${esc(login)}) and the bot are one account now, the balance and the check-in are shared. ${adopted ? 'The key stayed the same.' : 'The site key does not work any more: your key is the bot\'s (/newkey issues a new one).'} Balance: /me`), menu);
    }

    // ---- the website: pay in roubles with the key as the login (site.mjs is the HTTP side) ----------------------------------------
    const KEY_FORMAT = /^ck_[0-9a-f]{64}$/;
    const hashOf = (key) => createHash('sha256').update(key).digest('hex');
    let previews = { at: 0, map: new Map() }; // "ck_abcd…1234" -> tg ids, for keys issued before the bot kept hashes
    async function indexPreviews() {
        const map = new Map();
        const rows = store.all('SELECT tg_id, account_id FROM people WHERE account_id IS NOT NULL');
        let next = 0;
        await Promise.all(Array.from({ length: 8 }, async () => {
            for (let row = rows[next++]; row; row = rows[next++]) {
                try { for (const key of (await api('GET', `/users/${row.account_id}/api-keys`)).keys) map.set(key.preview, [...(map.get(key.preview) ?? []), row.tg_id]); }
                catch (error) { log.warn?.(`key index ${row.tg_id}: ${error.message}`); }
            }
        }));
        previews = { at: now(), map };
    }
    /** The person a key belongs to (null when it is not a live key of an account). A key seen for the first time is proved once on the gateway, then known by its hash. */
    async function personByKey(key) {
        if (!KEY_FORMAT.test(key ?? '')) return null;
        const hash = hashOf(key);
        const known = store.one('SELECT * FROM people WHERE key_hash = ?', hash);
        if (known) return known.banned ? null : known;
        const preview = `${key.slice(0, 7)}…${key.slice(-4)}`;
        if (!previews.map.has(preview) && now() - previews.at > 60_000) await indexPreviews(); // a legacy key: the account list is read at most once a minute
        const ids = previews.map.get(preview);
        if (ids?.length !== 1) return null;
        const res = await fetchImpl(`${config.serverUrl}/v1/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) }); // proof the key is real (once per person: it counts as one address of the key)
        if (!res.ok) return null;
        store.run('UPDATE people SET key_hash = ? WHERE tg_id = ?', hash, ids[0]);
        const found = person(ids[0]);
        return found.banned ? null : found;
    }
    // a new key for a person: the old bot keys go, the hash of the new one is kept for the website
    async function issueKey(p) {
        for (const key of (await api('GET', `/users/${p.account_id}/api-keys`)).keys.filter((item) => item.name === KEY_NAME)) await api('DELETE', `/users/${p.account_id}/api-keys/${key.id}`);
        const made = (await api('POST', `/users/${p.account_id}/api-keys`, { name: KEY_NAME })).key.key;
        store.run('UPDATE people SET key_hash = ? WHERE tg_id = ?', hashOf(made), p.tg_id);
        return made;
    }
    const POW_BITS = config.powBits;
    const powSecret = randomBytes(32);
    const powMac = (body) => createHash('sha256').update(powSecret).update(body).digest('hex').slice(0, 32);
    const usedChallenges = new Set();
    const zeroBits = (buffer) => { let bits = 0; for (const byte of buffer) { if (byte === 0) { bits += 8; continue; } bits += Math.clz32(byte) - 24; break; } return bits; };
    const pricing = createPricing(config.pricing);
    const billions = (tokens) => `${Number((tokens / BILLION).toFixed(1))}`.replace('.', ',');
    /** What the pricing block of the page needs: the ladder of slot prices stays here, the page gets totals from `quote`. */
    const pricingOf = (owned) => ({ pay: Boolean(cispay), days: config.paidDays, perBillion: pricing.perBillion, packRub: pricing.packRub, ultraRub: pricing.ultraRub, ultraSlots: ULTRA_SLOTS, premiumDaily: config.premiumDaily, unlimitedBillions: UNLIMITED_AT / BILLION, stepBillions: pricing.step / BILLION, slotMax: SLOT_MAX, owned, firstSlot: pricing.firstSlot });
    /** One order of the website: what it is, what it costs, and the text of the invoice. */
    function orderOf(p, key, qty) {
        const [kind, amount] = key === 'unlimited' ? ['tokens', UNLIMITED_AT / 1e6] : [key, qty === undefined ? 1 : Number(qty)]; // an old page sends 'unlimited' and a bare 'slot' (one)
        if (kind === 'tokens') {
            const rub = pricing.tokens(amount * 1e6);
            if (!rub) throw Object.assign(new Error('Такого пакета токенов нет'), { status: 400 });
            return { rub, product: productOf('tokens', amount), title: amount * 1e6 >= UNLIMITED_AT ? `Безлимит (5 млрд токенов), ${config.paidDays} дн.` : `${billions(amount * 1e6)} млрд токенов` };
        }
        if (kind === 'ultra') return { rub: pricing.ultraRub, product: productOf('ultra', ULTRA_SLOTS), title: `Ультра: безлимит, +${ULTRA_SLOTS} запросов одновременно и премиум-модели, ${config.paidDays} дн.` };
        if (kind === 'slot') {
            const rub = pricing.slots(slotsOf(p.tg_id), amount);
            if (!rub) throw Object.assign(new Error(`Всего можно ${SLOT_MAX} дополнительных запросов, у тебя уже ${slotsOf(p.tg_id)}`), { status: 400 });
            return { rub, product: productOf('slot', amount), title: `+${amount} запросов одновременно, ${config.paidDays} дн.` };
        }
        throw Object.assign(new Error('Не тот товар'), { status: 400 });
    }
    /** How a payment's product column reads in the panel. */
    const describeProduct = (text) => {
        const made = parseProduct(text);
        return made ? (made.kind === 'ultra' ? `Ультра (безлимит, +${made.qty} запросов, премиум)` : made.kind === 'slot' ? `+${made.qty} запросов одновременно` : made.qty * 1e6 >= UNLIMITED_AT ? 'Безлимит (5 млрд токенов)' : `${billions(made.qty * 1e6)} млрд токенов`) : PRODUCTS[text]?.title ?? text;
    };
    /** The referral program for one person, as the site shows it (null when it is off). */
    function refOf(p) {
        if (!config.refOn) return null;
        const mine = store.all('SELECT ref_status FROM people WHERE referrer = ?', p.tg_id);
        const count = (status) => mine.filter((row) => row.ref_status === status).length;
        const bot = names.main || config.botUsername;
        const contest = contestOf();
        const rows = contest && !contest.done ? standings(contest, 1_000_000) : [];
        return { site: config.siteUrl ? `${config.siteUrl.replace(/\/+$/, '')}/?ref=${p.tg_id}` : null, telegram: bot && p.tg_id > 0 ? `https://t.me/${bot}?start=ref${p.tg_id}` : null,
            invited: mine.length, counted: count('paid') + count('capped'), pending: count('pending'), inviter: config.refInviter, friend: config.refInvited, max: config.refMax, hours: config.refHours, tiers: Object.entries(config.refTiers).map(([tier, need]) => ({ tier: Number(tier), friends: need })).sort((a, b) => a.friends - b.friends), tierMax: REF_TIER_MAX,
            contest: contest && !contest.done ? { to: contest.to, prizes: contest.prizes.map((prize) => prizeText(prize)), prizesEn: contest.prizes.map((prize) => prizeText(prize, true)), top: rows.slice(0, 10).map((row) => ({ name: rawName(row), n: row.n })), place: rows.findIndex((row) => row.tg_id === p.tg_id) + 1 || null } : null };
    }
    const site = {
        enabled: () => Boolean(cispay),
        url: () => config.siteUrl,
        title: () => config.siteTitle,
        names,
        /** What the page shows about the owner of a key. */
        async account(auth) {
            const p = await personByAuth(auth);
            if (!p?.account_id) return null;
            const usage = await api('GET', `/users/${p.account_id}/usage`);
            const tier = tierOf(p);
            const base = TIERS[p.base_tier];
            return { tier, tierName: TIERS[tier].name, tierNameEn: EN_TIERS[tier], unlimited: Boolean(TIERS[tier].unlimited), balance: usage.balance, tokensToday: usage.tokens, requestsToday: usage.requests, paidUntil: p.paid_until > now() ? p.paid_until : null, slots: slotsOf(p.tg_id), days: config.paidDays, web: p.tg_id < 0, github: p.github_login ?? null, githubLink: oauthOn() && p.tg_id > 0 && !p.github_login, ref: refOf(p),
                checkin: base?.checkin ? { tokens: base.checkin, available: p.last_checkin !== day(now()) } : null, weeklyNext: base?.weekly ? p.weekly_next : null,
                connect: { url: config.publicApiUrl, model: publicName(config.modelId), models: [...new Set(modelsFor(tier).map(publicName))] },
                pricing: pricingOf(slotsOf(p.tg_id)), premium: { open: isPaid(p) && config.premiumModels.length > 0, models: config.premiumModels },
                donate: config.donateFirst || config.donateDaily || config.donateShare ? { first: config.donateFirst, daily: config.donateDaily, share: Math.round(config.donateShare * 100), hosts: await donateHosts().catch(() => []),
                    mine: donations(p.tg_id).map((row) => ({ host: row.host, alive: Boolean(row.alive), earned: row.earned })) } : null };
        },
        /** A key from a provider registered through a referral link (see donateKey). */
        donate: (auth, host, apiKey) => exclusive(async () => donateKey(await personByAuth(auth), host, apiKey)),
        checkin: (auth) => exclusive(async () => {
            const p = await personByAuth(auth);
            if (!p?.account_id) throw Object.assign(new Error('Ключ не найден'), { status: 401 });
            const spec = TIERS[p.base_tier];
            if (!spec?.checkin) throw Object.assign(new Error('На твоём тире чекина нет'), { status: 400 });
            if (!store.run('UPDATE people SET last_checkin = ? WHERE tg_id = ? AND (last_checkin IS NULL OR last_checkin <> ?)', day(now()), p.tg_id, day(now())).changes) throw Object.assign(new Error('Сегодня чекин уже был, новый откроется в 00:00 UTC'), { status: 400 });
            queueTokens(p.tg_id, { add: spec.checkin });
            await flush(p.tg_id);
            return { tokens: spec.checkin };
        }),
        /** A new key for the owner of `key`; the old one stops working. */
        rotate: (auth) => exclusive(async () => {
            const p = await personByAuth(auth);
            if (!p?.account_id) throw Object.assign(new Error('Ключ не найден'), { status: 401 });
            return { key: await issueKey(p) };
        }),
        /** A web account needs a GitHub account (personal, old enough) and gives one key per GitHub account. With OAuth set up the way in is githubLogin; without it a personal code in the GitHub bio proves the account, behind a small proof of work (a challenge from `challenge()`). */
        challenge: () => { const body = `${now()}.${randomBytes(8).toString('hex')}`; return { c: `${body}.${powMac(body)}`, bits: POW_BITS }; },
        signup: (c, nonce, loginText, session) => exclusive(async () => {
            if (oauthOn()) throw webFail('Вход только через GitHub: нажми «Войти через GitHub»');
            const login = String(loginText ?? '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/^@/, '').replace(/\/+$/, '');
            if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login) || !/^[0-9a-f]{16,64}$/.test(String(session))) throw webFail('Логин GitHub выглядит неверно');
            const [at, rand, mac] = String(c ?? '').split('.');
            if (!mac || mac !== powMac(`${at}.${rand}`) || now() - Number(at) > 600_000 || usedChallenges.has(c)) throw webFail('Задача устарела, обнови страницу');
            if (zeroBits(createHash('sha256').update(`${c}:${nonce}`).digest()) < POW_BITS) throw webFail('Проверка не пройдена');
            if (usedChallenges.size > 5000) usedChallenges.clear();
            usedChallenges.add(c);
            webOpen();
            const user = await githubUser(login, 0.5);
            if (user.error === 'none') throw webFail('Такого аккаунта на GitHub нет');
            if (user.error) throw webFail('GitHub сейчас не отвечает, попробуй чуть позже', 503);
            if (webOwner(user)) throw webFail('Этот аккаунт GitHub уже получил ключ', 409);
            const code = githubWebCode(user.login, session);
            if (!user.bio.includes(code)) return { code, login: user.login }; // no key yet: the page shows what to put into the bio
            return { key: (await webAccount(user)).key };
        }),
        /** Is "Войти через GitHub" set up (an OAuth app: GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET, and the site address for the callback). */
        githubOn: oauthOn,
        githubAuthUrl: (state) => `https://github.com/login/oauth/authorize?${new URLSearchParams({ client_id: config.githubClientId, redirect_uri: oauthCallback(), state })}`,
        /** The visitor came back from GitHub with `code`: a new web account for a new GitHub account, a new key (the old one stops) for one that has an account already. */
        githubLogin: (code, { link, ref } = {}) => exclusive(async () => {
            const user = await githubExchange(code);
            if (link) { // a Telegram person asked to attach this GitHub (the bot's /github or the site's button); a stale link must not turn into a new web account
                const linkTo = tokenTake('ghlink', link);
                if (!linkTo) throw webFail('Ссылка для привязки устарела или уже использована: возьми новую (в боте /github или на сайте «Привязать GitHub»)');
                return githubLink(person(linkTo.id), user);
            }
            const owner = webOwner(user);
            if (owner && !person(owner)?.account_id) throw webFail('Этот аккаунт GitHub уже получил ключ', 409);
            if (owner) return { sid: sessionStart(owner) }; // an account of this GitHub (made on the site, or linked in the bot): log in, the key stays as it is
            const made = await webAccount(user, ref);
            return { sid: sessionStart(made.id), key: made.key }; // a new account: its key is shown once
        }),
        logout: (sid) => sessionEnd(sid),
        /** A one-time token for attaching a GitHub to the Telegram person behind this key (the page sends the visitor to /auth/github?link=...). */
        async githubLinkToken(auth) {
            const p = await personByAuth(auth);
            if (!p?.account_id) throw webFail('Ключ не найден', 401);
            if (!oauthOn() || p.tg_id < 0 || p.github_login) throw webFail('GitHub привязать нельзя: он уже привязан или вход через GitHub выключен');
            return { token: tokenPut('ghlink', p.tg_id, 16) };
        },
        /** A code for the bot (t.me/<bot>?start=link_<code>) that attaches a Telegram to this web account. */
        async telegramLink(auth) {
            const p = await personByAuth(auth);
            if (!p?.account_id) throw webFail('Ключ не найден', 401);
            if (p.tg_id > 0) throw webFail('Telegram уже привязан');
            const code = tokenPut('tglink', p.tg_id, 4);
            return { code, url: names.main || config.botUsername ? `https://t.me/${names.main || config.botUsername}?start=link_${code}` : null };
        },
        status: () => { const saved = lastStatus(); return saved ? { at: saved.at, scanning: scanning !== null, rows: grouped(saved.rows).map((row) => ({ model: row.model, tier: minTierOf(row.model), ok: row.ok, ms: row.ms, tps: row.tps ?? null, alive: row.alive ?? null, total: row.total ?? null, unsure: row.unsure ?? 0, uptime: row.uptime ?? null })) } : null; },
        /** The site's "check now": the same rule as the bot's refresh button (one scan per statusRefreshMs for everyone, the result is shared). */
        checkStatus: () => {
            if (scanning) return { scanning: true, wait: 0 };
            const wait = Math.ceil(((lastStatus()?.at ?? 0) + config.statusRefreshMs - now()) / 1000);
            if (wait > 0) return { scanning: false, wait };
            void scan();
            return { scanning: true, wait: 0 };
        },
        /** What the public page shows before anyone logs in: the address, the default model and the prices. */
        catalog: () => ({ github: oauthOn(), url: config.publicApiUrl, model: publicName(config.modelId), days: config.paidDays, pricing: pricingOf(0), premium: config.premiumModels }),
        /** The total for a pack or for more slots for somebody who owns `owned`; the page asks while the person moves the sliders. */
        quote: ({ tokens = null, slots = null, owned = 0 }) => ({ rub: tokens !== null ? pricing.tokens(tokens) : slots !== null ? pricing.slots(owned, slots) : null }),
        tiers: () => Object.entries(TIERS).filter(([tier]) => Number(tier) < 6).map(([tier, spec]) => ({ tier: Number(tier), name: spec.name, nameEn: EN_TIERS[tier], concurrent: spec.concurrent, grant: spec.grant ?? null, checkin: spec.checkin ?? null, weekly: spec.weekly ?? null, unlimited: Boolean(spec.unlimited) })),
        /** A payment page for one product; returns its address. */
        order: (auth, productKey, qty) => exclusive(async () => {
            const p = await personByAuth(auth);
            if (!p?.account_id) throw Object.assign(new Error('Ключ не найден'), { status: 401 });
            if (!cispay) throw Object.assign(new Error('Оплата в рублях скоро появится'), { status: 503 });
            const { rub, product: bought, title } = orderOf(p, productKey, qty);
            if (store.one("SELECT COUNT(*) AS n FROM payments WHERE tg_id = ? AND provider = 'cispay' AND status = 'pending' AND created > ?", p.tg_id, now() - 3600_000).n >= 5) throw Object.assign(new Error('Слишком много неоплаченных счетов, подожди час'), { status: 429 });
            const id = Number(store.run('INSERT INTO payments (tg_id, product, provider, amount, created) VALUES (?, ?, ?, ?, ?)', p.tg_id, bought, 'cispay', String(rub), now()).lastInsertRowid);
            try {
                const made = await cispay.create({ orderId: `yb${id}`, amountKop: Math.round(rub * 100), customerId: `tg${p.tg_id}`.slice(0, 40), description: title, payload: String(id), successUrl: `${config.siteUrl}/paid.html?o=yb${id}`, failUrl: `${config.siteUrl}/` });
                return { url: made.payment_url, order: `yb${id}` };
            }
            catch (error) {
                store.run("UPDATE payments SET status = 'cancelled' WHERE id = ? AND status = 'pending'", id);
                throw error;
            }
        }),
        orderStatus: (order) => { const row = store.one("SELECT status FROM payments WHERE id = ? AND provider = 'cispay'", Number(/^yb(\d+)$/.exec(order ?? '')?.[1])); return row ? row.status : null; },
        /** A signed webhook from cisPay: a paid order is checked once more with cisPay and then given to the person. */
        webhook: (raw, signature) => {
            if (!cispay?.verify(raw, signature)) return false;
            let event;
            try { event = JSON.parse(raw); } catch { return false; }
            void exclusive(async () => {
                const id = Number(/^yb(\d+)$/.exec(event.order_id ?? '')?.[1]);
                const payment = id && store.one("SELECT * FROM payments WHERE id = ? AND provider = 'cispay'", id);
                if (!payment) return log.warn?.(`cisPay: unknown order ${event.order_id}`);
                if (event.is_sandbox && !config.cispay.sandbox) return log.warn?.(`cisPay: sandbox payment ${event.order_id} ignored`);
                if (event.status === 'PAID') {
                    const real = await cispay.status({ orderId: event.order_id });
                    if (real.status !== 'PAID' || Number(real.amount) !== Math.round(Number(payment.amount) * 100)) return log.error?.(`cisPay: order ${event.order_id} is not paid as expected (${real.status}, ${real.amount}): check it by hand`);
                    return applyPayment(id, String(real.id ?? event.id));
                }
                if (event.status === 'FAILED' || event.status === 'EXPIRED') store.run("UPDATE payments SET status = 'cancelled' WHERE id = ? AND status = 'pending'", id);
                if (event.status === 'REFUNDED' && ownerId()) await notify(ownerId(), `↩️ cisPay вернул платёж №${id} (${payment.amount} ₽, id ${payment.tg_id}). Доступ не отзывался: реши сам.`);
            }).catch((error) => log.error?.(`cisPay webhook: ${error.message}`));
            return true;
        },
        /** The two documents of the bot as simple HTML for the site's pages. */
        documents: (en = false) => ({ terms: termsText(en), privacy: privacyText(en) }),
    };

    // ---- Telegram's bot rules: a privacy policy, payment support, deletion of a person's data --------------------------------------
    const privacyText = (en) => (en ? [
        '🔒 <b>What the bot stores</b>',
        '• your Telegram id, name and @username, the date of the first visit, tier, token balance, payments;',
        '• the answers to applications (tiers 3 and 4); the selfie goes only to the owner\'s chat, the bot does not store it;',
        '• if you connect your own key (/byok): the address, the model and the key itself are kept on the API server, and once checked the key works for all users of that model, not only for you; you can delete it in /byok or with /forget;',
        '• the API server counts tokens and remembers up to three addresses a key is used from (protection against passing the key on);',
        '• your language choice (/lang);',
        '• your public profile (name, @username, bio) is read only when you press /promo or /boost, to check the marks; the bio is not stored.',
        '• if you claim the GitHub bonus (/github): your GitHub login and id are kept; the bio is read once to find the code and is not stored. A hash of the GitHub id stays after /forget so that the bonus is not given twice.',
        '• while a referral contest runs, your name (or @username) and the number of your friends are shown to everyone in /top.',
        '',
        '<b>How the data is handled</b>',
        '• Why: to issue the key, count tokens, take payments and answer you; nothing else.',
        '• How long: until you delete it with /forget; the payment records stay as financial accounting.',
        '• Who has it: the bot owner (contact: /paysupport) and the model providers for your requests; nothing is sold.',
        '• Your rights: ask what is stored, correct it or delete it (/forget or /paysupport).',
        '',
        '⚠️ Your requests to the models are passed to third-party model providers, under their rules. Do not send passwords, documents or personal data there.',
        'The data is not sold and not passed to anyone except these providers. Delete everything: /forget. Questions: /paysupport.',
    ] : [
        '🔒 <b>Что бот хранит</b>',
        '• твой Telegram id, имя и @username, дату первого визита, тир, баланс токенов, оплаты;',
        '• ответы на заявки (тир 3 и 4); селфи уходит только владельцу в чат, бот сам его не хранит;',
        '• если подключаешь свой ключ (/byok): адрес, модель и сам ключ лежат на сервере API, и после проверки ключ работает для всех пользователей этой модели, а не только для тебя; удалить его можно в /byok или через /forget;',
        '• сервер API считает токены и запоминает до трёх адресов, с которых используется ключ (защита от передачи ключа);',
        '• выбранный язык (/lang);',
        '• твой открытый профиль (имя, @username, описание) читается только когда ты нажимаешь /promo или /boost, чтобы проверить отметки; описание не сохраняется.',
        '• если берёшь бонус за GitHub (/github): сохраняются логин и id GitHub; описание профиля читается один раз, чтобы найти код, и не хранится. Хеш GitHub-id остаётся и после /forget, чтобы бонус не выдали дважды.',
        '• пока идёт рефконкурс, твоё имя (или @username) и число друзей видны всем в /top.',
        '',
        '<b>Как обрабатываются данные</b>',
        '• Зачем: выдать ключ, считать токены, принимать оплату и отвечать тебе; больше ни для чего.',
        '• Сколько хранятся: пока ты не удалишь их командой /forget; записи об оплатах остаются как финансовый учёт.',
        '• У кого они: у владельца бота (связь: /paysupport) и у провайдеров моделей для твоих запросов; ничего не продаётся.',
        '• Твои права: узнать, что хранится, исправить или удалить (/forget или /paysupport).',
        '',
        '⚠️ Твои запросы к моделям передаются сторонним провайдерам моделей, по их правилам. Не отправляй туда пароли, документы и личные данные.',
        'Данные не продаются и не передаются никому, кроме этих провайдеров. Удалить всё: /forget. Вопросы: /paysupport.',
    ]).join('\n');
    const privacyCommand = (p) => say(p.tg_id, privacyText(isEn(p)), menu);

    const termsText = (en) => (en ? [
        '📄 <b>Terms of use</b>',
        `• The service gives API keys to language models. A key works while the account is active and the token balance or the paid period lasts; the limits of each tier are in /tiers.`,
        `• Paid products are bought for Telegram Stars in the bot${config.siteUrl ? ' or for roubles on the website (card, SBP)' : ''}: unlimited (tier 5) and extra parallel requests, each for ${config.paidDays} days. The product starts right after the payment.`,
        '• Refunds: if a payment did not give the product, write /paysupport and the payment is returned. A product that was delivered and used is not refunded.',
        '• The models are third-party and may be slow or unavailable; the current state is in /status. No uptime or answer quality is promised.',
        '• Do not pass your key to others (a key used from 4 or more IPs a day is frozen), do not resell access, do not use it for illegal content or to attack the service. The owner may block an account that breaks this.',
        '• Your requests go to third-party providers: do not send secrets or personal data (see /privacy).',
        '• The terms may change; the current ones are always here.',
    ] : [
        '📄 <b>Условия использования</b>',
        `• Сервис выдаёт API-ключи к языковым моделям. Ключ работает, пока аккаунт активен и хватает токенов или идёт оплаченный срок; лимиты тиров в /tiers.`,
        `• Платное покупается за Telegram Stars в боте${config.siteUrl ? ' или за рубли на сайте (карта, СБП)' : ''}: безлимит (тир 5) и дополнительные параллельные запросы, каждое на ${config.paidDays} дн. Продукт включается сразу после оплаты.`,
        '• Возврат: если оплата не дала продукт, напиши /paysupport, платёж вернётся. Полученный и использованный продукт не возвращается.',
        '• Модели сторонние и могут тормозить или быть недоступны; текущее состояние в /status. Бесперебойность и качество ответов не гарантируются.',
        '• Не передавай ключ другим (ключ, которым пользуются с 4 и более IP в сутки, замораживается), не перепродавай доступ, не используй для незаконного содержимого и атак на сервис. Владелец может заблокировать аккаунт за нарушение.',
        '• Твои запросы уходят сторонним провайдерам: не отправляй секреты и личные данные (см. /privacy).',
        '• Условия могут меняться; действующие всегда здесь.',
    ]).join('\n');
    const termsCommand = (p) => say(p.tg_id, termsText(isEn(p)), menu);

    const paysupportCommand = async (p, text) => {
        const t = L(p);
        const note = text.replace(/^\/\S+\s*/, '').trim().slice(0, 800);
        if (!note) return say(p.tg_id, t('Проблема с оплатой? Напиши так: <code>/paysupport что случилось</code>. Владелец ответит здесь. Если платёж не дошёл, Stars возвращаются.', 'A problem with a payment? Write like this: <code>/paysupport what happened</code>. The owner will answer here. If a payment did not go through, the Stars are returned.'), menu);
        if (!ownerId()) return say(p.tg_id, t('Владелец пока не подключён, попробуй позже.', 'The owner is not connected yet, try again later.'));
        await notify(ownerId(), `💬 Вопрос по оплате от ${esc(p.name ?? '')} (${p.username ? `@${esc(p.username)}, ` : ''}id ${p.tg_id}):\n${esc(note)}`);
        return say(p.tg_id, t('Отправлено владельцу. Ответ придёт сюда.', 'Sent to the owner. The answer will come here.'), menu);
    };

    const forgetCommand = (p) => say(p.tg_id, L(p)('⚠️ Это удалит твой ключ, баланс, заявки и подключённые ключи, вернуть нельзя. Записи об оплатах остаются как финансовый учёт. Удалить?', '⚠️ This deletes your key, balance, applications and connected keys, and cannot be undone. The payment records stay as financial accounting. Delete?'), [[button(L(p)('🗑 Да, удалить всё', '🗑 Yes, delete everything'), 'forget:yes'), button(L(p)('Отмена', 'Cancel'), 'forget:no')]]);
    async function forget(p) {
        const t = L(p); // read before the language setting goes
        for (const row of store.all("SELECT record_id FROM byok WHERE tg_id = ? AND status = 'active'", p.tg_id)) await api('DELETE', `/byok/${row.record_id}`).catch((error) => log.warn?.(`forget byok ${row.record_id}: ${error.message}`));
        if (p.account_id) await api('DELETE', `/users/${p.account_id}`).catch((error) => log.warn?.(`forget account ${p.account_id}: ${error.message}`));
        for (const table of ['applications', 'sessions', 'slots', 'byok', 'donations']) store.run(`DELETE FROM ${table} WHERE tg_id = ?`, p.tg_id);
        for (const key of ['blocked', 'lang', 'via']) store.run('DELETE FROM kv WHERE key = ?', `${key}:${p.tg_id}`);
        store.run("DELETE FROM kv WHERE key LIKE 'sess:%' AND json_extract(value, '$.id') = ?", p.tg_id);
        store.run('DELETE FROM people WHERE tg_id = ?', p.tg_id);
        return say(p.tg_id, t('Готово: твои данные удалены. Если захочешь вернуться, напиши /start.', 'Done: your data was deleted. If you want to come back, send /start.'));
    }

    // ---- payments --------------------------------------------------------------------------------------------------------
    const offers = () => Object.entries(config.prices).flatMap(([product, price]) => [
        price.stars ? { product, provider: 'stars', amount: price.stars } : null,
    ]).filter(Boolean);
    const priceText = (offer) => `${offer.amount} ⭐`;

    async function buyCommand(p) {
        const t = L(p), en = isEn(p);
        const list = offers();
        const siteRow = config.siteUrl ? [[{ text: t('🌐 Оплата на сайте (₽, карта и СБП)', '🌐 Pay on the website (₽, card and SBP)'), url: `${config.siteUrl}/` }]] : [];
        if (!list.length && !siteRow.length) return say(p.tg_id, t('Оплата пока не подключена. Загляни позже.', 'Payment is not connected yet. Look in later.'), menu);
        const text = Object.keys(PRODUCTS).filter((key) => list.some((offer) => offer.product === key) || cispay)
            .map((key) => `<b>${product(key, en).title}</b> ${t(`на ${config.paidDays} дн.`, `for ${config.paidDays} days`)}: ${product(key, en).note}`).join('\n');
        return say(p.tg_id, `${text}\n\n${config.siteUrl ? t(`Оплата: ⭐ Telegram Stars здесь или рубли (карта, СБП) на сайте ${config.siteUrl}/: ключ служит входом, сайт работает, даже если бота нет.`, `Payment: ⭐ Telegram Stars here or roubles (card, SBP) on the website ${config.siteUrl}/: the key is the login, the site works even when the bot is gone.`) : t('Оплата только через ⭐ Telegram Stars.', 'Payment only through ⭐ Telegram Stars.')} ${t('Вопросы по оплате и возврату: /paysupport.', 'Questions about payments and refunds: /paysupport.')}`, [...list.map((offer) => [button(`${product(offer.product, en).title}: ${priceText(offer)}`, `buy:${offer.product}:${offer.provider}`)]), ...siteRow]);
    }

    async function startPayment(p, key, provider) {
        const t = L(p), item = product(key, isEn(p));
        const offer = offers().find((entry) => entry.product === key && entry.provider === provider);
        if (!offer || !PRODUCTS[key]) return say(p.tg_id, t('Этот способ оплаты сейчас недоступен.', 'This payment method is not available now.'));
        if (!(await ensureAccount(p))) return say(p.tg_id, t('Набор закрыт: ключи закончились. Попробуй позже.', 'Sign-ups are closed: the keys have run out. Try again later.'));
        const id = Number(store.run('INSERT INTO payments (tg_id, product, provider, amount, created) VALUES (?, ?, ?, ?, ?)', p.tg_id, key, provider, String(offer.amount), now()).lastInsertRowid);
        const title = t(`${item.title}, ${config.paidDays} дн.`, `${item.title}, ${config.paidDays} days`);
        if (provider === 'stars') {
            return tg('sendInvoice', { chat_id: p.tg_id, title, description: item.note, payload: `pay:${id}`, currency: 'XTR', prices: [{ label: title, amount: offer.amount }] });
        }
    }

    /** Applies a payment once: the status flips from pending to paid in one statement, so a repeat does nothing. */
    async function applyPayment(id, external) {
        if (!store.run("UPDATE payments SET status = 'paid', external = COALESCE(?, external) WHERE id = ? AND status = 'pending'", external ?? null, id).changes) return;
        const payment = store.one('SELECT * FROM payments WHERE id = ?', id);
        const p = person(payment.tg_id);
        await ensureAccount(p);
        const made = parseProduct(payment.product) ?? { kind: payment.product === 'unlimited' ? 'tokens' : 'slot', qty: payment.product === 'unlimited' ? UNLIMITED_AT / 1e6 : 1 }; // the Stars products are the plain names
        const until = now() + config.paidDays * DAY;
        const unlimited = made.kind === 'ultra' || (made.kind === 'tokens' && made.qty * 1e6 >= UNLIMITED_AT);
        let slots = made.kind === 'slot' || made.kind === 'ultra' ? made.qty : 0;
        if (unlimited) store.run('UPDATE people SET paid_until = ? WHERE tg_id = ?', Math.max(p.paid_until ?? 0, now()) + config.paidDays * DAY, p.tg_id);
        if (made.kind === 'tokens' && !unlimited) queueTokens(p.tg_id, { add: made.qty * 1e6 });
        else if (made.kind !== 'tokens') {
            const room = Math.max(0, SLOT_MAX - slotsOf(p.tg_id)); // two unpaid orders paid together must not go over the limit
            for (let n = Math.min(slots, room); n > 0; n -= 1) store.run('INSERT INTO slots (tg_id, until) VALUES (?, ?)', p.tg_id, until);
            if (slots > room && ownerId()) await notify(ownerId(), `⚠️ Платёж №${id} (id ${p.tg_id}): куплено ${slots} запросов, но лимит ${SLOT_MAX}: выдано ${room}. Верни разницу или реши сам.`);
            slots = Math.min(slots, room);
        }
        await settle(p.tg_id).catch((error) => log.error?.(`settle ${p.tg_id}: ${error.message}`));
        const t = L(p), en = isEn(p);
        return notify(p.tg_id, made.kind === 'ultra' ? t(`Оплата получена: <b>Ультра</b> до ${day(person(p.tg_id).paid_until)}: безлимит, +${slots} запросов одновременно, премиум-модели.`, `Payment received: <b>Ultra</b> until ${day(person(p.tg_id).paid_until)}: unlimited, +${slots} requests at once, premium models.`) : unlimited ? t(`Оплата получена: тир <b>${label(5)}</b> до ${day(person(p.tg_id).paid_until)}.`, `Payment received: tier <b>${label(5, en)}</b> until ${day(person(p.tg_id).paid_until)}.`)
            : made.kind === 'tokens' ? t(`Оплата получена: +${billions(made.qty * 1e6)} млрд токенов на баланс.`, `Payment received: +${billions(made.qty * 1e6)} billion tokens on the balance.`)
                : t(`Оплата получена: +${slots} запросов одновременно до ${day(until)}.`, `Payment received: +${slots} requests at once until ${day(until)}.`), menu);
    }

    async function preCheckout(query) {
        const id = Number(/^pay:(\d+)$/.exec(query.invoice_payload ?? '')?.[1]);
        const payment = id && store.one('SELECT * FROM payments WHERE id = ?', id);
        const ok = payment && payment.status === 'pending' && payment.provider === 'stars' && payment.tg_id === query.from.id && String(query.total_amount) === payment.amount && query.currency === 'XTR';
        return tg('answerPreCheckoutQuery', { pre_checkout_query_id: query.id, ok: Boolean(ok), ...(ok ? {} : { error_message: L(query.from.id)('Этот счёт больше недействителен, создай новый в /buy.', 'This invoice is no longer valid, create a new one in /buy.') }) });
    }

    async function starsPaid(message) {
        const paid = message.successful_payment;
        const id = Number(/^pay:(\d+)$/.exec(paid.invoice_payload ?? '')?.[1]);
        const payment = id && store.one('SELECT * FROM payments WHERE id = ?', id);
        if (!payment || payment.provider !== 'stars' || payment.tg_id !== message.from.id || String(paid.total_amount) !== payment.amount) {
            return log.error?.(`unexpected stars payment ${JSON.stringify(paid)}: check it by hand`);
        }
        return applyPayment(id, paid.telegram_payment_charge_id);
    }

    // ---- admin panel (admin.mjs) ---------------------------------------------------------------------------------------
    const admin = createAdmin({ pushModels, config, TIERS, PRODUCTS, store, api, tg, say, notify, log, now, DAY, esc, fmt, day, button, person, tierOf, slotsOf, label, promote, settle, queueTokens, flush, applyPayment, ensureAccount, groupIds, premiumIds, groupOf, describeProduct, refTiersOf, ownerId, restart, tickNow, keyName: KEY_NAME });
    admin.applySaved();
    const verifier = givenVerifier ?? createVerifier({ api, store, notify, ownerId, button, esc, now, log });
    const byok = createByok({ verifier, exclusive, log, config, store, api, tg, say, notify, now, esc, button, person, ensureAccount, settle, sync, queueTokens, isOwner: admin.isAdmin, ownerId, TIERS, WEEK, menu, L });

    // ---- dispatch ------------------------------------------------------------------------------------------------------
    const commands = {
        '/start': (p) => start(p), '/help': (p) => start(p),
        '/free': (p) => freeCommand(p), '/menu': async (p) => { await pinMenuButton(p); return openNav(p, 'home'); },
        '/key': (p) => keyCommand(p, false), '/newkey': (p) => keyCommand(p, true),
        '/me': (p) => meCommand(p), '/usage': (p) => meCommand(p),
        '/checkin': (p) => checkinCommand(p),
        '/upgrade': (p) => tiersCommand(p), '/tiers': (p) => tiersCommand(p),
        '/apply': (p) => startForm(p, 3), '/strict': (p) => startForm(p, 4),
        '/lang': (p) => langScreen(p),
        '/byok': (p) => byok.command(p), '/reg': (p, text, message) => regCommand(p, text, message), '/buy': (p) => buyCommand(p), '/privacy': (p) => privacyCommand(p), '/terms': (p) => termsCommand(p), '/paysupport': (p, text) => paysupportCommand(p, text), '/forget': (p) => forgetCommand(p), '/ref': (p) => refCommand(p), '/top': (p) => topCommand(p), '/contest': (p, text) => contestCommand(p, text), '/boost': (p) => boostCommand(p), '/promo': (p) => promoCommand(p), '/github': (p, text) => githubCommand(p, text), '/link': (p, text) => linkTelegram(p, text.split(/\s+/)[1]), '/status': (p) => statusCommand(p),
        '/zkey': (p, text, message) => zKeyCommand(p, text, message), '/zkeys': (p) => zKeysCommand(p),
        '/verify': async (p, text) => {
            if (!admin.isAdmin(p.tg_id)) return undefined;
            if (verifier.busy()) return say(p.tg_id, 'Проверка уже идёт.');
            void verifier.run(/dry/.test(text) ? { act: false } : {}).catch((error) => notify(p.tg_id, `Проверка упала: ${esc(error.message)}`));
            return say(p.tg_id, 'Проверка запущена, отчёт придёт сюда (/verify dry: только отчёт, без карантина).');
        },
        '/admin': (p) => (admin.isAdmin(p.tg_id) ? admin.open(p.tg_id) : undefined),
    };

    const langScreen = (p) => say(p.tg_id, 'Выбери язык / Choose a language:', [[button('🇷🇺 Русский', 'lang:ru'), button('🇬🇧 English', 'lang:en')]]);
    async function setLanguage(p, lang) {
        store.kv.set(`lang:${p.tg_id}`, lang);
        // a chat-scope list beats the app-language lists, so the command menu follows the choice
        await tg('setMyCommands', { commands: shown(admin.isAdmin(p.tg_id) ? ADMIN_COMMANDS : COMMANDS, lang === 'en'), scope: { type: 'chat', chat_id: p.tg_id } }).catch((error) => log.warn?.(`setMyCommands ${p.tg_id}: ${error.message}`));
        return say(p.tg_id, lang === 'en' ? 'Language: English.' : 'Язык: русский.', menu);
    }

    async function onCallback(query) {
        const [kind, a, b] = (query.data ?? '').split(':');
        if (kind === 'app') return decide(query, a, Number(b));
        if (kind === 'byok' && ['ok', 'no', 'ask'].includes(a)) return byok.decide(query, a, Number(b));
        if (kind === 'vfy' && a === 'back') {
            if (!admin.isAdmin(query.from.id)) return tg('answerCallbackQuery', { callback_query_id: query.id, text: 'Только для админов.' });
            await tg('answerCallbackQuery', { callback_query_id: query.id, text: 'Возвращён' }).catch(() => {});
            return verifier.back(query, b);
        }
        if (kind === 'frz') {
            if (!admin.isAdmin(query.from.id)) return tg('answerCallbackQuery', { callback_query_id: query.id, text: 'Только для админов.' });
            const person = store.one('SELECT * FROM people WHERE tg_id = ?', Number(a));
            if (person?.account_id) await api('DELETE', `/frozen/${person.account_id}`);
            await tg('answerCallbackQuery', { callback_query_id: query.id, text: 'Разморожен' }).catch(() => {});
            return person && notify(person.tg_id, L(person)('Ключ разморожен владельцем. Не отдавай его другим: с 4 разных IP за сутки он замораживается снова.', 'The key was unfrozen by the owner. Do not give it to others: from 4 different IPs a day it is frozen again.'));
        }
        if (kind === 'adm') {
            if (!admin.isAdmin(query.from.id)) return tg('answerCallbackQuery', { callback_query_id: query.id, text: 'Только для админов.' });
            await tg('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
            return admin.callback(query);
        }
        await tg('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
        const p = touch(query.from);
        if (p.banned && !admin.isAdmin(p.tg_id)) return say(p.tg_id, L(p)('Доступ закрыт администратором.', 'Access was closed by the administrator.'));
        if (kind === 'lang' && (a === 'ru' || a === 'en')) return setLanguage(p, a); // before the subscription gate: the language is for reading that very prompt
        if (kind === 'menu' && a === 'lang') return langScreen(p);
        if (kind === 'sub') { subCache.delete(p.tg_id); return await mustSubscribe(p) ? undefined : say(p.tg_id, L(p)('✅ Подписка есть, можно пользоваться.', '✅ Subscribed, you can use the bot now.'), menu); }
        if (await mustSubscribe(p)) return;
        if (kind === 'menu') return { free: () => freeCommand(p), github: () => githubCommand(p, '/github'), key: () => keyCommand(p, false), me: () => meCommand(p), checkin: () => checkinCommand(p), tiers: () => tiersCommand(p), buy: () => buyCommand(p), privacy: () => privacyCommand(p), ref: () => refCommand(p), top: () => topCommand(p), boost: () => boostCommand(p), promo: () => promoCommand(p), status: () => statusCommand(p), byok: () => byok.command(p), reg: () => regCommand(p, '/reg') }[a]?.();
        if (kind === 'st') return statusCommand(p, true);
        if (kind === 'nav') return openNav(p, a, query);
        if (kind === 'reg') {
            const entry = (await donateHosts().catch(() => []))[Number(a)];
            if (!entry) return regCommand(p, '/reg');
            store.kv.set(`regwait:${p.tg_id}`, JSON.stringify({ host: entry.host, at: now() }));
            return say(p.tg_id, L(p)(`🔑 Пришли ключ от <code>${esc(entry.host)}</code> следующим сообщением, я сразу его удалю. Отмена: /cancel`, `🔑 Send the key from <code>${esc(entry.host)}</code> in your next message, I delete it at once. Cancel: /cancel`));
        }
        if (kind === 'go' && (a === 'admin' ? admin.isAdmin(p.tg_id) : NAV.some((item) => item[4].some(([name]) => name === a)))) {
            store.run('DELETE FROM sessions WHERE tg_id = ?', p.tg_id); // like a typed command: it leaves an open form
            admin.clearAwait(p.tg_id);
            return commands[`/${a}`]?.(p, `/${a}`);
        }
        if (kind === 'byok') return byok.callback(p, a, b);
        if (kind === 'up' && a === '2') return tier2(p);
        if (kind === 'apply' && FORMS[a]) return startForm(p, Number(a));
        if (kind === 'buy') return startPayment(p, a, b);
        if (kind === 'forget') return a === 'yes' ? forget(p) : say(p.tg_id, L(p)('Оставил всё как есть.', 'Left everything as it was.'), menu);
    }

    async function onMessage(message) {
        const known = Boolean(person(message.from.id));
        const p = touch(message.from);
        if (store.kv.get(`blocked:${p.tg_id}`)) store.run('DELETE FROM kv WHERE key = ?', `blocked:${p.tg_id}`);
        const text = (message.text ?? '').trim();
        const command = text.startsWith('/') ? text.split(/[\s@]/)[0].toLowerCase() : /^📋 (Меню|Menu)$/.test(text) ? '/menu' : null;
        const invited = !known && command === '/start' && registerReferral(p, text.split(/\s+/)[1]);
        const session = store.one('SELECT * FROM sessions WHERE tg_id = ?', p.tg_id);
        if (p.banned && !admin.isAdmin(p.tg_id)) return say(p.tg_id, L(p)('Доступ закрыт администратором.', 'Access was closed by the administrator.'));
        if (!['/owner', '/cancel', '/lang'].includes(command) && await mustSubscribe(p)) return;
        if (command === '/cancel') {
            admin.clearAwait(p.tg_id);
            store.run('DELETE FROM sessions WHERE tg_id = ?', p.tg_id);
            store.run('DELETE FROM kv WHERE key = ?', `regwait:${p.tg_id}`);
            return say(p.tg_id, L(p)('Отменено.', 'Cancelled.'), menu);
        }
        if (command === '/owner') {
            const code = text.split(/\s+/)[1];
            if (ownerId() || !config.claimCode || code !== config.claimCode) return;
            store.kv.set('owner', p.tg_id);
            tg('deleteMessage', { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
            return say(p.tg_id, 'Ты владелец бота: заявки на тиры 3 и 4 будут приходить сюда.');
        }
        const linking = command === '/start' ? /^link_([0-9a-f]{8})$/.exec(text.split(/\s+/)[1] ?? '')?.[1] : null;
        if (linking) return linkTelegram(p, linking);
        if (command && commands[command]) {
            if (session) store.run('DELETE FROM sessions WHERE tg_id = ?', p.tg_id); // any other command leaves an open form
            admin.clearAwait(p.tg_id);
            store.run('DELETE FROM kv WHERE key = ?', `regwait:${p.tg_id}`);
            await commands[command](p, text, message);
            if (invited) await say(p.tg_id, L(p)(`🤝 Тебя пригласил друг. ${refTerms()}`, `🤝 A friend invited you. ${refTerms(true)}`));
            return;
        }
        if (!command && admin.waiting(p.tg_id)) return admin.input(p.tg_id, message);
        const waitingKey = !command && !session ? kvJson(`regwait:${p.tg_id}`) : null;
        if (waitingKey) {
            store.run('DELETE FROM kv WHERE key = ?', `regwait:${p.tg_id}`);
            if (now() - waitingKey.at < 600_000 && text) return submitKey(p, waitingKey.host, text, message);
        }
        if (session && !command) return session.tier === byok.FORM_TIER ? byok.input(p, message, session) : formInput(p, message, session);
    }

    // While the main bot answers, the reserve is only a signpost: it says it is the reserve and where the new bot is (admins and payments pass through).
    async function reserveSignpost(update) {
        if (current !== 'reserve' || !bots.reserve || mainDead() || update.pre_checkout_query || update.message?.successful_payment) return false;
        const query = update.callback_query;
        const from = (query ?? update.message)?.from;
        if (!from || admin.isAdmin(from.id)) return false;
        if (query) await tg('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
        if ((query?.message?.chat ?? update.message?.chat)?.type !== 'private') return true;
        const en = isEn(from.id) || (!store.kv.get(`lang:${from.id}`) && Boolean(from.language_code) && !/^(ru|uk|be|kk|uz|ky|tg|az|hy|ka)\b/i.test(from.language_code));
        const t = (ru, english) => (en ? english : ru);
        const text = t(`🔁 <b>Этот бот резервный</b>, на случай сноса предыдущего бота. Переходите в новый бот по кнопке ниже${names.main ? ` (@${esc(names.main)})` : ''}.`, `🔁 <b>This is the reserve bot</b>, in case the previous bot is taken down. Please move to the new bot with the button below${names.main ? ` (@${esc(names.main)})` : ''}.`);
        await say(from.id, text, names.main ? [[{ text: t('➡️ Перейти в новый бот', '➡️ Go to the new bot'), url: `https://t.me/${names.main}` }]] : undefined);
        return true;
    }

    const seenChats = new Set();
    async function handleNow(update) {
        try {
            if (await reserveSignpost(update)) return;
            if (update.pre_checkout_query) return await preCheckout(update.pre_checkout_query);
            if (update.callback_query) return await onCallback(update.callback_query);
            const message = update.message;
            const chat = message?.chat ?? update.my_chat_member?.chat ?? update.channel_post?.chat;
            if (chat && chat.type !== 'private' && !seenChats.has(chat.id)) { seenChats.add(chat.id); log.info?.(`chat ${chat.id} (${chat.type}) ${chat.title ?? ''}`); } // how an admin finds the id of a private channel
            if (!message?.from || message.chat?.type !== 'private') return;
            if (message.successful_payment) return await starsPaid(message);
            return await onMessage(message);
        }
        catch (error) {
            log.error?.(`update ${update.update_id}: ${error.message}`);
            const chat = update.message?.chat?.id ?? update.callback_query?.from?.id;
            if (chat) await say(chat, L(chat)('Что-то пошло не так, попробуй через минуту.', 'Something went wrong, try again in a minute.')).catch(() => {});
        }
    }

    // ---- the clock: retries, weekly refills, expiry ------------------------------------------------
    let ticking = false;
    async function tickNow() {
        if (ticking) return;
        ticking = true;
        try { await tickBody(); }
        finally { ticking = false; }
    }
    async function tickBody() {
        const each = async (rows, job) => {
            for (const row of rows) {
                try { await exclusive(() => job(row)); } // one row at a time under the lock, so a message waits for one row, not the whole tick
                catch (error) { log.error?.(`tick ${row.tg_id ?? row.id}: ${error.message}`); }
            }
        };
        await each(store.all('SELECT tg_id FROM people WHERE account_id IS NOT NULL AND (pending_add > 0 OR pending_set IS NOT NULL)'), (row) => flush(row.tg_id));
        // Whoever left the required channels loses the key and 30% of the tokens until they are back: everybody is checked every 5 minutes (60 people a tick, ticks every 30 s).
        if (config.channels.length) await each(store.all('SELECT * FROM people WHERE account_id IS NOT NULL AND tg_id > 0 AND COALESCE(sub_checked, 0) < ? ORDER BY COALESCE(sub_checked, 0) LIMIT 60', now() - 290_000), async (p) => {
            store.run('UPDATE people SET sub_checked = ? WHERE tg_id = ?', now(), p.tg_id);
            if (admin.isAdmin(p.tg_id)) return;
            const missing = await missingChannels(p.tg_id, true);
            if (missing.length && !p.unsub) {
                store.run('UPDATE people SET unsub = 1 WHERE tg_id = ?', p.tg_id);
                await api('PATCH', `/users/${p.account_id}`, { active: false });
                const have = (await api('GET', `/users/${p.account_id}/usage`).catch(() => null))?.balance ?? 0;
                if (have > 0) await api('POST', `/users/${p.account_id}/balance`, { set: Math.floor(have * 0.7) }).catch((error) => log.error?.(`unsub penalty ${p.tg_id}: ${error.message}`));
                await subscribePrompt(p.tg_id, missing, L(p)('Ключ отключён и 30% токенов списано: ты не подписан на обязательные каналы. Подпишись, и ключ заработает снова:', 'The key is disabled and 30% of the tokens are taken: you are not subscribed to the required channels. Subscribe and the key will work again:')).catch((error) => log.warn?.(`cannot message ${p.tg_id}: ${error.message}`));
            }
            else if (!missing.length && p.unsub) {
                store.run('UPDATE people SET unsub = 0 WHERE tg_id = ?', p.tg_id);
                await api('PATCH', `/users/${p.account_id}`, { active: !p.banned });
                await notify(p.tg_id, L(p)('Подписка на месте, ключ снова работает.', 'The subscription is back, the key works again.'));
            }
        });
        await each(store.all('SELECT tg_id FROM people WHERE (base_tier = 4 OR boost_tier = 4 OR tg_id IN (SELECT tg_id FROM byok WHERE status = \'active\' AND alive = 1 AND verified = 0 AND custom = 0)) AND account_id IS NOT NULL AND weekly_next <= ?', now()), async (row) => {
            store.run('UPDATE people SET weekly_next = ? WHERE tg_id = ?', now() + WEEK, row.tg_id);
            queueTokens(row.tg_id, { floor: TIERS[4].weekly });
            await flush(row.tg_id);
            await notify(row.tg_id, L(row)(`Недельное пополнение: баланс снова ${fmt(TIERS[4].weekly)} токенов.`, `Weekly refill: the balance is ${fmt(TIERS[4].weekly, true)} tokens again.`));
        });
        store.run("DELETE FROM kv WHERE (key LIKE 'sess:%' OR key LIKE 'ghlink:%' OR key LIKE 'tglink:%') AND json_extract(value, '$.exp') < ?", now());
        // Boosts end and names change: whoever has a boost tier is looked at again every 3 hours (20 a tick, the longest unchecked first).
        await each(store.all('SELECT * FROM people WHERE boost_tier > 0 AND COALESCE(boost_checked, 0) <= ? ORDER BY COALESCE(boost_checked, 0) LIMIT 20', now() - 3 * 3600_000), async (p) => {
            const result = await refreshBoost(p);
            if (result.tier < p.boost_tier && !result.unknown) await notify(p.tg_id, L(p)(`Бусты или «${esc(config.perkNameMark ?? '')}» в имени пропали: тир за буст снят, ты на тире <b>${label(tierOf(person(p.tg_id)))}</b>. Вернуть: /boost`, `The boosts or “${esc(config.perkNameMark ?? '')}” in your name are gone: the boost tier was removed, you are on tier <b>${label(tierOf(person(p.tg_id)), isEn(p))}</b>. Get it back: /boost`));
        });
        await byok.tick(each);
        await donateTick(each);
        verifier.tick();
        // Anti-abuse: the server freezes a key used from more than 3 addresses a day; tell the person and the owner once per freeze.
        for (const row of (await api('GET', '/frozen')).frozen ?? []) {
            const person = store.one('SELECT * FROM people WHERE account_id = ?', row.userId);
            if (!person || store.kv.get(`frozen:${row.userId}`) === String(row.at)) continue;
            store.kv.set(`frozen:${row.userId}`, row.at);
            await notify(person.tg_id, L(person)('Ключ заморожен: им пользовались с 4 и более разных IP за сутки. Если это ты, напиши владельцу.', 'The key is frozen: it was used from 4 or more different IPs in a day. If it was you, write to the owner.'));
            if (ownerId()) await notify(ownerId(), `🧊 Заморожен ключ ${esc(person.username ? `@${person.username}` : person.tg_id)} (${person.tg_id}): ${row.ips.length} IP за сутки.`, [[button('Разморозить', `frz:${person.tg_id}`)]]);
        }
        if (config.statusEveryMs > 0 && now() - (lastStatus()?.at ?? 0) >= config.statusEveryMs) void scan();
        await each(store.all("SELECT * FROM people WHERE ref_status = 'pending' AND ref_at <= ? AND COALESCE(ref_checked, 0) <= ? ORDER BY COALESCE(ref_checked, 0) LIMIT 100", now() - config.refHours * 3600_000, now() - 600_000), (p) => (config.refOn ? checkReferral(p) : undefined));
        await each(contestOf()?.done === false && now() >= contestOf().to ? [contestOf()] : [], () => { const live = contestOf(); return live && !live.done ? finishContest(live) : undefined; }); // after the referral checks: the last friends count
        // A tier handed out for a time (kv "grant:<id>" = {tier, back, until}) ends by itself: the person goes back to the tier they had (the sync below tells them)
        for (const row of store.all("SELECT key, value FROM kv WHERE key LIKE 'grant:%'")) {
            const grant = (() => { try { return JSON.parse(row.value); } catch { return null; } })();
            if (!grant || now() < grant.until) continue;
            store.run('UPDATE people SET base_tier = ? WHERE tg_id = ? AND base_tier = ?', grant.back, Number(row.key.slice(6)), grant.tier);
            store.run('DELETE FROM kv WHERE key = ?', row.key);
        }
        await each(store.all('SELECT * FROM people WHERE account_id IS NOT NULL'), async (p) => {
            const slots = slotsAll(p.tg_id);
            if (p.synced_group === groupOf(p) && p.synced_slots === slots) return;
            const lostPaid = (p.synced_group === groupIds[5] || p.synced_group === premiumIds[5]) && tierOf(p) < 5;
            const lostPremium = !lostPaid && Object.values(premiumIds).includes(p.synced_group) && !isPaid(p);
            const lostSlots = p.synced_slots > slots;
            await sync(p.tg_id);
            if (lostPaid) await notify(p.tg_id, L(p)(`Безлимит закончился, ты снова на тире <b>${label(tierOf(p))}</b>. Продлить: /buy`, `Unlimited has ended, you are on tier <b>${label(tierOf(p), isEn(p))}</b> again. Renew: /buy`));
            else if (lostPremium) await notify(p.tg_id, L(p)('Платная подписка закончилась: премиум-модели закрыты. Продлить: /buy', 'The paid subscription has ended: the premium models are closed. Renew: /buy'));
            else if (lostSlots) await notify(p.tg_id, L(p)('Один из дополнительных запросов одновременно закончился: срок вышел или отлетел ключ. Продлить: /buy', 'One of the extra simultaneous requests has ended: its time is up or a key dropped. Renew: /buy'));
        });
    }

    return { prepare, store, admin, site, handle: (update, via = 'main') => exclusive(() => {
            current = bots[via] ? via : 'main';
            const from = (update.message ?? update.callback_query ?? update.pre_checkout_query)?.from;
            if (from && bots.reserve && store.kv.get(`via:${from.id}`) !== current) store.kv.set(`via:${from.id}`, current);
            return handleNow(update);
        }), tick: tickNow, groupIds, premiumIds, groupOf, health, markDead, names };
}

// ---- Telegram long polling -----------------------------------------------------------------------------------------------
// Telegram answers "Too Many Requests: retry after N" and means it: every call waits until that time has passed, and a rejected
// token stops the polling for a long while (hammering with a dead token is what gets a bot restricted).
export const telegram = (botToken, fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) => {
    let pausedUntil = 0;
    const chatFree = new Map(); // chat id -> when the next message may go
    return async (method, params = {}, timeoutMs = 20_000) => {
        const wait = pausedUntil - Date.now();
        if (wait > 0) await sleep(wait);
        // Telegram: about one message a second to one chat, 20 a minute to a group; faster ends in 429 and, for a bot that keeps at it, a ban.
        if (params.chat_id !== undefined && /^(send|edit|forward|copy)/.test(method)) {
            const gap = Number(params.chat_id) < 0 ? 3000 : 1100;
            const at = Math.max(Date.now(), chatFree.get(params.chat_id) ?? 0);
            chatFree.set(params.chat_id, at + gap);
            if (at > Date.now()) await sleep(at - Date.now());
        }
        const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), signal: AbortSignal.timeout(timeoutMs) });
        const data = await res.json().catch(() => ({}));
        if (!data.ok) {
            if (data.error_code === 429) pausedUntil = Date.now() + Math.min(Number(data.parameters?.retry_after) || 5, 300) * 1000 + 1000;
            const error = new Error(`telegram ${method}: ${data.description || res.status}`);
            error.code = data.error_code ?? res.status;
            throw error;
        }
        return data.result;
    };
};

const ALLOWED_UPDATES = ['message', 'callback_query', 'pre_checkout_query', 'my_chat_member', 'channel_post'];

async function main() {
    const config = configFromEnv();
    const hook = webhookFromEnv();
    const call = telegram(config.telegramToken);
    const reserveCall = config.reserveToken ? telegram(config.reserveToken) : null;
    const bot = createBot(config, { tg: call, tgReserve: reserveCall, restart: () => setTimeout(() => process.exit(0), 500) });
    await bot.prepare();
    const kv = bot.store.kv;
    setInterval(() => bot.tick().catch((error) => console.error(`tick: ${error.message}`)), 30_000);
    setInterval(() => bot.health().catch(() => {}), 120_000);
    const offsetKey = (via) => (via === 'reserve' || !reserveCall ? 'offset' : 'offset:main'); // the reserve keeps the key the single bot used before

    // One update, from polling or from the webhook: an update older than the offset is a repeat; a failing one (a network blip) is tried 3 times, then logged and skipped.
    const take = async (update, via = 'main') => {
        if (update.update_id < Number(kv.get(offsetKey(via)) ?? 0)) return;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
            try { await bot.handle(update, via); break; }
            catch (error) {
                console.error(`update ${update.update_id} (try ${attempt}): ${error.message}`);
                if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
            }
        }
        kv.set(offsetKey(via), update.update_id + 1);
    };

    const pollOf = (via, send) => async () => {
        const info = await send('getWebhookInfo').catch(() => ({}));
        if (info.url) await send('deleteWebhook'); // Telegram refuses getUpdates while a webhook is set
        let failures = 0;
        for (;;) {
            let updates;
            try {
                updates = await send('getUpdates', { offset: Number(kv.get(offsetKey(via)) ?? 0), timeout: 30, allowed_updates: ALLOWED_UPDATES }, 65_000);
            }
            catch (error) {
                console.error(`${via}: ${error.message}`);
                failures += 1;
                if (error.code === 401) bot.markDead(via);
                const wait = error.code === 401 || error.code === 404 ? 600_000 : Math.min(5000 * 2 ** (failures - 1), 60_000); // a rejected token will not heal in seconds
                await new Promise((resolve) => setTimeout(resolve, wait));
                continue;
            }
            failures = 0;
            for (const update of updates) await take(update, via);
        }
    };
    const poll = pollOf('main', call);
    if (reserveCall) void pollOf('reserve', reserveCall)().catch((error) => console.error(`reserve polling stopped: ${error.message}`)); // the reserve always polls: no second webhook address needed

    // One HTTP server for both: Telegram's webhook (it carries the secret header) and the website (everything else).
    const siteHandler = config.siteUrl ? siteListener(bot.site) : null;
    let queue = Promise.resolve();
    const hookHandler = hook ? webhookListener({ secret: hook.secret, onUpdate: (update) => { queue = queue.then(() => take(update)); } }) : null;
    const server = hookHandler || siteHandler ? createServer((req, res) => (hookHandler && req.headers['x-telegram-bot-api-secret-token'] !== undefined ? hookHandler(req, res) : siteHandler ? siteHandler(req, res) : res.writeHead(404).end())) : null;
    const closeServer = () => { if (!siteHandler) server?.close(); }; // the site keeps the port when the webhook is given up
    const port = hook?.port ?? Number(process.env.SITE_PORT || 8788);
    if (server) await new Promise((resolve, reject) => server.once('error', reject).listen(port, '0.0.0.0', resolve));
    if (!hook) {
        console.info(`keys bot is running (long polling${siteHandler ? `, site on :${port}` : ''})`);
        return poll();
    }
    // Webhook: the public address must reach this port before Telegram is told about it; if it does not, the bot polls instead.
    const register = () => call('setWebhook', { url: hook.url, secret_token: hook.secret, allowed_updates: ALLOWED_UPDATES, max_connections: 1 }); // one at a time keeps the order
    try {
        const probe = await fetch(hook.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': hook.secret }, body: '{"update_id":-1}', signal: AbortSignal.timeout(10_000) });
        if (probe.status !== 200) throw new Error(`the address answers ${probe.status}`);
        await register();
    }
    catch (error) {
        console.error(`webhook not used, long polling instead: ${error.message}`);
        closeServer();
        console.info('keys bot is running (long polling)');
        return poll();
    }
    console.info('keys bot is running (webhook)');
    // Every 5 minutes: the address is still the registered one; if Telegram keeps failing to deliver, go back to polling.
    const watch = setInterval(async () => {
        try {
            const info = await call('getWebhookInfo');
            if (info.url !== hook.url) return await register();
            if (info.pending_update_count > 0 && info.last_error_date * 1000 > Date.now() - 6 * 60_000) {
                console.error(`webhook fails (${info.last_error_message}), long polling instead`);
                clearInterval(watch);
                closeServer();
                await queue;
                await poll();
            }
        }
        catch (error) { console.error(`webhook check: ${error.message}`); }
    }, 5 * 60_000);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(error.message);
        process.exit(1);
    });
}
