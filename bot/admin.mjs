// Admin panel of the keys bot. It lives inside Telegram: /admin opens a menu of inline buttons for the owner and the admins the
// owner adds. People, tokens, tiers, bans, applications, payments, prices, limits, settings ("env"), broadcasts, the server and a
// log of everything an admin did. Settings changed here are stored in the bot's SQLite file and win over the env file; they
// apply at once, no restart. (The Telegram token, the server login and the model stay in the env file: they need a restart.)
const PAGE = 8;
const WEEK_DAYS = 7;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const clip = (text) => (text.length > 3900 ? `${text.slice(0, 3890)}\n…` : text);
const mask = (value) => (!value ? 'не задан' : value.length <= 8 ? '••••' : `${value.slice(0, 3)}…${value.slice(-3)} (${value.length} симв.)`);

/** "500", "5m", "2,5 млн", "1b" -> whole number, or null. */
export function parseTokens(text) {
    const match = /^(\d+(?:[.,]\d+)?)\s*(k|к|тыс|m|м|млн|b|б|млрд)?$/i.exec(String(text).trim());
    if (!match) return null;
    const unit = { k: 1e3, к: 1e3, тыс: 1e3, m: 1e6, м: 1e6, млн: 1e6, b: 1e9, б: 1e9, млрд: 1e9 }[(match[2] ?? '').toLowerCase()] ?? 1;
    const value = Math.round(Number(match[1].replace(',', '.')) * unit);
    return Number.isSafeInteger(value) ? value : null;
}

