import crypto from 'node:crypto';
import path from 'node:path';
import { appConfigDb, getConnection, projectsDb, sessionDraftsDb, sessionsDb } from '../../../modules/database/index.js';
import { getAllClaudeLimitsSnapshots } from '../../../modules/providers/services/claude-limits.service.js';
import { modelRouterService } from '../../../modules/providers/services/model-router.service.js';
import { pcBridgeService } from '../../../modules/providers/services/pc-bridge.service.js';
import { providerModelsService } from '../../../modules/providers/services/provider-models.service.js';
import { providerRuntimeService } from '../../../modules/providers/services/provider-runtime.service.js';
import { autonomousAgentService } from '../../../modules/providers/services/autonomous-agent.service.js';
import { runnerService } from '../../../modules/runner/runner.service.js';
import { sessionsService } from '../../../modules/providers/services/sessions.service.js';
import { chatRunRegistry, runDetachedChatTurn, steerDetachedChatMessage } from '../../../modules/websocket/index.js';
import { AppError } from '../../../shared/utils.js';

/*
 * Telegram bot: notifications, status, and remote control of CloudCLI chats
 * (list, open, history, send / steer / queue, stop, new chat). Russian texts.
 * Only the one bound private chat is obeyed; binding needs a pairing code that
 * the CloudCLI settings panel issues, so a stranger who finds the bot cannot
 * take it over.
 */

const TELEGRAM_CONFIG_KEY = 'telegram_config:v1';
const TELEGRAM_OFFSET_KEY = 'telegram_offset:v1';
const TIME_ZONE = process.env.CLOUDCLI_TIME_ZONE || 'Europe/Tallinn'; // the zone times are shown in
const PAIR_TTL_MS = 10 * 60_000;
const CHATS_PER_PAGE = 8;
const HISTORY_PER_PAGE = 6;
const NOTIFY_KEYS = ['notifyOnComplete', 'notifyOnError', 'notifyOnRouterSwitch', 'notifyOnPermission', 'notifyOnPcStatus', 'notifyOnAgentRun', 'notifyPreview'];

const BOT_COMMANDS = [
    ['chats', 'Список чатов'],
    ['chat', 'Текущий чат'],
    ['history', 'История текущего чата'],
    ['new', 'Новый чат'],
    ['last', 'Последний ответ текущего чата'],
    ['continue', 'Сказать чату «продолжай»'],
    ['compact', 'Сжать контекст текущего чата'],
    ['context', 'Сколько занято в окне контекста'],
    ['stop', 'Остановить текущий чат'],
    ['status', 'Лимиты, ПК, комбо, агенты'],
    ['pc', 'Состояние ПК и скриншот'],
    ['combos', 'Переключить комбо моделей'],
    ['agents', 'Автономные агенты'],
    ['help', 'Справка'],
];

/** Bump to show the persistent button keyboard again to an already bound chat (sent once by initBot). */
const MENU_VERSION = 1;

/** The always-visible keyboard: label -> command it stands for (exact text match, no arguments). */
const MENU_BUTTONS = {
    '💬 Чаты': 'chats',
    '📌 Текущий': 'chat',
    '📜 История': 'history',
    '➕ Новый': 'new',
    '⏹ Стоп': 'stop',
    '📊 Статус': 'status',
    '🖥 ПК': 'pc',
    '⚡ Комбо': 'combos',
    '🤖 Агенты': 'agents',
};

const replyKeyboard = () => ({
    keyboard: [['💬 Чаты', '📌 Текущий', '📜 История'], ['➕ Новый', '⏹ Стоп', '📊 Статус'], ['🖥 ПК', '⚡ Комбо', '🤖 Агенты']].map((row) => row.map((text) => ({ text }))),
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: 'Сообщение в текущий чат…',
});

const HELP_TEXT = [
    'Я управляю чатами CloudCLI.',
    '',
    'Просто напишите сообщение: оно уйдёт в текущий чат. Если чат занят, сообщение дополнит текущую работу (или встанет в очередь).',
    '',
    '/chats — список чатов, выбрать нужный',
    '/chat — текущий чат',
    '/history — история текущего чата (по страницам)',
    '/new [текст] — новый чат (с текстом — сразу отправить)',
    '/last — последний ответ текущего чата ещё раз',
    '/continue — сказать текущему чату «продолжай»',
    '/compact — сжать контекст текущего чата',
    '/context — сколько занято в окне контекста',
    '/stop — остановить текущий ответ',
    '/run /команда — отправить Claude слэш-команду (например /run /compact)',
    '/status — лимиты, ПК, комбо, агенты',
    '/pc — состояние ПК и скриншот',
    '/combos — переключить комбо моделей',
    '/agents — запустить автономного агента',
    '/menu — кнопки внизу (они уже на месте, если видите панель под полем ввода)',
].join('\n');

const safeJsonParse = (raw, fallback) => {
    if (!raw || typeof raw !== 'string')
        return fallback;
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
};

const defaultConfig = () => ({
    enabled: true,
    // Set from the CloudCLI settings panel; never stored in the source.
    botToken: '',
    chatId: null,
    username: null,
    firstName: null,
    activeSessionId: null,
    pairCode: null,
    pairExpires: 0,
    notifyOnComplete: true,
    notifyOnError: true,
    notifyOnRouterSwitch: true,
    notifyOnPermission: true,
    notifyOnPcStatus: true,
    notifyOnAgentRun: true,
    notifyPreview: true,
    lastBoundAt: null,
    lastError: null,
    menuVersion: 0,
});

const readConfig = () => {
    const raw = appConfigDb.get(TELEGRAM_CONFIG_KEY);
    if (!raw) {
        const def = defaultConfig();
        appConfigDb.set(TELEGRAM_CONFIG_KEY, JSON.stringify(def));
        return def;
    }
    return { ...defaultConfig(), ...safeJsonParse(raw, {}) };
};

const writeConfig = (cfg) => {
    appConfigDb.set(TELEGRAM_CONFIG_KEY, JSON.stringify(cfg));
};

/** Re-reads the config before writing, so concurrent handlers do not overwrite each other. */
const patchConfig = (patch) => {
    const cfg = { ...readConfig(), ...patch };
    writeConfig(cfg);
    return cfg;
};

let pollingActive = false;
let pollAbort = null;
// Read on first poll: the database is not open yet when this module loads.
let updateOffset = null;
let botInfo = null;
let botReadyFor = null;
/** Sessions with a turn started from Telegram: the reply is sent in full when it ends. */
const tgTurns = new Map();
/** The runtime can report one run's end twice; the second report is dropped. */
const lastNotified = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const fmtDur = (ms) => {
    const s = Math.round(ms / 1000);
    if (s < 1)
        return '<1с';
    if (s < 60)
        return `${s}с`;
    const m = Math.floor(s / 60);
    if (m < 60)
        return s % 60 ? `${m}м ${s % 60}с` : `${m}м`;
    const h = Math.floor(m / 60);
    return m % 60 ? `${h}ч ${m % 60}м` : `${h}ч`;
};