export function createAdmin(ctx) {
    const { pushModels, config, TIERS, PRODUCTS, store, api, tg, say, notify, log, now, DAY, esc, fmt, day, button, person, tierOf, slotsOf, label, promote, settle, queueTokens, flush, applyPayment, ensureAccount, groupIds, premiumIds, groupOf, describeProduct, refTiersOf, ownerId, restart, tickNow, keyName } = ctx;
    const startedAt = now();
    let sending = null; // the broadcast that is running, if any

    // ---- who is an admin -------------------------------------------------------------------------------------------------
    const adminIds = () => parse(store.kv.get('admins')) ?? [];
    const isAdmin = (id) => id === ownerId() || adminIds().includes(id);
    const audit = (admin, action, detail = '') => store.run('INSERT INTO audit (at, admin, action, detail) VALUES (?, ?, ?, ?)', now(), admin, action, String(detail).slice(0, 300));

    // ---- settings that can be changed from the panel ---------------------------------------------------------------------
    const whole = (text) => { const value = parseTokens(text); if (!value || value < 1) throw new Error('нужно целое число от 1'); return value; };
    const price = (text) => { const value = Number(String(text).replace(',', '.')); if (!Number.isFinite(value) || value <= 0) throw new Error('нужно положительное число'); return value; };
    const FIELDS = {};
    const field = (id, spec) => { FIELDS[id] = spec; };
    for (const [product, item] of Object.entries(PRODUCTS)) {
        field(`price_${product}_stars`, { title: `${item.title}: цена в ⭐`, optional: true, read: () => config.prices[product].stars, parse: whole, write: (value) => { config.prices[product].stars = value; } });
    }
    field('paid_days', { title: 'Срок платного доступа, дней', read: () => config.paidDays, parse: whole, write: (value) => { config.paidDays = value; } });
    field('max_people', { title: 'Максимум людей с ключами', read: () => config.maxPeople, parse: whole, write: (value) => { config.maxPeople = value; } });
    field('tier2_days', { title: 'Дней в боте до тира 2', read: () => config.tier2Days, parse: (text) => { if (!/^\d+$/.test(text.trim())) throw new Error('нужно целое число от 0'); return Number(text); }, write: (value) => { config.tier2Days = value; } });
    field('channels', {
        title: 'Каналы для тира 2', optional: true, read: () => (config.channels.length ? config.channels.join(', ') : null),
        parse: (text) => { const list = text.split(/[\s,]+/).filter(Boolean); if (!list.length || list.some((name) => !/^(@\w{4,}|-100\d+)$/.test(name))) throw new Error('нужны @каналы или id вида -100…, через запятую'); return list; },
        write: (value) => { config.channels = value ?? []; },
    });
    field('public_url', { title: 'Адрес API для людей (PUBLIC_API_URL)', read: () => config.publicApiUrl, parse: (text) => { if (!/^https?:\/\/\S+$/i.test(text.trim())) throw new Error('нужен адрес с http:// или https://'); return text.trim().replace(/\/+$/, ''); }, write: (value) => { config.publicApiUrl = value; } });
    field('system_prompt', {
        title: 'Системный промпт', optional: true, long: true, read: () => config.systemPrompt,
        parse: (text) => { if (text.length > 8000) throw new Error('не длиннее 8000 символов'); return text; }, write: (value) => { config.systemPrompt = value; }, after: () => pushPrompt(),
    });
    field('prompt_on', { title: 'Системный промпт включён', toggle: true, read: () => config.promptOn, write: (value) => { config.promptOn = value; }, after: () => pushPrompt() });
    field('ref_on', { title: 'Реферальная программа', toggle: true, read: () => config.refOn, write: (value) => { config.refOn = value; } });
    field('ref_inviter', { title: 'Рефералка: награда пригласившему, токенов', read: () => config.refInviter, parse: whole, write: (value) => { config.refInviter = value; } });
    field('ref_invited', { title: 'Рефералка: награда приглашённому, токенов', read: () => config.refInvited, parse: whole, write: (value) => { config.refInvited = value; } });
    field('ref_hours', { title: 'Рефералка: часов в группе и канале до награды', read: () => config.refHours, parse: (text) => { const value = Number(text.replace(',', '.')); if (!Number.isFinite(value) || value < 0 || value > 720) throw new Error('нужно число часов от 0 до 720'); return value; }, write: (value) => { config.refHours = value; } });
    field('ref_max', { title: 'Рефералка: максимум засчитанных друзей на человека', read: () => config.refMax, parse: whole, write: (value) => { config.refMax = value; } });
    field('extra_models', {
        title: 'Доп. модели (id как на сервере)', optional: true, read: () => (config.extraModels.length ? config.extraModels.join(', ') : null),
        parse: (text) => { const list = text.split(/[\s,]+/).filter(Boolean); if (!list.length || list.some((name) => !/^[\w.#:-]{1,100}$/.test(name))) throw new Error('нужны id моделей через запятую'); return list; },
        write: (value) => { config.extraModels = value ?? []; }, after: () => pushModels(),
    });
    // "name=tier" lists: from which tier a model is open (by public name) and from which tier a provider's records are used (by host of its endpoint)
    const tierMap = (id, title, hint) => field(id, {
        title, optional: true, read: () => (Object.keys(config[id === 'model_tiers' ? 'modelTiers' : 'providerTiers']).length ? Object.entries(config[id === 'model_tiers' ? 'modelTiers' : 'providerTiers']).map(([name, tier]) => `${name}=${tier}`).join(', ') : null),
        parse: (text) => {
            const entries = text.split(/[\s,]+/).filter(Boolean).map((item) => /^([^\s=,]{1,100})=([1-6])$/.exec(item));
            if (!entries.length || entries.includes(null)) throw new Error(`нужно ${hint}=тир через запятую, тир от 1 до 6`);
            return Object.fromEntries(entries.map(([, name, tier]) => [name, Number(tier)]));
        },
        write: (value) => { config[id === 'model_tiers' ? 'modelTiers' : 'providerTiers'] = value ?? {}; }, after: () => pushModels(),
    });
    tierMap('model_tiers', 'С какого тира открыта модель (имя=тир; не указана: 1, фронтир: 4)', 'имя модели');
    tierMap('provider_tiers', 'С какого тира в ход идёт провайдер (хост эндпоинта=тир; не указан: 1)', 'хост');
    field('frontier_models', {
        title: 'Фронтир-модели: только с тира 4 (id из списка доп. моделей)', optional: true, read: () => (config.frontierModels.length ? config.frontierModels.join(', ') : null),
        parse: (text) => { const list = text.split(/[\s,]+/).filter(Boolean); if (!list.length || list.some((name) => !/^[\w.#:-]{1,100}$/.test(name))) throw new Error('нужны id моделей через запятую'); return list; },
        write: (value) => { config.frontierModels = value ?? []; }, after: () => pushModels(),
    });
    field('claude_models', {
        title: 'Anthropic-модели (/messages, Claude Code): id записей провайдера claude', optional: true, read: () => (config.claudeModels.length ? config.claudeModels.join(', ') : null),
        parse: (text) => { const list = text.split(/[\s,]+/).filter(Boolean); if (!list.length || list.some((name) => !/^[\w.#:-]{1,100}$/.test(name))) throw new Error('нужны id моделей через запятую'); return list; },
        write: (value) => { config.claudeModels = value ?? []; }, after: () => pushModels(),
    });
    field('premium_models', {
        title: 'Премиум-модели: только платная подписка (id вида premium/имя; с «claude» в имени идут по /messages)', optional: true, read: () => (config.premiumModels.length ? config.premiumModels.join(', ') : null),
        parse: (text) => { const list = text.split(/[\s,]+/).filter(Boolean); if (!list.length || list.some((name) => !/^premium\/[\w.:-]{1,90}$/.test(name))) throw new Error('нужны id вида premium/имя через запятую'); return list; },
        write: (value) => { config.premiumModels = value ?? []; }, after: () => pushModels(),
    });
    field('premium_daily', { title: 'Премиум: токенов в день на человека и модель (0 = без лимита)', read: () => config.premiumDaily, parse: (text) => { if (!/^\d+$/.test(text.trim())) throw new Error('нужно целое число от 0'); return Number(text); }, write: (value) => { config.premiumDaily = value; }, after: () => pushModels() });
    field('ref_tiers', {
        title: 'Рефералка: досрочный тир (тир=друзей, до тира 4; пусто = нет)', optional: true, read: () => (Object.keys(config.refTiers).length ? Object.entries(config.refTiers).map(([tier, need]) => `${tier}=${need}`).join(', ') : null),
        parse: (text) => { try { return refTiersOf(text); } catch { throw new Error('нужно тир=друзей через запятую, тир от 2 до 4, например 2=1, 3=3, 4=6'); } },
        write: (value) => { config.refTiers = value ?? {}; },
    });
    field('signups', { title: 'Выдача новых ключей', toggle: true, read: () => config.signups, write: (value) => { config.signups = value; } });
    for (const [tier, spec] of Object.entries(TIERS)) {
        const tierField = (key, title, to = whole) => field(`t${tier}_${key}`, { title: `Тир ${tier}: ${title}`, optional: key === 'concurrent' && spec.concurrent === null, read: () => spec[key], parse: to, write: (value) => { spec[key] = value; }, after: key === 'concurrent' ? () => groupLimit(Number(tier)) : key === 'extra' ? () => pushModels() : undefined });
        if (spec.grant) tierField('grant', 'награда при получении, токенов');
        if (spec.checkin) tierField('checkin', 'токенов за чекин в день');
        if (spec.weekly) tierField('weekly', 'токенов на неделю');
        if (spec.extra) tierField('extra', 'токенов в день на доп. модели');
        tierField('concurrent', 'запросов одновременно');
    }

    const saved = () => parse(store.kv.get('settings')) ?? {};
    /** Puts the saved settings over the env values. Called once when the bot starts. */
    function applySaved() {
        for (const [id, value] of Object.entries(saved())) {
            try { FIELDS[id]?.write(value); } catch (error) { log.warn?.(`setting ${id}: ${error.message}`); }
        }
    }
    /** Puts the system prompt (when it is on) on every tier group of the server; only groups that differ are touched. */
    async function pushPrompt() {
        const want = config.promptOn && config.systemPrompt ? config.systemPrompt.trim() : null;
        const groups = (await api('GET', '/groups')).groups;
        for (const [tier, id] of Object.entries(groupIds)) {
            if (Number(tier) === 6) continue; // the top tier carries no promo prompt
            for (const target of [id, premiumIds[tier]]) {
                const group = groups.find((item) => item.id === target);
                if (group && (group.systemPrompt ?? null) !== want) await api('PATCH', `/groups/${target}`, { systemPrompt: want });
            }
        }
    }
    async function groupLimit(tier) {
        for (const id of [groupIds[tier], premiumIds[tier]]) if (id) await api('PATCH', `/groups/${id}`, { limits: { concurrent: TIERS[tier].concurrent } });
    }
    async function change(adminId, id, value) {
        FIELDS[id].write(value);
        store.kv.set('settings', JSON.stringify({ ...saved(), [id]: value }));
        audit(adminId, `set ${id}`, FIELDS[id].secret || FIELDS[id].long ? '(hidden)' : JSON.stringify(value));
        await FIELDS[id].after?.();
    }
    const shown = (spec) => { const value = spec.read(); return value === null || value === undefined ? 'не задано' : spec.long ? `${value.length} симв.` : spec.secret ? mask(value) : typeof value === 'boolean' ? (value ? 'включено' : 'выключено') : typeof value === 'number' ? fmt(value) : esc(String(value)); };

    // ---- people lists ----------------------------------------------------------------------------------------------------
    const FILTERS = {
        all: ['Все', () => true],
        acct: ['С ключом', (p) => Boolean(p.account_id)],
        paid: ['💎 Платные', (p) => p.paid_until > now()],
        ban: ['🚫 Баны', (p) => p.banned],
        new: ['🆕 за 24 ч', (p) => p.first_seen > now() - DAY],
        t5: ['Т5', (p) => tierOf(p) === 5], t6: ['Т6', (p) => tierOf(p) === 6],
        t1: ['Т1', (p) => tierOf(p) === 1], t2: ['Т2', (p) => tierOf(p) === 2], t3: ['Т3', (p) => tierOf(p) === 3], t4: ['Т4', (p) => tierOf(p) === 4],
    };
    const people = (filter) => store.all('SELECT * FROM people ORDER BY first_seen DESC').filter(FILTERS[filter]?.[1] ?? FILTERS.all[1]);
    const nameOf = (p) => esc(p.name || p.username || p.tg_id);
    const who = (id) => { const found = person(id); return found ? nameOf(found) : id; };
    const back = (to = 'home', text = '⬅️ Меню') => [button(text, `adm:${to}`)];

    function home() {
        const total = store.one('SELECT COUNT(*) AS n FROM people').n;
        const pending = store.one("SELECT COUNT(*) AS n FROM applications WHERE status = 'pending'").n;
        const pay = store.one("SELECT COUNT(*) AS n FROM payments WHERE status = 'pending' AND created > ?", now() - 3 * 3600_000).n;
        const text = [`🛠 <b>Админ-панель</b>`, `Людей: ${total} · заявок ждёт: ${pending} · счетов в ожидании: ${pay}`, `Выдача новых ключей: ${config.signups ? 'открыта' : '<b>закрыта</b>'}`].join('\n');
        const rows = [
            [button('👥 Пользователи', 'adm:users:all:0'), button('🔎 Найти', 'adm:find')],
            [button(`📝 Заявки${pending ? ` (${pending})` : ''}`, 'adm:apps'), button('💰 Платежи', 'adm:pays')],
            [button('📊 Статистика', 'adm:stats'), button('⚙️ Тиры и лимиты', 'adm:tiers')],
            [button('💵 Цены и оплата', 'adm:prices'), button('🔐 Настройки / ENV', 'adm:env')],
            [button('📣 Рассылка', 'adm:bc'), button('🛠 Сервер', 'adm:server')],
            [button('🧠 Системный промпт', 'adm:prompt'), button('🤝 Рефералка', 'adm:ref')],
            [button('🧾 Журнал', 'adm:log')],
            ...(ownerOnly ? [[button('👑 Админы', 'adm:admins')]] : []),
        ];
        return { text, rows };
    }
    let ownerOnly = false; // set per request: the Admins button is the owner's

    function usersScreen(filter, page) {
        const list = people(filter);
        const pages = Math.max(1, Math.ceil(list.length / PAGE));
        const at = Math.min(Math.max(0, page), pages - 1);
        const chips = Object.entries(FILTERS).map(([key, [title]]) => button(key === filter ? `• ${title}` : title, `adm:users:${key}:0`));
        const rows = [];
        for (let i = 0; i < chips.length; i += 4) rows.push(chips.slice(i, i + 4));
        for (const p of list.slice(at * PAGE, at * PAGE + PAGE)) rows.push([button(`${p.banned ? '🚫 ' : ''}${p.name || p.username || p.tg_id} · Т${tierOf(p)}${p.paid_until > now() ? ' 💎' : ''}${p.username ? ` · @${p.username}` : ''}`.slice(0, 60), `adm:u:${p.tg_id}`)]);
        const nav = [];
        if (at > 0) nav.push(button('◀️', `adm:users:${filter}:${at - 1}`));
        nav.push(button(`${at + 1}/${pages}`, 'adm:noop'));
        if (at < pages - 1) nav.push(button('▶️', `adm:users:${filter}:${at + 1}`));
        rows.push(nav, back());
        return { text: `👥 <b>Пользователи</b>: ${FILTERS[filter]?.[0] ?? 'Все'} — ${list.length}`, rows };
    }

    async function card(tgId) {
        const p = person(tgId);
        if (!p) return { text: 'Такого человека нет.', rows: [back('users:all:0', '⬅️ К списку')] };
        let usage = null;
        let keys = [];
        if (p.account_id) {
            usage = await api('GET', `/users/${p.account_id}/usage`).catch(() => null);
            keys = (await api('GET', `/users/${p.account_id}/api-keys`).catch(() => ({ keys: [] }))).keys.filter((item) => item.name === keyName);
        }
        const tier = tierOf(p);
        const slots = slotsOf(tgId);
        const apps = store.one('SELECT COUNT(*) AS n FROM applications WHERE tg_id = ?', tgId).n;
        const invitedCount = store.one('SELECT COUNT(*) AS n FROM people WHERE referrer = ?', tgId).n;
        const paid = store.all("SELECT product, provider, amount FROM payments WHERE tg_id = ? AND status = 'paid'", tgId);
        const text = [
            `${p.banned ? '🚫 ' : '👤 '}<b>${nameOf(p)}</b>${p.username ? ` @${esc(p.username)}` : ''}`,
            `id <code>${p.tg_id}</code> · аккаунт на сервере: ${p.account_id ?? 'нет'}`,
            `Тир: <b>${label(tier)}</b> (заработанный: ${p.base_tier})`,
            p.paid_until > now() ? `Безлимит до ${day(p.paid_until)}` : p.paid_until ? `Безлимит закончился ${day(p.paid_until)}` : null,
            usage ? `Баланс: <b>${fmt(usage.balance)}</b> · сегодня ${fmt(usage.tokens)} токенов, запросов ${usage.requests}` : 'Баланс: —',
            p.pending_add || p.pending_set !== null ? `В очереди на зачисление: ${p.pending_set !== null ? `= ${fmt(p.pending_set)} ` : ''}${p.pending_add ? `+${fmt(p.pending_add)}` : ''}` : null,
            `Запросов одновременно: ${TIERS[tier].concurrent === null ? 'без ограничений' : TIERS[tier].concurrent + slots}${slots ? ` (докуплено ${slots})` : ''}`,
            `Ключ: ${keys.length ? `<code>${esc(keys[0].preview)}</code>` : 'не выдан'} · чекин: ${p.last_checkin ?? '—'}`,
            `В боте с ${day(p.first_seen)} · заявок ${apps} · оплат ${paid.length}`,
            p.referrer ? `Пригласил: ${who(p.referrer)} (<code>${p.referrer}</code>) · награда: ${p.ref_status}` : null,
            invitedCount ? `Пригласил друзей: ${invitedCount}` : null,
        ].filter(Boolean).join('\n');
        const id = p.tg_id;
        const rows = [
            [button('➕ Токены', `adm:bal:${id}:add`), button('➖ Токены', `adm:bal:${id}:sub`), button('= Баланс', `adm:bal:${id}:set`)],
            [button('⬆️ Сменить тир', `adm:tiermenu:${id}`), button('✅ Сбросить чекин', `adm:cin:${id}`)],
            [button('💎 +7 дн', `adm:paid:${id}:7`), button('💎 +30 дн', `adm:paid:${id}:30`), button('💎 +90 дн', `adm:paid:${id}:90`), button('💎 снять', `adm:paid:${id}:off`)],
            [button('🔌 Слот +1', `adm:slot:${id}:1`), button('🔌 Слот −1', `adm:slot:${id}:-1`)],
            [button('🔑 Сбросить ключ', `adm:rkey:${id}`), button('✉️ Написать', `adm:msg:${id}`)],
            [p.banned ? button('✅ Разбанить', `adm:ban:${id}:0`) : button('🚫 Забанить', `adm:ban:${id}:1`), button('🗑 Удалить аккаунт', `adm:del:${id}`)],
            [button('🔄 Обновить', `adm:u:${id}`), button('⬅️ К списку', 'adm:users:all:0')],
        ];
        return { text, rows };
    }

    // ---- statistics ------------------------------------------------------------------------------------------------------
    async function statsScreen() {
        const all = store.all('SELECT * FROM people');
        const byTier = [1, 2, 3, 4, 5, 6].map((tier) => `Т${tier}: ${all.filter((p) => p.account_id && tierOf(p) === tier).length}`).join(' · ');
        const sum = (provider) => store.all("SELECT amount FROM payments WHERE status = 'paid' AND provider = ?", provider).reduce((total, row) => total + Number(row.amount), 0);
        const paidCount = store.one("SELECT COUNT(*) AS n FROM payments WHERE status = 'paid'").n;
        const day1 = all.filter((p) => p.first_seen > now() - DAY).length;
        const day7 = all.filter((p) => p.first_seen > now() - 7 * DAY).length;
        const queued = all.filter((p) => p.pending_add > 0 || p.pending_set !== null).length;
        const server = await api('GET', '/status').catch(() => null);
        const text = [
            '📊 <b>Статистика</b>',
            `Людей: ${all.length} · с ключом: ${all.filter((p) => p.account_id).length} · забанено: ${all.filter((p) => p.banned).length}`,
            `По тирам (с ключом): ${byTier}`,
            `Платный безлимит сейчас: ${all.filter((p) => p.paid_until > now()).length}`,
            `Новых за сутки: ${day1} · за неделю: ${day7}`,
            `Оплат: ${paidCount} · получено ${fmt(sum('stars'))} ⭐ · ${fmt(sum('cispay'))} ₽`,
            `Заявок: ждёт ${store.one("SELECT COUNT(*) AS n FROM applications WHERE status = 'pending'").n}, одобрено ${store.one("SELECT COUNT(*) AS n FROM applications WHERE status = 'approved'").n}, отклонено ${store.one("SELECT COUNT(*) AS n FROM applications WHERE status = 'rejected'").n}`,
            `Зачислений в очереди: ${queued}`,
            `Сервер YABCCF: ${server ? (server.enabled ? 'на связи, Production включён' : 'на связи, Production ВЫКЛЮЧЕН') : '<b>не отвечает</b>'}`,
            `Бот работает: ${Math.floor((now() - startedAt) / 60_000)} мин с последнего запуска`,
        ].join('\n');
        return { text, rows: [[button('🔄 Обновить', 'adm:stats'), ...back()]] };
    }

    // ---- applications and payments ---------------------------------------------------------------------------------------
    function appsScreen() {
        const list = store.all("SELECT * FROM applications WHERE status = 'pending' ORDER BY id LIMIT 6");
        const lines = list.map((app) => {
            const p = person(app.tg_id);
            const answers = (parse(app.answers) ?? []).map((answer) => esc(String(answer).slice(0, 160))).join(' | ');
            return `№${app.id} · тир ${app.tier} · ${nameOf(p)} (id ${app.tg_id})\n${answers}`;
        });
        const rows = list.map((app) => [button(`✅ №${app.id}`, `app:ok:${app.id}`), button(`❌ №${app.id}`, `app:no:${app.id}`), button('👤', `adm:u:${app.tg_id}`)]);
        rows.push(back());
        return { text: list.length ? `📝 <b>Заявки на рассмотрении</b>\n\n${lines.join('\n\n')}\n\nСелфи к заявке приходит владельцу отдельным сообщением в момент подачи.` : '📝 Заявок на рассмотрении нет.', rows };
    }

    function paysScreen() {
        const list = store.all('SELECT * FROM payments ORDER BY id DESC LIMIT 10');
        const lines = list.map((pay) => `№${pay.id} · ${pay.status} · ${esc(describeProduct(pay.product))} · ${pay.amount} ${pay.provider === 'cispay' ? '₽' : '⭐'} · id ${pay.tg_id} · ${day(pay.created)}`);
        const rows = list.filter((pay) => pay.status === 'pending').map((pay) => [button(`Засчитать №${pay.id}`, `adm:payok:${pay.id}`), button(`Отменить №${pay.id}`, `adm:paycancel:${pay.id}`)]);
        rows.push(back());
        return { text: list.length ? `💰 <b>Последние платежи</b>\n\n${lines.join('\n')}\n\n«Засчитать» включает доступ без проверки оплаты: только если деньги точно пришли.` : '💰 Платежей пока нет.', rows };
    }

    // ---- tiers, prices, env ----------------------------------------------------------------------------------------------
    function tiersScreen() {
        const lines = [];
        const rows = [];
        for (const [tier, spec] of Object.entries(TIERS)) {
            const parts = [spec.grant ? `награда ${fmt(spec.grant)}` : null, spec.checkin ? `чекин ${fmt(spec.checkin)}/день` : null, spec.weekly ? `${fmt(spec.weekly)}/неделя` : null, spec.extra && config.extraModels.length ? `доп. модели ${fmt(spec.extra)}/день` : null, spec.unlimited ? 'без лимита токенов' : null, `одновременно ${spec.concurrent ?? 'без ограничений'}`].filter(Boolean);
            lines.push(`<b>${tier} · ${esc(spec.name)}</b>: ${parts.join(', ')}`);
            const mine = Object.keys(FIELDS).filter((id) => id.startsWith(`t${tier}_`));
            rows.push(mine.map((id) => button(`Т${tier} ${id.split('_')[1] === 'grant' ? 'награда' : id.split('_')[1] === 'checkin' ? 'чекин' : id.split('_')[1] === 'weekly' ? 'неделя' : id.split('_')[1] === 'extra' ? 'доп. модели' : 'потоки'}`, `adm:set:${id}`)));
        }
        rows.push([button(`Дней до тира 2: ${config.tier2Days}`, 'adm:set:tier2_days'), button(`Обязательные каналы (${config.channels.length})`, 'adm:set:channels')], [button(`Доп. модели (${config.extraModels.length})`, 'adm:set:extra_models'), button(`Фронтир, тир 4+ (${config.frontierModels.length})`, 'adm:set:frontier_models')], [button(`Anthropic-модели (${config.claudeModels.length})`, 'adm:set:claude_models')], [button(`Премиум-модели (${config.premiumModels.length})`, 'adm:set:premium_models'), button(`Премиум: квота ${fmt(config.premiumDaily)}/день`, 'adm:set:premium_daily')]);
        rows.push(back());
        return { text: `⚙️ <b>Тиры и лимиты</b>\n\n${lines.join('\n')}\n\nИзменение «потоков» сразу уходит в группу на сервере. Награды и чекины действуют на следующие выдачи, у тех, кто уже получил, ничего не меняется.`, rows };
    }

    function pricesScreen() {
        const ids = Object.keys(FIELDS).filter((id) => id.startsWith('price_'));
        const lines = ids.map((id) => `${FIELDS[id].title}: <b>${shown(FIELDS[id])}</b>`);
        const rows = ids.map((id) => [button(`✏️ ${FIELDS[id].title}`, `adm:set:${id}`)]);
        rows.push([button(`✏️ ${FIELDS.paid_days.title}: ${config.paidDays}`, 'adm:set:paid_days')], back());
        return { text: `💵 <b>Цены и оплата</b>\n\n${lines.join('\n')}\nСрок: ${config.paidDays} дн.\n\nТовар без цены не продаётся. «-» вместо числа убирает цену.  Цифровые товары Telegram разрешает продавать только за Stars.`, rows };
    }

    function envScreen() {
        const overridden = new Set(Object.keys(saved()));
        const fixed = [
            ['TELEGRAM_BOT_TOKEN', mask(config.telegramToken)], ['YABCCF_URL', esc(config.serverUrl)], ['YABCCF_ADMIN_USER', esc(config.adminUser)], ['YABCCF_ADMIN_PASS', mask(config.adminPassword)],
            ['MODEL_PROVIDER', esc(config.provider)], ['MODEL_ID', esc(config.modelId)], ['OWNER_ID', ownerId() ?? 'не задан'], ['STATE_DB', esc(config.stateDb)],
        ];
        const live = [
            ['PUBLIC_API_URL', 'public_url'], ['PAID_DAYS', 'paid_days'], ['MAX_PEOPLE', 'max_people'], ['TIER2_DAYS', 'tier2_days'], ['REQUIRED_CHANNELS', 'channels'],
            ['PRICE_STARS', 'price_unlimited_stars'], ['SLOT_PRICE_STARS', 'price_slot_stars'], ['SIGNUPS (открыта выдача)', 'signups'],
        ];
        const text = [
            '🔐 <b>Настройки и ENV</b>',
            '', '<b>Из env-файла (меняются только там, нужен перезапуск):</b>',
            ...fixed.map(([name, value]) => `<code>${name}</code> = ${value}`),
            '', '<b>Меняются здесь и сразу (✏️ = значение из панели, перекрывает env):</b>',
            ...live.map(([name, id]) => `${overridden.has(id) ? '✏️ ' : ''}<code>${name}</code> = ${shown(FIELDS[id])}`),
        ].join('\n');
        const rows = [];
        for (let i = 0; i < live.length; i += 2) rows.push(live.slice(i, i + 2).map(([name, id]) => button(`✏️ ${name.split(' ')[0]}`, `adm:set:${id}`)));
        rows.push([button('Сбросить все правки панели', 'adm:envreset')], back());
        return { text, rows };
    }

    async function serverScreen() {
        const status = await api('GET', '/status').catch(() => null);
        const groups = status ? (await api('GET', '/groups').catch(() => ({ groups: [] }))).groups : [];
        const queued = store.one('SELECT COUNT(*) AS n FROM people WHERE pending_add > 0 OR pending_set IS NOT NULL').n;
        const unsynced = store.all('SELECT * FROM people WHERE account_id IS NOT NULL').filter((p) => p.synced_group !== groupOf(p) || p.synced_slots !== slotsOf(p.tg_id)).length;
        const text = [
            '🛠 <b>Сервер</b>',
            status ? `YABCCF: на связи (${esc(config.serverUrl)}), Production ${status.enabled ? 'включён' : '<b>ВЫКЛЮЧЕН</b>'}` : `YABCCF: <b>не отвечает</b> (${esc(config.serverUrl)})`,
            `Модель: ${esc(config.provider)}/${esc(config.modelId)}`,
            ...groups.filter((group) => [...Object.values(groupIds), ...Object.values(premiumIds)].includes(group.id)).map((group) => `• ${esc(group.name)}: одновременно ${group.limits?.concurrent ?? '∞'}${group.limits?.useBalance ? ', со списанием баланса' : ', без лимита токенов'}`),
            `Зачислений в очереди: ${queued} · людей с неверной группой: ${unsynced}`,
        ].join('\n');
        return { text, rows: [[button('🔄 Прогнать тик сейчас', 'adm:tick'), button('♻️ Перепроверить группы', 'adm:resync')], [button('🔁 Перезапустить бота', 'adm:restart')], back()] };
    }

    function promptScreen() {
        const text = config.systemPrompt;
        const body = text ? `<pre>${esc(text.length > 1500 ? `${text.slice(0, 1500)}…` : text)}</pre>` : 'Промпта нет.';
        return {
            text: `🧠 <b>Системный промпт</b> для всех, кто пользуется ключами бота\nСтатус: <b>${config.promptOn && text ? 'включён' : 'выключен'}</b>${text ? ` · ${text.length} симв.` : ''}\n\n${body}\n\nОн добавляется после инструкций самого клиента, у админских ключей сервера его нет. Хранится только в базе бота, в репозиторий не попадает.`,
            rows: [[button('✏️ Изменить', 'adm:set:system_prompt'), button(config.promptOn ? '⏸ Выключить' : '▶️ Включить', 'adm:set:prompt_on')], ...(text ? [[button('🗑 Убрать совсем', 'adm:promptdel')]] : []), back()],
        };
    }

    function refScreen() {
        const count = (status) => store.one('SELECT COUNT(*) AS n FROM people WHERE ref_status = ?', status).n;
        const top = store.all("SELECT referrer, COUNT(*) AS n FROM people WHERE ref_status IN ('paid', 'capped') GROUP BY referrer ORDER BY n DESC LIMIT 5");
        const text = [
            `🤝 <b>Рефералка</b>: ${config.refOn ? 'включена' : '<b>выключена</b>'}`,
            `Награда: пригласившему <b>${fmt(config.refInviter)}</b>, приглашённому <b>${fmt(config.refInvited)}</b> токенов`,
            `Условие: ${config.refHours} ч в ${config.channels.length ? 'группе и канале' : 'боте (каналы тира 2 не заданы, членство не проверяется)'} и хотя бы один запрос. Максимум ${config.refMax} друзей на человека.`,
            `Ждут условий: ${count('pending')} · засчитано: ${count('paid')} · сверх лимита: ${count('capped')} · отменено: ${count('void')} · истекло: ${count('expired')}`,
            top.length ? `Топ: ${top.map((row) => `${who(row.referrer)} — ${row.n}`).join(', ')}` : null,
        ].filter(Boolean).join('\n');
        return {
            text,
            rows: [
                [button(config.refOn ? '⏸ Выключить' : '▶️ Включить', 'adm:set:ref_on')],
                [button(`Пригласившему: ${fmt(config.refInviter)}`, 'adm:set:ref_inviter'), button(`Приглашённому: ${fmt(config.refInvited)}`, 'adm:set:ref_invited')],
                [button(`Часов: ${config.refHours}`, 'adm:set:ref_hours'), button(`Лимит друзей: ${config.refMax}`, 'adm:set:ref_max')],
                [button(`Досрочный тир: ${Object.entries(config.refTiers).map(([tier, need]) => `${need}→${tier}`).join(' ') || 'нет'}`, 'adm:set:ref_tiers')],
                back(),
            ],
        };
    }

    function logScreen() {
        const rows = store.all('SELECT * FROM audit ORDER BY id DESC LIMIT 15');
        const text = rows.length ? rows.map((row) => `${new Date(row.at).toISOString().slice(5, 16).replace('T', ' ')} · ${row.admin} · ${esc(row.action)} ${esc(row.detail)}`).join('\n') : 'Журнал пуст.';
        return { text: `🧾 <b>Журнал действий</b> (UTC)\n\n${text}`, rows: [back()] };
    }

    function adminsScreen() {
        const list = adminIds();
        return {
            text: `👑 <b>Админы</b>\nВладелец: <code>${ownerId()}</code>\n${list.length ? list.map((id) => `• <code>${id}</code>`).join('\n') : 'Других админов нет.'}\n\nАдмин видит всю панель и решает заявки, но не добавляет админов.`,
            rows: [...list.map((id) => [button(`Убрать ${id}`, `adm:rmadmin:${id}`)]), [button('➕ Добавить админа', 'adm:addadmin')], back()],
        };
    }

    function bcScreen() {
        const rows = Object.entries(FILTERS).map(([key, [title]]) => button(`${title} (${people(key).filter((p) => !p.banned).length})`, `adm:bcf:${key}`));
        const grid = [];
        for (let i = 0; i < rows.length; i += 3) grid.push(rows.slice(i, i + 3));
        grid.push(back());
        return { text: `📣 <b>Рассылка</b>\nВыбери, кому отправить. Забаненные не получают. Отправка идёт в фоне, около 20 сообщений в секунду.${sending ? '\n\n<b>Сейчас уже идёт другая рассылка.</b>' : ''}`, rows: grid };
    }

    // ---- actions ---------------------------------------------------------------------------------------------------------
    async function setBalance(adminId, tgId, op, amount) {
        const p = person(tgId);
        if (!p?.account_id) throw new Error('у человека ещё нет аккаунта на сервере');
        if (op === 'sub') await api('POST', `/users/${p.account_id}/balance`, { add: -amount });
        else {
            queueTokens(tgId, op === 'set' ? { set: amount } : { add: amount }); // stays queued until the server took it
            await flush(tgId);
        }
        audit(adminId, `balance ${op}`, `${tgId} ${amount}`);
    }

    async function changeTier(adminId, tgId, tier) {
        const p = person(tgId);
        await ensureAccount(p);
        if (tier > p.base_tier) promote(tgId, tier);
        else store.run('UPDATE people SET base_tier = ? WHERE tg_id = ?', tier, tgId);
        audit(adminId, 'tier', `${tgId} ${p.base_tier} -> ${tier}`);
        await settle(tgId);
    }

    async function ban(adminId, tgId, on) {
        const p = person(tgId);
        store.run('UPDATE people SET banned = ? WHERE tg_id = ?', on ? 1 : 0, tgId);
        if (p.account_id) await api('PATCH', `/users/${p.account_id}`, { active: !on && !p.unsub });
        audit(adminId, on ? 'ban' : 'unban', tgId);
        await notify(tgId, on ? 'Доступ к боту и ключу закрыт администратором.' : 'Доступ снова открыт.');
    }

    async function removeAccount(adminId, tgId) {
        const p = person(tgId);
        if (p.account_id) await api('DELETE', `/users/${p.account_id}`);
        store.run('UPDATE people SET account_id = NULL, synced_group = NULL, synced_slots = 0, base_tier = 0, paid_until = NULL, pending_add = 0, pending_set = NULL, weekly_next = NULL, last_checkin = NULL WHERE tg_id = ?', tgId);
        store.run('DELETE FROM slots WHERE tg_id = ?', tgId);
        audit(adminId, 'delete account', tgId);
    }

    function startBroadcast(adminId, filter, text) {
        if (sending) return null;
        const ids = people(filter).filter((p) => !p.banned).map((p) => p.tg_id);
        sending = (async () => {
            let ok = 0;
            let failed = 0;
            for (const id of ids) {
                for (let attempt = 0; attempt < 2; attempt++) {
                    try { await tg('sendMessage', { chat_id: id, text, parse_mode: 'HTML', disable_web_page_preview: true }); ok += 1; break; }
                    catch (error) {
                        const wait = Number(/retry after (\d+)/i.exec(error.message)?.[1]);
                        if (wait && attempt === 0) { await sleep(wait * 1000); continue; }
                        failed += 1;
                        break;
                    }
                }
                await sleep(config.broadcastDelayMs);
            }
            audit(adminId, 'broadcast done', `${FILTERS[filter][0]}: ${ok} ok, ${failed} failed`);
            await notify(adminId, `📣 Рассылка закончена: доставлено ${ok}, не доставлено ${failed} (заблокировали бота или удалили чат).`);
        })().catch((error) => log.error?.(`broadcast: ${error.message}`)).finally(() => { sending = null; });
        return ids.length;
    }

    // ---- showing a screen ------------------------------------------------------------------------------------------------
    async function show(chat, query, screen) {
        const text = clip(screen.text);
        if (query?.message) {
            try { return await tg('editMessageText', { chat_id: chat, message_id: query.message.message_id, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: screen.rows } }); }
            catch (error) { if (/not modified/i.test(error.message)) return; }
        }
        return say(chat, text, screen.rows);
    }
    const open = (chat, query) => { ownerOnly = chat === ownerId(); return show(chat, query, home()); };
    const setAwait = (id, value) => (value ? store.kv.set(`await:${id}`, JSON.stringify(value)) : store.run('DELETE FROM kv WHERE key = ?', `await:${id}`));
    const awaiting = (id) => parse(store.kv.get(`await:${id}`));
    const ask = (chat, value, text) => { setAwait(chat, value); return say(chat, `${text}\n\n/cancel — отмена`); };

    const SETTING_HELP = (spec) => `${spec.title}\nСейчас: <b>${shown(spec)}</b>\n${spec.optional ? 'Пришли новое значение, или «-», чтобы убрать.' : 'Пришли новое значение.'}${spec.secret ? '\nСообщение с токеном я удалю.' : ''}`;

    /** A button press of an admin. `query.data` is "adm:<action>:<args>". */
    async function callback(query) {
        const adminId = query.from.id;
        const [, action, a, b] = query.data.split(':');
        ownerOnly = adminId === ownerId();
        const to = (screen) => show(adminId, query, screen);
        const id = Number(a);
        switch (action) {
            case 'noop': return;
            case 'home': return to(home());
            case 'users': return to(usersScreen(a in FILTERS ? a : 'all', Number(b) || 0));
            case 'u': return to(await card(id));
            case 'stats': return to(await statsScreen());
            case 'apps': return to(appsScreen());
            case 'pays': return to(paysScreen());
            case 'tiers': return to(tiersScreen());
            case 'prices': return to(pricesScreen());
            case 'env': return to(envScreen());
            case 'server': return to(await serverScreen());
            case 'log': return to(logScreen());
            case 'prompt': return to(promptScreen());
            case 'ref': return to(refScreen());
            case 'promptdel': await change(adminId, 'system_prompt', null); return to(promptScreen());
            case 'bc': return to(bcScreen());
            case 'find': return ask(adminId, { kind: 'find' }, '🔎 Пришли id, @username или кусок имени.');
            case 'admins': if (adminId !== ownerId()) return; return to(adminsScreen());
            case 'addadmin': if (adminId !== ownerId()) return; return ask(adminId, { kind: 'addadmin' }, 'Пришли числовой Telegram id нового админа (он должен хоть раз написать боту).');
            case 'rmadmin': {
                if (adminId !== ownerId()) return;
                store.kv.set('admins', JSON.stringify(adminIds().filter((value) => value !== id)));
                audit(adminId, 'remove admin', id);
                return to(adminsScreen());
            }
            case 'bal': return ask(adminId, { kind: 'bal', id, op: b }, `Сколько токенов ${b === 'add' ? 'добавить' : b === 'sub' ? 'списать' : 'поставить балансом'}? Например 5m, 500k, 2,5 млн, 1b.`);
            case 'msg': return ask(adminId, { kind: 'msg', id }, '✉️ Пришли текст сообщения человеку (HTML разрешён).');
            case 'set': {
                const spec = FIELDS[a];
                if (!spec) return;
                if (spec.toggle) {
                    await change(adminId, a, !spec.read());
                    return to(a === 'signups' ? home() : a === 'prompt_on' ? promptScreen() : a === 'ref_on' ? refScreen() : envScreen());
                }
                return ask(adminId, { kind: 'set', field: a }, SETTING_HELP(spec));
            }
            case 'tiermenu': return to({ text: 'На какой тир поставить? Вверх человек получает награду тира, вниз — просто меняется тир. Безлимит выдаётся отдельно кнопкой 💎.', rows: [[1, 2, 3, 4].map((tier) => button(`Тир ${tier}`, `adm:tier:${id}:${tier}`)), ...(ownerOnly ? [[button('Тир 6 · Безлимитище', `adm:tier:${id}:6`)]] : []), [button('⬅️ Назад', `adm:u:${id}`)]] });
            case 'tier': if (Number(b) === 6 && adminId !== ownerId()) return; await changeTier(adminId, id, Number(b)); return to(await card(id));
            case 'cin': store.run('UPDATE people SET last_checkin = NULL WHERE tg_id = ?', id); audit(adminId, 'reset checkin', id); return to(await card(id));
            case 'paid': {
                const p = person(id);
                if (b === 'off') store.run('UPDATE people SET paid_until = NULL WHERE tg_id = ?', id);
                else { await ensureAccount(p); store.run('UPDATE people SET paid_until = ? WHERE tg_id = ?', Math.max(p.paid_until ?? 0, now()) + Number(b) * DAY, id); }
                audit(adminId, 'paid', `${id} ${b}`);
                await settle(id);
                return to(await card(id));
            }
            case 'slot': {
                if (Number(b) > 0) { await ensureAccount(person(id)); store.run('INSERT INTO slots (tg_id, until) VALUES (?, ?)', id, now() + config.paidDays * DAY); }
                else store.run('DELETE FROM slots WHERE id = (SELECT id FROM slots WHERE tg_id = ? AND until > ? ORDER BY until DESC LIMIT 1)', id, now());
                audit(adminId, 'slot', `${id} ${b}`);
                await settle(id);
                return to(await card(id));
            }
            case 'rkey': {
                const p = person(id);
                if (p.account_id) for (const key of (await api('GET', `/users/${p.account_id}/api-keys`)).keys.filter((item) => item.name === keyName)) await api('DELETE', `/users/${p.account_id}/api-keys/${key.id}`);
                audit(adminId, 'reset key', id);
                await notify(id, 'Твой ключ отозван администратором. Новый: /key');
                return to(await card(id));
            }
            case 'ban': await ban(adminId, id, b === '1'); return to(await card(id));
            case 'del': return to({ text: `🗑 Удалить аккаунт и ключи человека <code>${id}</code> на сервере и сбросить его тир? Он сможет начать заново с /key.`, rows: [[button('Да, удалить', `adm:delok:${id}`), button('Нет', `adm:u:${id}`)]] });
            case 'delok': await removeAccount(adminId, id); return to(await card(id));
            case 'payok': await applyPayment(id, null); audit(adminId, 'payment accepted by hand', id); return to(paysScreen());
            case 'paycancel': store.run("UPDATE payments SET status = 'cancelled' WHERE id = ? AND status = 'pending'", id); audit(adminId, 'payment cancelled', id); return to(paysScreen());
            case 'tick': await tickNow(); audit(adminId, 'tick', ''); return to(await serverScreen());
            case 'resync': store.run('UPDATE people SET synced_group = NULL, synced_slots = -1 WHERE account_id IS NOT NULL'); await tickNow(); audit(adminId, 'resync', ''); return to(await serverScreen());
            case 'restart': return to({ text: 'Перезапустить бота? Он вернётся сам в течение пары минут (сторож на хосте).', rows: [[button('Да, перезапуск', 'adm:restartok'), button('Нет', 'adm:server')]] });
            case 'restartok': audit(adminId, 'restart', ''); await say(adminId, '🔁 Перезапускаюсь…'); return restart();
            case 'envreset': store.kv.set('settings', '{}'); audit(adminId, 'reset panel settings', ''); return to({ text: 'Правки панели сброшены. Значения из env-файла вернутся после перезапуска бота: нажми «🔁 Перезапустить бота» в разделе «Сервер».', rows: [back()] });
            case 'bcf': return ask(adminId, { kind: 'bc', filter: a }, `📣 Кому: ${FILTERS[a]?.[0]}. Пришли текст рассылки (HTML разрешён). Сначала покажу, как он выглядит.`);
            case 'bcgo': {
                const draft = parse(store.kv.get(`draft:${adminId}`));
                if (!draft) return say(adminId, 'Черновика нет, начни рассылку заново.');
                store.run('DELETE FROM kv WHERE key = ?', `draft:${adminId}`);
                const count = startBroadcast(adminId, draft.filter, draft.text);
                if (count === null) return say(adminId, 'Другая рассылка ещё идёт, подожди её конца.');
                audit(adminId, 'broadcast', `${FILTERS[draft.filter][0]}: ${count} people`);
                return say(adminId, `📣 Отправляю ${count} людям. Скажу, когда закончу.`);
            }
            default:
        }
    }

    /** A text message of an admin that answers a question the panel asked. True when it was consumed. */
    async function input(adminId, message) {
        const wait = awaiting(adminId);
        if (!wait) return false;
        const text = (message.text ?? '').trim();
        setAwait(adminId, null);
        const reply = (screen) => show(adminId, null, screen);
        try {
            if (wait.kind === 'find') {
                const needle = text.replace(/^@/, '').toLowerCase();
                const found = store.all('SELECT * FROM people ORDER BY first_seen DESC').filter((p) => String(p.tg_id) === needle || (p.username ?? '').toLowerCase() === needle || `${p.name ?? ''} ${p.username ?? ''}`.toLowerCase().includes(needle)).slice(0, PAGE);
                if (found.length === 1) return reply(await card(found[0].tg_id));
                return reply({ text: found.length ? `🔎 Найдено: ${found.length}` : '🔎 Никого не нашёл.', rows: [...found.map((p) => [button(`${p.name || p.username || p.tg_id} · Т${tierOf(p)}`, `adm:u:${p.tg_id}`)]), back()] });
            }
            if (wait.kind === 'bal') {
                const amount = parseTokens(text);
                if (!amount) throw new Error('нужно число, например 5m или 500k');
                await setBalance(adminId, wait.id, wait.op, amount);
                return reply(await card(wait.id));
            }
            if (wait.kind === 'msg') {
                if (!text) throw new Error('пустое сообщение');
                await say(wait.id, text);
                audit(adminId, 'message', `${wait.id}: ${text.slice(0, 80)}`);
                return say(adminId, 'Отправлено.', (await card(wait.id)).rows);
            }
            if (wait.kind === 'set') {
                const spec = FIELDS[wait.field];
                if (spec.secret) tg('deleteMessage', { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
                await change(adminId, wait.field, spec.optional && text === '-' ? null : spec.parse(text));
                return reply(wait.field.startsWith('ref_') ? refScreen() : wait.field.startsWith('t') && wait.field !== 'tier2_days' ? tiersScreen() : wait.field.startsWith('price_') || wait.field === 'paid_days' ? pricesScreen() : wait.field === 'channels' || wait.field === 'extra_models' ? tiersScreen() : wait.field === 'system_prompt' ? promptScreen() : envScreen());
            }
            if (wait.kind === 'addadmin') {
                const id = Number(text);
                if (!Number.isSafeInteger(id) || id < 1 || !person(id)) throw new Error('такого человека нет в боте: пусть сначала напишет боту /start');
                store.kv.set('admins', JSON.stringify([...new Set([...adminIds(), id])]));
                audit(adminId, 'add admin', id);
                await notify(id, 'Тебя сделали админом бота: /admin');
                return reply(adminsScreen());
            }
            if (wait.kind === 'bc') {
                if (!text) throw new Error('пустой текст');
                await say(adminId, `Так увидят:\n\n${text}`); // a broken markup fails here, before anyone else gets it
                store.kv.set(`draft:${adminId}`, JSON.stringify({ filter: wait.filter, text }));
                const count = people(wait.filter).filter((p) => !p.banned).length;
                return say(adminId, `Отправить ${count} людям (${FILTERS[wait.filter][0]})?`, [[button('✅ Отправить', 'adm:bcgo'), button('Отмена', 'adm:home')]]);
            }
        }
        catch (error) {
            // the person typed something that does not fit: keep asking the same question
            if (error.status === undefined || error.status < 500) setAwait(adminId, wait);
            return say(adminId, `⚠️ ${esc(error.message)}\nПопробуй ещё раз или /cancel.`);
        }
        return true;
    }

    return { isAdmin, adminIds, open, callback, input, applySaved, pushPrompt, clearAwait: (id) => setAwait(id, null), waiting: (id) => Boolean(awaiting(id)), idle: () => sending ?? Promise.resolve(), groupLimit, FIELDS };
}