/** Time of day in the display zone (TIME_ZONE). */
export const fmtTime = (iso) => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime()))
        return '';
    return date.toLocaleString('ru-RU', { timeZone: TIME_ZONE, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', '');
};

const clip = (value, max) => {
    const str = String(value ?? '').trim();
    return str.length > max ? `${str.slice(0, max - 1)}…` : str;
};

async function tgApi(token, method, payload = null, timeoutMs = 15_000) {
    const url = `https://api.telegram.org/bot${token}/${method}`;
    try {
        const resp = await fetch(url, {
            method: payload ? 'POST' : 'GET',
            headers: payload ? { 'Content-Type': 'application/json' } : undefined,
            body: payload ? JSON.stringify(payload) : undefined,
            signal: AbortSignal.timeout(timeoutMs),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || data.ok === false) {
            throw new Error(data?.description || `Telegram HTTP ${resp.status}`);
        }
        return data.result;
    }
    catch (error) {
        // The token sits in the URL; keep it out of logs and lastError.
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(message.split(token).join('***'));
    }
}

async function tgSendPhoto(token, chatId, pngBuffer, caption = '') {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (caption)
        form.append('caption', caption.slice(0, 1000));
    form.append('photo', new Blob([pngBuffer], { type: 'image/png' }), 'screenshot.png');
    const resp = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(20_000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
        throw new Error(data?.description || `Telegram sendPhoto HTTP ${resp.status}`);
    }
    return data.result;
}

/** Splits at line breaks where it can, so a reply is not cut mid-sentence. */
export const chunkText = (text, maxLen = 3800) => {
    let rest = String(text || '');
    const parts = [];
    while (rest.length > maxLen) {
        let cut = rest.lastIndexOf('\n', maxLen);
        if (cut < maxLen / 2)
            cut = maxLen;
        parts.push(rest.slice(0, cut));
        rest = rest.slice(cut).replace(/^\n/, '');
    }
    parts.push(rest);
    return parts;
};

/** Sends text to the bound chat in as many messages as it needs; the keyboard goes on the last one. */
async function sendText(cfg, chatId, text, extra = {}) {
    const parts = chunkText(text);
    for (let i = 0; i < parts.length; i += 1) {
        const last = i === parts.length - 1;
        await tgApi(cfg.botToken, 'sendMessage', {
            chat_id: chatId,
            text: parts[i] || '…',
            disable_web_page_preview: true,
            ...(last ? extra : {}),
        });
    }
}

/** Shows a view: edits the message a button was on, or sends a new one. */
async function showView(cfg, chatId, view, editMessageId = null) {
    const markup = view.markup ? { reply_markup: view.markup } : {};
    if (editMessageId) {
        try {
            await tgApi(cfg.botToken, 'editMessageText', { chat_id: chatId, message_id: editMessageId, text: view.text, disable_web_page_preview: true, ...markup });
            return;
        }
        catch (error) {
            if (/not modified/i.test(error.message))
                return;
        }
    }
    await sendText(cfg, chatId, view.text, markup);
}

const getDefaultUserId = () => {
    try {
        return Number(getConnection().prepare('SELECT id FROM users WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get()?.id) || 1;
    }
    catch {
        return 1;
    }
};

const projectLabel = (projectPath) => (projectPath ? path.basename(String(projectPath).replace(/[\\/]+$/, '')) || String(projectPath) : '');

/** Where a new chat goes: the current chat's project, else the latest chat's, else the first project. */
function getDefaultProjectPath(cfg) {
    const active = cfg?.activeSessionId ? sessionsDb.getSessionById(cfg.activeSessionId) : null;
    if (active?.project_path)
        return active.project_path;
    try {
        const latest = sessionsService.listRecentSessions(1, 0).conversations[0];
        const row = latest ? sessionsDb.getSessionById(latest.sessionId) : null;
        if (row?.project_path)
            return row.project_path;
        const list = projectsDb.getProjectPaths();
        if (Array.isArray(list) && list.length > 0 && list[0]?.project_path)
            return list[0].project_path;
    }
    catch {
        // No sessions or projects yet: the workspace root is the default.
    }
    return '/workspaces';
}

export const titleOf = (sessionId) => {
    const row = sessionId ? sessionsDb.getSessionById(sessionId) : null;
    return row?.custom_name?.trim() || `Чат ${String(sessionId || '').slice(0, 8) || '—'}`;
};

async function runningIds() {
    const list = await sessionsService.listRunningSessions().catch(() => []);
    return new Set(list.map((entry) => entry.sessionId));
}

const STATE_TEXT = {
    running: '⏳ отвечает сейчас',
    background: '🔄 ход закончен, работают фоновые задачи',
    idle: '💤 свободен',
};

const chatState = (sessionId) => {
    if (chatRunRegistry.isProcessing(sessionId))
        return 'running';
    return providerRuntimeService.hasBackgroundWork(sessionId) ? 'background' : 'idle';
};

const isText = (message, role) => message.kind === 'text' && message.role === role && typeof message.content === 'string' && message.content.trim() !== '';

/**
 * Reply time per final answer: from the user's message to the assistant text
 * that ended the turn (nothing but the next user message after it). Same rule
 * as the footer in the chat view.
 */
export function replyTimes(messages) {
    const out = new Map();
    let user = null;
    let text = null;
    const close = () => {
        if (user && text) {
            const ms = Date.parse(text.timestamp) - Date.parse(user.timestamp);
            if (ms > 0 && ms < 864e5)
                out.set(text, ms);
        }
        text = null;
    };
    for (const message of messages) {
        if (isText(message, 'user')) {
            close();
            user = message;
        }
        else if (isText(message, 'assistant')) {
            text = message;
        }
        else {
            text = null;
        }
    }
    close();
    return out;
}

async function readHistory(sessionId, limit = null) {
    const res = await sessionsService.fetchHistory(sessionId, { limit, offset: 0 });
    return res.messages || [];
}

/** The last answer of a session and how long it took; waits briefly for the transcript to catch up. */
async function readLastReply(sessionId) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
        const messages = await readHistory(sessionId, 200).catch(() => []);
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (isText(messages[i], 'user'))
                break;
            if (isText(messages[i], 'assistant'))
                return { text: messages[i].content.trim(), ms: replyTimes(messages).get(messages[i]) ?? null };
        }
        await sleep(1500);
    }
    return null;
}

/* ---------- views ---------- */

const escHtml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Home: a dashboard (current chat and its state, what runs now, your computers) over the buttons people press most. */
async function menuView(cfg) {
    const running = await runningIds();
    const active = cfg.activeSessionId && sessionsDb.getSessionById(cfg.activeSessionId) ? cfg.activeSessionId : null;
    let computers = [];
    try { computers = runnerService.list(); } catch { /* the runner module is optional for the bot */ }
    const facts = [
        ['Текущий чат', active ? clip(titleOf(active), 50) : 'не выбран'],
        ['Состояние', active ? STATE_TEXT[chatState(active)] : '—'],
        ['Отвечают сейчас', String(running.size)],
        ...(computers.length ? [['Мои компьютеры', `${computers.filter((c) => c.online).length} из ${computers.length} онлайн`]] : []),
    ];
    const rows = [
        ...(active ? [[{ text: '▶️ Продолжить текущий чат', callback_data: `c:o:${active}` }]] : []),
        [{ text: '💬 Чаты', callback_data: 'c:l:0' }, { text: '➕ Новый чат', callback_data: 'c:n' }],
        ...(running.size ? [[{ text: '⏹ Остановить', callback_data: 'c:s' }, { text: '📜 История', callback_data: 'c:h' }]] : [[{ text: '📜 История', callback_data: 'c:h' }]]),
        [{ text: '📊 Статус', callback_data: 'm:status' }, { text: '🖥 ПК', callback_data: 'm:pc' }],
        [{ text: '⚡ Комбо', callback_data: 'm:combos' }, { text: '🤖 Агенты', callback_data: 'm:agents' }],
    ];
    return {
        text: `🏠 Меню\n${facts.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nНапишите сообщение — оно уйдёт в текущий чат.`,
        html: `<h3>🏠 Меню</h3><table bordered compact><tr><th>Сейчас</th><th></th></tr>${facts.map(([k, v]) => `<tr><td>${k}</td><td><b>${escHtml(v)}</b></td></tr>`).join('')}</table><blockquote>Напишите сообщение: оно уйдёт в текущий чат.</blockquote>`,
        markup: { inline_keyboard: rows },
    };
}

let richOffUntil = 0;
/**
 * The menu as a rich message (Bot API 10). A rich message cannot be edited, so a menu opened from a button is sent fresh and the
 * old message is deleted. If Telegram refuses (old API, bad HTML) the plain menu goes out instead, so the menu is never lost.
 */
async function showMenu(cfg, chatId, editMessageId = null) {
    const view = await menuView(cfg);
    if (Date.now() >= richOffUntil) {
        try {
            await tgApi(cfg.botToken, 'sendRichMessage', { chat_id: chatId, rich_message: { html: view.html }, reply_markup: view.markup });
            if (editMessageId)
                await tgApi(cfg.botToken, 'deleteMessage', { chat_id: chatId, message_id: editMessageId }).catch(() => { });
            return;
        }
        catch (error) {
            if (/not found/i.test(error.message))
                richOffUntil = Date.now() + 3_600_000; // the method does not exist on this Bot API: stop trying for an hour
        }
    }
    await showView(cfg, chatId, view, editMessageId);
}

async function chatsView(cfg, offset) {
    const page = sessionsService.listRecentSessions(CHATS_PER_PAGE, offset);
    const running = await runningIds();
    const rows = page.conversations.map((c) => {
        const name = c.sessionTitle === c.sessionId ? `Чат ${c.sessionId.slice(0, 8)}` : c.sessionTitle;
        const label = `${running.has(c.sessionId) ? '⏳ ' : ''}${c.sessionId === cfg.activeSessionId ? '👉 ' : ''}${name}${c.projectDisplayName ? ` · ${c.projectDisplayName}` : ''}`;
        return [{ text: clip(label, 60), callback_data: `c:o:${c.sessionId}` }];
    });
    const nav = [];
    if (offset > 0)
        nav.push({ text: '⬅️ Новее', callback_data: `c:l:${Math.max(0, offset - CHATS_PER_PAGE)}` });
    if (page.hasMore)
        nav.push({ text: 'Старее ➡️', callback_data: `c:l:${offset + CHATS_PER_PAGE}` });
    if (nav.length)
        rows.push(nav);
    rows.push([{ text: '➕ Новый чат', callback_data: 'c:n' }, { text: '🏠 Меню', callback_data: 'm:menu' }]);
    const shown = page.conversations.length;
    return {
        text: shown === 0 ? '💬 Чатов пока нет. Создайте новый: /new' : `💬 Чаты ${offset + 1}–${offset + shown} из ${page.total}\n⏳ отвечает · 👉 текущий\nНажмите на чат, чтобы открыть его.`,
        markup: { inline_keyboard: rows },
    };
}

const chatButtons = (sessionId, state = 'idle') => ({
    inline_keyboard: [
        [{ text: '📜 История', callback_data: `c:h:${sessionId}:0` }, { text: '💬 Открыть', callback_data: `c:o:${sessionId}` }],
        ...(state === 'idle' ? [] : [[{ text: '⏹ Остановить', callback_data: `c:s:${sessionId}` }]]),
    ],
});

async function chatCardView(sessionId) {
    const row = sessionsDb.getSessionById(sessionId);
    if (!row)
        return { text: 'Чат не найден. Откройте список: /chats' };
    const state = chatState(sessionId);
    const lines = [`💬 «${titleOf(sessionId)}»`, `Проект: ${projectLabel(row.project_path) || '—'} · ${row.provider}`, `Состояние: ${STATE_TEXT[state]}`];
    if (row.updated_at)
        lines.push(`Обновлён: ${fmtTime(/^\d{4}-\d{2}-\d{2} /.test(row.updated_at) ? `${row.updated_at.replace(' ', 'T')}Z` : row.updated_at)}`);
    const texts = (await readHistory(sessionId).catch(() => [])).filter((m) => isText(m, 'user') || isText(m, 'assistant'));
    const lastUser = [...texts].reverse().find((m) => m.role === 'user');
    const lastAnswer = [...texts].reverse().find((m) => m.role === 'assistant');
    if (lastUser || lastAnswer)
        lines.push('', 'Последнее:');
    if (lastUser)
        lines.push(`👤 ${clip(lastUser.content, 250)}`);
    if (lastAnswer)
        lines.push(`🤖 ${clip(lastAnswer.content, 700)}`);
    lines.push('', 'Пишите сообщение — оно уйдёт в этот чат.');
    return {
        text: lines.join('\n'),
        markup: {
            inline_keyboard: [
                [{ text: '📜 История', callback_data: `c:h:${sessionId}:0` }, { text: '🔄 Обновить', callback_data: `c:o:${sessionId}` }],
                ...(state === 'idle' ? [] : [[{ text: '⏹ Остановить', callback_data: `c:s:${sessionId}` }]]),
                [{ text: '💬 Все чаты', callback_data: 'c:l:0' }, { text: '🏠 Меню', callback_data: 'm:menu' }],
            ],
        },
    };
}

/** History pages count from the newest: page 0 is the latest messages. */
async function historyView(sessionId, page) {
    if (!sessionsDb.getSessionById(sessionId))
        return { text: 'Чат не найден. Откройте список: /chats' };
    const all = await readHistory(sessionId);
    const times = replyTimes(all);
    const texts = all.filter((m) => isText(m, 'user') || isText(m, 'assistant'));
    const pages = Math.max(1, Math.ceil(texts.length / HISTORY_PER_PAGE));
    const current = Math.min(Math.max(0, page), pages - 1);
    const end = texts.length - current * HISTORY_PER_PAGE;
    const slice = texts.slice(Math.max(0, end - HISTORY_PER_PAGE), end);
    const header = `📜 «${titleOf(sessionId)}» · стр. ${current + 1} из ${pages} (сообщений: ${texts.length})`;
    const limit = slice.length ? Math.max(200, Math.min(900, Math.floor(3300 / slice.length) - 60)) : 0;
    const blocks = slice.map((m) => {
        const who = m.role === 'user' ? '👤 Вы' : '🤖 Claude';
        const ms = times.get(m);
        return `${who} · ${fmtTime(m.timestamp)}${ms ? ` · ⏱ ${fmtDur(ms)}` : ''}\n${clip(m.content, limit)}`;
    });
    const nav = [];
    if (current < pages - 1)
        nav.push({ text: '⬅️ Раньше', callback_data: `c:h:${sessionId}:${current + 1}` });
    if (current > 0)
        nav.push({ text: 'Позже ➡️', callback_data: `c:h:${sessionId}:${current - 1}` });
    return {
        text: clip([header, ...(blocks.length ? blocks : ['Сообщений пока нет.'])].join('\n\n'), 3900),
        markup: {
            inline_keyboard: [
                ...(nav.length ? [nav] : []),
                [{ text: '🔄 Обновить', callback_data: `c:h:${sessionId}:${current}` }, { text: '💬 Открыть чат', callback_data: `c:o:${sessionId}` }],
                [{ text: '🏠 Меню', callback_data: 'm:menu' }],
            ],
        },
    };
}

function projectsView() {
    const projects = projectsDb.getProjectPaths().filter((p) => p.project_path).slice(0, 12);
    return {
        text: '➕ Новый чат. В каком проекте?',
        markup: {
            inline_keyboard: [
                ...projects.map((p, i) => [{ text: clip(p.custom_project_name || projectLabel(p.project_path), 50), callback_data: `c:np:${i}` }]),
                [{ text: '🏠 Меню', callback_data: 'm:menu' }],
            ],
        },
        projects,
    };
}

async function buildStatusMessage() {
    const [limitsList, pcList, running] = await Promise.all([
        getAllClaudeLimitsSnapshots({ forceRefresh: false }).catch(() => []),
        pcBridgeService.getStatus({ refresh: true }).catch(() => []),
        runningIds(),
    ]);
    const combos = modelRouterService.listCombos();
    const agents = autonomousAgentService.listAgents();

    const lines = ['⚡ Статус CloudCLI', ''];
    lines.push(`💬 Отвечают сейчас: ${running.size}`, '');
    lines.push('👤 Аккаунты Claude:');
    if (limitsList.length === 0) {
        lines.push('  • аккаунты не настроены');
    }
    else {
        for (const item of limitsList) {
            const name = item.accountInfo?.name || item.accountInfo?.id;
            const snap = item.snapshot;
            if (snap?.ok && snap.limits) {
                const h5 = snap.limits.fiveHour?.utilization != null ? `${Math.round(snap.limits.fiveHour.utilization)}%` : '-';
                const d7 = snap.limits.sevenDay?.utilization != null ? `${Math.round(snap.limits.sevenDay.utilization)}%` : '-';
                lines.push(`  • ${name}: 5ч ${h5} | 7д ${d7}${snap.stale ? ' (из кэша)' : ''}`);
            }
            else {
                lines.push(`  • ${name}: ${snap?.error?.message?.slice(0, 70) || 'недоступно'}`);
            }
        }
    }

    lines.push('', '🖥️ ПК с Windows:');
    for (const pc of pcList) {
        lines.push(`  • ${pc.name}: ${pc.online ? `🟢 онлайн (${pc.latencyMs} мс, инструментов: ${pc.toolCount})` : `🔴 офлайн (${pc.error || 'нет связи'})`}`);
    }

    lines.push('', `🔀 Комбо моделей (${combos.length}):`);
    for (const c of combos) {
        const active = c.steps.find((s) => s.id === c.state?.activeStepId) || c.steps[0];
        lines.push(`  • ${c.name} → сейчас: ${active?.label || active?.modelId || '?'}`);
    }

    lines.push('', `🤖 Автономные агенты (${agents.length}):`);
    for (const a of agents.slice(0, 6)) {
        lines.push(`  • ${a.name}: ${a.isRunning ? '⏳ работает' : (a.enabled ? `✅ ${a.scheduleType}` : '⏸ на паузе')}`);
    }
    return lines.join('\n');
}

/* ---------- chat control ---------- */

/**
 * Sends a message into a chat the way the web composer does: a free chat starts
 * a turn; a busy one is steered (read at the next tool step) or, when that is
 * refused, queued behind the turn. The reply comes back through notifyTaskComplete.
 */
async function sendToSession(cfg, chatId, sessionId, text) {
    const row = sessionsDb.getSessionById(sessionId);
    if (!row) {
        await sendText(cfg, chatId, 'Чат не найден. Откройте список: /chats');
        return;
    }
    const say = (message) => sendText(cfg, chatId, message, { reply_markup: chatButtons(sessionId, chatState(sessionId)) });
    const userId = getDefaultUserId();
    const title = titleOf(sessionId);
    if (chatState(sessionId) !== 'idle') {
        let steered = false;
        try {
            steered = await steerDetachedChatMessage({ sessionId, content: text, attachments: [] }, { runtime: providerRuntimeService });
        }
        catch {
            // No live process took it; the queue below is the fallback.
        }
        if (steered) {
            if (!tgTurns.has(sessionId))
                tgTurns.set(sessionId, { t: Date.now() });
            await say(`➡️ Дополнение передано в «${title}». Claude прочитает его на ближайшем шаге.`);
            return;
        }
        if (sessionDraftsDb.appendQueuedMessage(userId, sessionId, { content: text, attachments: [] })) {
            if (!tgTurns.has(sessionId))
                tgTurns.set(sessionId, { t: Date.now() });
            await say(`⏳ «${title}» занят: сообщение в очереди и уйдёт, когда чат освободится.`);
            return;
        }
        await say('⚠️ Чат занят, а в очереди уже стоит команда со «/». Повторите позже.');
        return;
    }
    // A chat that has never run starts like a new one in the web UI: the project's usual model and mode.
    const options = {};
    if (!row.provider_session_id) {
        const selection = providerModelsService.resolveProjectSelection(row.provider, row.project_path ?? '');
        const model = selection.model || modelRouterService.listCombos(row.provider)[0]?.id;
        if (model)
            options.model = model;
        if (selection.effort)
            options.effort = selection.effort;
        options.permissionMode = selection.permissionMode || 'default';
    }
    const mark = { t: Date.now() };
    tgTurns.set(sessionId, mark);
    await say(`🚀 Отправлено в «${title}»…`);
    const turn = runDetachedChatTurn({ sessionId, userId, content: text, options }, { runtime: providerRuntimeService })
        .catch((error) => ({ started: false, error: error.message }));
    let ended = false;
    // The run's own "complete" normally reports (notifyTaskComplete). When it
    // ended without one (refused, or crashed before it), say so here.
    turn.then(async (result) => {
        ended = true;
        if (tgTurns.get(sessionId) === mark) {
            tgTurns.delete(sessionId);
            await sendText(cfg, chatId, result.error ? `❌ Не получилось: ${clip(result.error, 600)}` : '✅ Готово (ответа текстом нет).', { reply_markup: chatButtons(sessionId) });
        }
    }).catch((error) => console.error('[Telegram] Turn report error:', error?.message || error));
    // Do not wait for the whole turn: the poll loop must keep reading /stop, buttons and the next message while it runs.
    for (const began = Date.now(); !ended && chatState(sessionId) === 'idle' && Date.now() - began < 3000;)
        await sleep(50);
}

async function stopSession(cfg, chatId, sessionId) {
    const run = sessionId ? chatRunRegistry.getRun(sessionId) : null;
    if (!run || run.status !== 'running') {
        await sendText(cfg, chatId, sessionId && providerRuntimeService.hasBackgroundWork(sessionId)
            ? 'Ход уже закончен, остановить можно только фоновые задачи — это в окне чата.'
            : 'В этом чате сейчас ничего не идёт.');
        return;
    }
    const ok = await providerRuntimeService.abort(run.provider, sessionId).catch(() => false);
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: ok ? 0 : 1, aborted: true });
    tgTurns.delete(sessionId);
    await sendText(cfg, chatId, ok ? `🛑 «${titleOf(sessionId)}» остановлен.` : '⚠️ Не удалось остановить: процесс не ответил.');
}

async function openSession(cfg, chatId, sessionId, editMessageId = null) {
    if (!sessionsDb.getSessionById(sessionId)) {
        await showView(cfg, chatId, { text: 'Чат не найден. Откройте список: /chats' }, editMessageId);
        return;
    }
    patchConfig({ activeSessionId: sessionId });
    await showView(cfg, chatId, await chatCardView(sessionId), editMessageId);
}

async function createChat(cfg, chatId, projectPath, text) {
    const created = sessionsService.createAppSession('claude', projectPath, text || '');
    const next = patchConfig({ activeSessionId: created.sessionId });
    if (text) {
        await sendToSession(next, chatId, created.sessionId, text);
        return;
    }
    await sendText(next, chatId, `➕ Создан чат в проекте «${projectLabel(projectPath)}». Пишите сообщение — оно уйдёт туда.`);
}

async function sendToActive(cfg, chatId, text) {
    const active = cfg.activeSessionId ? sessionsDb.getSessionById(cfg.activeSessionId) : null;
    if (active && !active.isArchived) {
        await sendToSession(cfg, chatId, active.session_id, text);
        return;
    }
    await createChat(cfg, chatId, getDefaultProjectPath(cfg), text);
}

/* ---------- updates ---------- */

async function handleCallback(cfg, cq) {
    const chatId = cq.message?.chat?.id;
    const messageId = cq.message?.message_id;
    const data = String(cq.data || '');
    const ack = (text, alert = false) => tgApi(cfg.botToken, 'answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text: text.slice(0, 180), show_alert: alert } : {}) }).catch(() => { });
    if (!cfg.chatId || Number(chatId) !== Number(cfg.chatId)) {
        await ack('Нет доступа');
        return;
    }
    const [scope, action, arg, extra] = data.split(':');
    if (scope === 'perm' && (action === 'allow' || action === 'deny')) {
        const allow = action === 'allow';
        const requestId = data.split(':').slice(2).join(':');
        providerRuntimeService.resolveToolApproval(requestId, allow ? { allow: true } : { allow: false, message: 'Отклонено через Telegram' });
        await ack(allow ? 'Разрешено' : 'Отклонено');
        if (messageId) {
            await tgApi(cfg.botToken, 'editMessageText', {
                chat_id: chatId,
                message_id: messageId,
                text: `${cq.message.text || 'Запрос инструмента'}\n\n${allow ? '✅ Разрешено через Telegram' : '❌ Отклонено через Telegram'}`,
            }).catch(() => { });
        }
        return;
    }
    if (scope === 'pc' && action === 'shot') {
        await ack('Снимаю экран…');
        try {
            const res = await pcBridgeService.callTool(arg || 'pc-1', 'take_screenshot', { max_width: 1280 });
            const imgPart = res?.result?.content?.find((c) => c.type === 'image');
            if (imgPart?.data)
                await tgSendPhoto(cfg.botToken, chatId, Buffer.from(imgPart.data, 'base64'), `📸 ${res.nodeName}`);
            else
                await sendText(cfg, chatId, 'ПК не вернул изображение.');
        }
        catch (err) {
            await sendText(cfg, chatId, `❌ Скриншот не получился: ${err?.message || err}`);
        }
        return;
    }
    if (scope === 'agent' && action === 'run') {
        try {
            await autonomousAgentService.runAgentNow(data.slice('agent:run:'.length), { trigger: 'telegram' });
            await ack('Агент запущен');
        }
        catch (err) {
            await ack(String(err?.message || err), true);
        }
        return;
    }
    if (scope === 'combo' && action === 'switch') {
        try {
            const updated = modelRouterService.switchComboStep(arg, extra, 'telegram');
            const step = updated.steps.find((s) => s.id === extra);
            await ack(`Переключено → ${step?.label || extra}`);
            // Move the ✅ to the chosen step, so the buttons show what is on now.
            if (messageId)
                await tgApi(cfg.botToken, 'editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: comboMarkup({ ...updated, state: { activeStepId: extra } }) }).catch(() => { });
        }
        catch (err) {
            await ack(String(err?.message || err));
        }
        return;
    }
    if (scope === 'm') {
        await ack();
        if (action === 'menu')
            await showMenu(cfg, chatId, messageId);
        else if (action === 'status')
            await sendText(cfg, chatId, await buildStatusMessage());
        else if (action === 'pc')
            await sendPcStatus(cfg, chatId);
        else if (action === 'combos')
            await sendCombos(cfg, chatId);
        else if (action === 'agents')
            await sendAgents(cfg, chatId);
        return;
    }
    if (scope === 'c') {
        await ack();
        const sessionId = arg || cfg.activeSessionId;
        if (action === 'l')
            await showView(cfg, chatId, await chatsView(cfg, Math.max(0, Number(arg) || 0)), messageId);
        else if (action === 'o')
            await openSession(cfg, chatId, arg, messageId);
        else if (action === 'h')
            await showView(cfg, chatId, sessionId ? await historyView(sessionId, Number(extra) || 0) : { text: 'Сначала откройте чат: /chats' }, messageId);
        else if (action === 's')
            await stopSession(cfg, chatId, sessionId);
        else if (action === 'k')
            await sendToSession(cfg, chatId, sessionId, '/compact');
        else if (action === 'n')
            await showView(cfg, chatId, projectsView(), messageId);
        else if (action === 'np') {
            const project = projectsView().projects[Number(arg)];
            if (project)
                await createChat(cfg, chatId, project.project_path, '');
        }
        return;
    }
    await ack();
}

async function sendPcStatus(cfg, chatId) {
    const list = await pcBridgeService.getStatus({ refresh: true });
    const lines = list.map((p) => `${p.online ? '🟢' : '🔴'} ${p.name} (${p.online ? `${p.latencyMs} мс, инструментов: ${p.toolCount}` : (p.error || 'офлайн')})`);
    const keyboard = list.filter((p) => p.online).map((p) => ([{ text: `📸 Скриншот: ${p.name}`, callback_data: `pc:shot:${p.id}` }]));
    await sendText(cfg, chatId, lines.join('\n') || 'ПК не настроены.', keyboard.length > 0 ? { reply_markup: { inline_keyboard: keyboard } } : {});
}

async function sendCombos(cfg, chatId) {
    const combos = modelRouterService.listCombos();
    if (combos.length === 0) {
        await sendText(cfg, chatId, 'Комбо моделей ещё не настроены.');
        return;
    }
    for (const c of combos.slice(0, 8))
        await sendText(cfg, chatId, `⚡ Комбо: ${c.name}`, { reply_markup: comboMarkup(c) });
}

const comboMarkup = (c) => ({
    inline_keyboard: c.steps.map((s) => ([{
            text: `${s.id === c.state?.activeStepId ? '✅ ' : ''}${s.label || s.modelId}`,
            callback_data: `combo:switch:${c.id}:${s.id}`.slice(0, 64),
        }])),
});

async function sendAgents(cfg, chatId) {
    const agents = autonomousAgentService.listAgents();
    if (agents.length === 0) {
        await sendText(cfg, chatId, 'Автономных агентов ещё нет.');
        return;
    }
    const buttons = agents.slice(0, 8).map((a) => ([{ text: `▶ ${a.name} (${a.scheduleType})`, callback_data: `agent:run:${a.id}`.slice(0, 64) }]));
    await sendText(cfg, chatId, '🤖 Автономные агенты — нажмите, чтобы запустить сейчас:', { reply_markup: { inline_keyboard: buttons } });
}

/** Binds the chat when the pairing code from the settings panel matches. */
async function handleStart(cfg, msg, code) {
    const chatId = msg.chat.id;
    if (cfg.chatId) {
        if (Number(cfg.chatId) !== Number(chatId)) {
            await sendText(cfg, chatId, '🔒 Бот уже привязан к другому чату. Сбросьте привязку в настройках CloudCLI.');
            return;
        }
    }
    else {
        const valid = code && cfg.pairCode && cfg.pairExpires > Date.now()
            && code.length === cfg.pairCode.length
            && crypto.timingSafeEqual(Buffer.from(code), Buffer.from(cfg.pairCode));
        if (msg.chat.type !== 'private' || !valid) {
            await sendText(cfg, chatId, '🔒 Бот не привязан. В CloudCLI откройте «Telegram» и нажмите «Привязать чат» — там ссылка или код для /start.');
            return;
        }
        cfg = patchConfig({ chatId, username: msg.from?.username || null, firstName: msg.from?.first_name || null, lastBoundAt: new Date().toISOString(), lastError: null, pairCode: null, pairExpires: 0 });
    }
    await sendText(cfg, chatId, `✅ CloudCLI подключён. Chat ID: ${chatId}\n\n${HELP_TEXT}`, { reply_markup: replyKeyboard() });
    patchConfig({ menuVersion: MENU_VERSION });
}

async function handleIncomingUpdate(upd) {
    const cfg = readConfig();
    if (!cfg.enabled || !cfg.botToken)
        return;
    if (upd.callback_query) {
        await handleCallback(cfg, upd.callback_query);
        return;
    }
    const msg = upd.message;
    const chatId = msg?.chat?.id;
    if (!msg || !chatId)
        return;
    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    const command = text.match(/^\/([a-zA-Z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/);
    if (command?.[1].toLowerCase() === 'start') {
        await handleStart(cfg, msg, (command[2] || '').trim());
        return;
    }
    // Everything else is for the bound chat only; strangers get no answer at all.
    if (!cfg.chatId || Number(cfg.chatId) !== Number(chatId))
        return;
    if (!text) {
        await sendText(cfg, chatId, 'Пока понимаю только текст.');
        return;
    }
    const button = MENU_BUTTONS[text];
    if (!command && !button) {
        await sendToActive(cfg, chatId, text);
        return;
    }
    const name = button || command[1].toLowerCase();
    const args = button ? '' : (command[2] || '').trim();
    if (name === 'help')
        await sendText(cfg, chatId, HELP_TEXT, { reply_markup: replyKeyboard() });
    else if (name === 'menu') {
        await showMenu(cfg, chatId);
        patchConfig({ menuVersion: MENU_VERSION });
    }
    else if (name === 'status')
        await sendText(cfg, chatId, await buildStatusMessage());
    else if (name === 'pc')
        await sendPcStatus(cfg, chatId);
    else if (name === 'combos' || name === 'models')
        await sendCombos(cfg, chatId);
    else if (name === 'agents')
        await sendAgents(cfg, chatId);
    else if (name === 'chats' || name === 'list')
        await showView(cfg, chatId, await chatsView(cfg, 0));
    else if (name === 'chat')
        await (cfg.activeSessionId ? openSession(cfg, chatId, cfg.activeSessionId) : showView(cfg, chatId, await chatsView(cfg, 0)));
    else if (name === 'history')
        await showView(cfg, chatId, cfg.activeSessionId ? await historyView(cfg.activeSessionId, 0) : { text: 'Сначала откройте чат: /chats' });
    else if (name === 'last') {
        const messages = cfg.activeSessionId ? await readHistory(cfg.activeSessionId, 200).catch(() => []) : [];
        const answer = messages.findLast((message) => isText(message, 'assistant'));
        await sendText(cfg, chatId, answer ? clip(answer.content.trim(), 3900) : (cfg.activeSessionId ? 'В этом чате ещё нет ответа.' : 'Сначала откройте чат: /chats'));
    }
    else if (name === 'compact') {
        if (cfg.activeSessionId)
            await sendToActive(cfg, chatId, '/compact');
        else
            await sendText(cfg, chatId, 'Сначала откройте чат: /chats');
    }
    else if (name === 'context') {
        const usage = cfg.activeSessionId ? (await sessionsService.fetchHistory(cfg.activeSessionId, { limit: 1, offset: 0 }).catch(() => null))?.tokenUsage : null;
        if (!cfg.activeSessionId)
            await sendText(cfg, chatId, 'Сначала откройте чат: /chats');
        else if (!usage?.total)
            await sendText(cfg, chatId, 'Пока нет данных: в этом чате ещё не было ответа.');
        else {
            const share = Math.min(100, Math.round((usage.used / usage.total) * 100));
            const filled = Math.round(share / 10);
            const bar = (share < 60 ? '🟩' : share < 85 ? '🟨' : '🟥').repeat(filled) + '⬜'.repeat(10 - filled);
            await sendText(cfg, chatId, `🧠 «${titleOf(cfg.activeSessionId)}»\n${bar} ${share}%\nЗанято ${usage.used.toLocaleString('ru-RU')} из ${usage.total.toLocaleString('ru-RU')} токенов, свободно ${Math.max(0, usage.total - usage.used).toLocaleString('ru-RU')}${share >= 80 ? '\n⚠️ Скоро заполнится.' : ''}`, { reply_markup: { inline_keyboard: [[{ text: '✂️ Сжать контекст', callback_data: `c:k:${cfg.activeSessionId}` }]] } });
        }
    }
    else if (name === 'continue') {
        if (cfg.activeSessionId)
            await sendToActive(cfg, chatId, 'Продолжай.');
        else
            await sendText(cfg, chatId, 'Сначала откройте чат: /chats');
    }
    else if (name === 'stop')
        await stopSession(cfg, chatId, cfg.activeSessionId);
    else if (name === 'new') {
        if (args)
            await createChat(cfg, chatId, getDefaultProjectPath(cfg), args);
        else
            await showView(cfg, chatId, projectsView());
    }
    else if (name === 'run' || name === 'ask') {
        if (args)
            await sendToActive(cfg, chatId, args);
        else
            await sendText(cfg, chatId, 'Напишите текст после команды или просто отправьте сообщение.');
    }
    else
        await sendText(cfg, chatId, 'Не знаю такую команду. Список: /help');
}

/** Sets the bot's name cache and its command menu once per token. */
async function initBot(cfg) {
    if (botReadyFor === cfg.botToken)
        return;
    const me = await tgApi(cfg.botToken, 'getMe');
    botInfo = { username: me.username || null, name: me.first_name || null };
    await tgApi(cfg.botToken, 'setMyCommands', { commands: BOT_COMMANDS.map(([c, d]) => ({ command: c, description: d })) }).catch(() => { });
    botReadyFor = cfg.botToken;
    await announceMenu(cfg).catch(() => { });
}

/** A chat bound before the button keyboard existed gets it once, without having to type /menu. */
async function announceMenu(cfg) {
    if (!cfg.chatId || cfg.menuVersion >= MENU_VERSION)
        return;
    await sendText(cfg, cfg.chatId, '🔘 Бот обновлён: теперь внизу кнопки меню (чаты, история, новый чат, стоп, статус, ПК, комбо, агенты). Пишите как раньше — сообщение уйдёт в текущий чат.', { reply_markup: replyKeyboard() });
    patchConfig({ menuVersion: MENU_VERSION });
}

async function pollLoop() {
    while (pollingActive) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.botToken) {
            await sleep(5000);
            continue;
        }
        try {
            await initBot(cfg);
            if (updateOffset === null) {
                const stored = appConfigDb.get(TELEGRAM_OFFSET_KEY);
                if (stored != null) {
                    updateOffset = Number(stored) || 0;
                }
                else {
                    // First start with a saved offset: skip what an earlier version handled but never confirmed, so it is not run twice.
                    const [latest] = await tgApi(cfg.botToken, 'getUpdates', { offset: -1, timeout: 0 });
                    updateOffset = latest ? latest.update_id + 1 : 0;
                    appConfigDb.set(TELEGRAM_OFFSET_KEY, String(updateOffset));
                }
            }
            pollAbort = new AbortController();
            const url = `https://api.telegram.org/bot${cfg.botToken}/getUpdates?timeout=25&offset=${updateOffset}&allowed_updates=${encodeURIComponent(JSON.stringify(['message', 'callback_query']))}`;
            const resp = await fetch(url, { signal: pollAbort.signal });
            const data = await resp.json().catch(() => ({}));
            if (resp.ok && data.ok && Array.isArray(data.result)) {
                for (const upd of data.result) {
                    updateOffset = Math.max(updateOffset, (upd.update_id || 0) + 1);
                    // Saved before handling: a restart in the middle of a long
                    // turn must not replay the message that started it.
                    appConfigDb.set(TELEGRAM_OFFSET_KEY, String(updateOffset));
                    await handleIncomingUpdate(upd).catch((err) => {
                        console.error('[Telegram] Update handler error:', err?.message || err);
                    });
                }
            }
            else if (data?.description) {
                await sleep(5000);
            }
        }
        catch (err) {
            if (!pollingActive)
                break;
            const message = String(err?.message || err).split(cfg.botToken).join('***');
            if (message !== readConfig().lastError)
                patchConfig({ lastError: message });
            await sleep(4000);
        }
    }
}

const maskToken = (token) => (token ? `${token.split(':')[0]}:••••••••` : null);

export const telegramService = {
    handleUpdate: handleIncomingUpdate,

    getPublicConfig() {
        const cfg = readConfig();
        return {
            enabled: Boolean(cfg.enabled),
            hasBotToken: Boolean(cfg.botToken),
            botTokenMasked: maskToken(cfg.botToken),
            botUsername: botInfo?.username || null,
            botName: botInfo?.name || null,
            chatId: cfg.chatId || null,
            username: cfg.username || null,
            firstName: cfg.firstName || null,
            activeSessionId: cfg.activeSessionId || null,
            activeSessionTitle: cfg.activeSessionId && sessionsDb.getSessionById(cfg.activeSessionId) ? titleOf(cfg.activeSessionId) : null,
            ...Object.fromEntries(NOTIFY_KEYS.map((k) => [k, cfg[k] !== false])),
            lastBoundAt: cfg.lastBoundAt || null,
            lastError: cfg.lastError || null,
        };
    },

    async updateConfig(payload = {}) {
        const cfg = readConfig();
        if (typeof payload.botToken === 'string' && payload.botToken.trim() && payload.botToken.trim() !== cfg.botToken) {
            const token = payload.botToken.trim();
            if (!/^\d+:[\w-]{20,}$/.test(token)) {
                throw new AppError('Токен бота выглядит неверно. Он вида 123456:ABC… из @BotFather.', { code: 'TELEGRAM_BAD_TOKEN', statusCode: 400 });
            }
            try {
                await tgApi(token, 'getMe');
            }
            catch (error) {
                throw new AppError(`Telegram не принял токен: ${error.message}`, { code: 'TELEGRAM_BAD_TOKEN', statusCode: 400 });
            }
            cfg.botToken = token;
            cfg.lastError = null;
            // Another bot numbers its updates from its own start.
            updateOffset = 0;
            appConfigDb.set(TELEGRAM_OFFSET_KEY, '0');
            botReadyFor = null;
            botInfo = null;
        }
        if (typeof payload.enabled === 'boolean')
            cfg.enabled = payload.enabled;
        if (payload.chatId === null || payload.chatId === '') {
            cfg.chatId = null;
            cfg.username = null;
            cfg.firstName = null;
            cfg.activeSessionId = null;
        }
        else if (payload.chatId !== undefined) {
            if (!/^-?\d+$/.test(String(payload.chatId).trim()))
                throw new AppError('Chat ID — это число.', { code: 'TELEGRAM_BAD_CHAT', statusCode: 400 });
            cfg.chatId = String(payload.chatId).trim();
        }
        for (const k of NOTIFY_KEYS) {
            if (typeof payload[k] === 'boolean')
                cfg[k] = payload[k];
        }
        writeConfig(cfg);
        if (cfg.botToken && botReadyFor === null)
            await initBot(cfg).catch(() => { });
        return this.getPublicConfig();
    },

    /** A one-time code (10 minutes) the chat sends to the bot with /start to be bound. */
    async createPairing() {
        const cfg = readConfig();
        if (!cfg.botToken)
            throw new AppError('Сначала укажите токен бота.', { code: 'TELEGRAM_NO_TOKEN', statusCode: 400 });
        await initBot(cfg).catch(() => { });
        const code = crypto.randomBytes(5).toString('hex');
        const expiresAt = Date.now() + PAIR_TTL_MS;
        patchConfig({ pairCode: code, pairExpires: expiresAt });
        return { code, expiresAt: new Date(expiresAt).toISOString(), link: botInfo?.username ? `https://t.me/${botInfo.username}?start=${code}` : null, botUsername: botInfo?.username || null };
    },

    async sendMessage(text, extra = {}) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.botToken || !cfg.chatId)
            return { sent: false, reason: 'not_configured' };
        try {
            await sendText(cfg, cfg.chatId, String(text || ''), extra);
            return { sent: true };
        }
        catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            patchConfig({ lastError: reason });
            return { sent: false, reason };
        }
    },

    async sendTest() {
        const cfg = readConfig();
        if (!cfg.botToken) {
            throw new AppError('Токен бота не задан.', { code: 'TELEGRAM_NO_TOKEN', statusCode: 400 });
        }
        if (!cfg.chatId) {
            throw new AppError('Чат не привязан: нажмите «Привязать чат» и откройте ссылку в Telegram.', { code: 'TELEGRAM_NO_CHAT', statusCode: 400 });
        }
        await tgApi(cfg.botToken, 'sendMessage', {
            chat_id: cfg.chatId,
            text: '🔔 Проверка связи из CloudCLI: уведомления и управление чатами работают.',
            reply_markup: (await menuView(cfg)).markup,
        });
        return { sent: true, chatId: cfg.chatId };
    },

    async notifyPermissionRequest({ requestId, toolName, input, sessionId }) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.chatId || !cfg.notifyOnPermission)
            return;
        const preview = JSON.stringify(input || {}).slice(0, 500);
        await this.sendMessage(`🛡️ Запрос разрешения\nИнструмент: ${toolName}\nЧат: ${sessionId ? titleOf(sessionId) : '—'}\nПараметры: ${preview}`, {
            reply_markup: {
                inline_keyboard: [[
                        { text: '✅ Разрешить', callback_data: `perm:allow:${requestId}` },
                        { text: '❌ Отклонить', callback_data: `perm:deny:${requestId}` },
                    ]],
            },
        });
    },

    async notifyTaskComplete({ sessionId, exitCode, errorText }) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.chatId)
            return;
        const now = Date.now();
        if (sessionId && now - (lastNotified.get(sessionId) || 0) < 3000)
            return;
        if (sessionId)
            lastNotified.set(sessionId, now);
        const mark = sessionId ? tgTurns.get(sessionId) : null;
        if (mark)
            tgTurns.delete(sessionId);
        const title = titleOf(sessionId);
        if (errorText) {
            if (mark || cfg.notifyOnError)
                await this.sendMessage(`❌ Ошибка в чате «${title}»\n${clip(errorText, 700)}`, { reply_markup: chatButtons(sessionId) });
            return;
        }
        if (exitCode !== 0) {
            if (mark)
                await this.sendMessage(`⚠️ «${title}» завершился с кодом ${exitCode}.`, { reply_markup: chatButtons(sessionId) });
            return;
        }
        if (!(mark || cfg.notifyOnComplete))
            return;
        const reply = sessionId ? await readLastReply(sessionId) : null;
        const ms = reply?.ms ?? (mark ? Date.now() - mark.t : null);
        const took = ms ? ` · ⏱ ${fmtDur(ms)}` : '';
        const buttons = { reply_markup: chatButtons(sessionId, sessionId ? chatState(sessionId) : 'idle') };
        if (mark) {
            await this.sendMessage(`🤖 «${title}»${took}\n\n${reply?.text || 'Готово (ответа текстом нет).'}`, buttons);
        }
        else {
            await this.sendMessage(`✅ «${title}» ответил${took}${cfg.notifyPreview && reply ? `\n\n${clip(reply.text, 500)}` : ''}`, buttons);
        }
    },

    async notifyRouterEvent(evt) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.chatId || !cfg.notifyOnRouterSwitch)
            return;
        await this.sendMessage(`⚡ Роутер: ${evt.message}`);
    },

    async notifyPcChange(next) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.chatId || !cfg.notifyOnPcStatus)
            return;
        await this.sendMessage(`${next.online ? '🟢' : '🔴'} ${next.name}: ${next.online ? `онлайн (${next.latencyMs} мс)` : `офлайн (${next.error || 'нет связи'})`}`);
    },

    async notifyAgentRun(record) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.chatId || !cfg.notifyOnAgentRun)
            return;
        const icon = record.status === 'completed' ? '🤖✅' : '🤖❌';
        const status = record.status === 'completed' ? 'готово' : record.status === 'failed' ? 'ошибка' : record.status;
        await this.sendMessage(`${icon} Агент «${record.agentName}»: ${status} за ${fmtDur(record.durationMs || 0)}, вызовов инструментов: ${record.toolCalls}\n\n${String(record.summary || '').slice(0, 2800)}`);
    },

    /** Exposed for tests: sends the button keyboard once to a chat bound before it existed. */
    announceMenu: () => announceMenu(readConfig()),

    start() {
        if (pollingActive)
            return;
        pollingActive = true;
        void pollLoop();
    },

    stop() {
        pollingActive = false;
        pollAbort?.abort();
    },
};
