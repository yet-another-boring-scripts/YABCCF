import crypto from 'node:crypto';
import { appConfigDb, getConnection, projectsDb, sessionsDb } from '../../../modules/database/index.js';
import { getAllClaudeLimitsSnapshots } from '../../../modules/providers/services/claude-limits.service.js';
import { modelRouterService } from '../../../modules/providers/services/model-router.service.js';
import { pcBridgeService } from '../../../modules/providers/services/pc-bridge.service.js';
import { providerRuntimeService } from '../../../modules/providers/services/provider-runtime.service.js';
import { autonomousAgentService } from '../../../modules/providers/services/autonomous-agent.service.js';
import { chatRunRegistry } from '../../../modules/websocket/index.js';
import { AppError } from '../../../shared/utils.js';

const TELEGRAM_CONFIG_KEY = 'telegram_config:v1';
const DEFAULT_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';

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
    botToken: DEFAULT_BOT_TOKEN,
    chatId: null,
    username: null,
    firstName: null,
    notifyOnComplete: true,
    notifyOnError: true,
    notifyOnRouterSwitch: true,
    notifyOnPermission: true,
    notifyOnPcStatus: true,
    notifyOnAgentRun: true,
    lastBoundAt: null,
    lastError: null,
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

let pollingActive = false;
let pollAbort = null;
let updateOffset = 0;
let activeTelegramSessionId = null;

async function tgApi(token, method, payload = null, timeoutMs = 15_000) {
    const url = `https://api.telegram.org/bot${token}/${method}`;
    const opts = {
        method: payload ? 'POST' : 'GET',
        headers: payload ? { 'Content-Type': 'application/json' } : undefined,
        body: payload ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
    };
    const resp = await fetch(url, opts);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
        throw new Error(data?.description || `Telegram HTTP ${resp.status}`);
    }
    return data.result;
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

const chunkText = (text, maxLen = 3800) => {
    const str = String(text || '');
    if (str.length <= maxLen)
        return [str];
    const parts = [];
    for (let i = 0; i < str.length; i += maxLen) {
        parts.push(str.slice(i, i + maxLen));
    }
    return parts;
};

const getDefaultUserId = () => {
    try {
        return Number(getConnection().prepare('SELECT id FROM users WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get()?.id) || 1;
    }
    catch {
        return 1;
    }
};

const getDefaultProjectPath = () => {
    try {
        const list = projectsDb.getProjectPaths();
        if (Array.isArray(list) && list.length > 0 && list[0]?.project_path)
            return list[0].project_path;
    }
    catch { }
    return '/workspaces';
};

async function buildStatusMessage() {
    const [limitsList, pcList] = await Promise.all([
        getAllClaudeLimitsSnapshots({ forceRefresh: false }).catch(() => []),
        pcBridgeService.getStatus({ refresh: true }).catch(() => []),
    ]);
    const combos = modelRouterService.listCombos();
    const agents = autonomousAgentService.listAgents();

    const lines = ['⚡ CloudCLI Status', ''];
    lines.push('👤 Claude Accounts:');
    if (limitsList.length === 0) {
        lines.push('  • No accounts configured');
    }
    else {
        for (const item of limitsList) {
            const name = item.accountInfo?.name || item.accountInfo?.id;
            const snap = item.snapshot;
            if (snap?.ok && snap.limits) {
                const h5 = snap.limits.fiveHour?.utilization != null ? `${Math.round(snap.limits.fiveHour.utilization)}%` : '-';
                const d7 = snap.limits.sevenDay?.utilization != null ? `${Math.round(snap.limits.sevenDay.utilization)}%` : '-';
                lines.push(`  • ${name}: 5h ${h5} | 7d ${d7}${snap.stale ? ' (cached)' : ''}`);
            }
            else {
                lines.push(`  • ${name}: ${snap?.error?.message?.slice(0, 70) || 'unavailable'}`);
            }
        }
    }

    lines.push('', '🖥️ Windows PCs:');
    for (const pc of pcList) {
        lines.push(`  • ${pc.name}: ${pc.online ? `🟢 Online (${pc.latencyMs}ms, ${pc.toolCount} tools)` : `🔴 Offline (${pc.error || 'unreachable'})`}`);
    }

    lines.push('', `🔀 Model Combos (${combos.length}):`);
    for (const c of combos) {
        const active = c.steps.find((s) => s.id === c.state?.activeStepId) || c.steps[0];
        lines.push(`  • ${c.name} -> active: ${active?.label || active?.modelId || '?'}`);
    }

    lines.push('', `🤖 Autonomous Agents (${agents.length}):`);
    for (const a of agents.slice(0, 6)) {
        lines.push(`  • ${a.name}: ${a.isRunning ? '⏳ running' : (a.enabled ? `✅ ${a.scheduleType}` : '⏸ paused')}`);
    }
    return lines.join('\n');
}

async function runTelegramPrompt(cfg, chatId, promptText) {
    const combos = modelRouterService.listCombos('claude');
    const selectedModel = combos[0]?.id || undefined;
    const projectPath = getDefaultProjectPath();
    if (!activeTelegramSessionId || !sessionsDb.getSessionById(activeTelegramSessionId)) {
        activeTelegramSessionId = `tg_${crypto.randomBytes(6).toString('hex')}`;
        sessionsDb.createAppSession(activeTelegramSessionId, 'claude', projectPath, '📱 Telegram Remote');
    }
    const sessionId = activeTelegramSessionId;
    const userId = getDefaultUserId();
    const session = sessionsDb.getSessionById(sessionId);

    const chatRun = chatRunRegistry.startRun({
        appSessionId: sessionId,
        provider: 'claude',
        providerSessionId: session?.provider_session_id || null,
        connection: null,
        userId,
    });
    if (!chatRun) {
        await tgApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: '⏳ Previous Telegram task is still running. Use /stop to cancel it.' });
        return;
    }

    await tgApi(cfg.botToken, 'sendMessage', {
        chat_id: chatId,
        text: `🚀 Running in CloudCLI${selectedModel ? ` (${combos[0].name})` : ''}...`,
    });

    const chunks = [];
    const errors = [];
    const baseWriter = chatRun.writer;
    const collectorWriter = {
        userId,
        isWebSocketWriter: Boolean(baseWriter.isWebSocketWriter),
        getSessionId: () => baseWriter.getSessionId?.() || sessionId,
        setSessionId: (sid) => baseWriter.setSessionId?.(sid),
        updateWebSocket: (ws) => baseWriter.updateWebSocket?.(ws),
        sendComplete: (opts) => baseWriter.sendComplete?.(opts),
        send: (msg) => {
            if (msg && typeof msg === 'object') {
                if (msg.kind === 'text' && msg.role === 'assistant' && typeof msg.content === 'string') {
                    chunks.push(msg.content);
                }
                else if (msg.kind === 'error') {
                    errors.push(msg.content || msg.error || 'Error');
                }
            }
            baseWriter.send?.(msg);
        },
    };

    try {
        await providerRuntimeService.run('claude', promptText, {
            sessionId,
            cwd: projectPath,
            projectPath,
            model: selectedModel,
            permissionMode: 'default',
        }, collectorWriter);
    }
    catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
    }
    finally {
        chatRunRegistry.completeRunIfCurrent(chatRun, { exitCode: errors.length > 0 && chunks.length === 0 ? 1 : 0 });
    }

    const out = chunks.join('\n').trim() || (errors.length > 0 ? `❌ Error:\n${errors.join('\n')}` : '✅ Done (no text output).');
    for (const part of chunkText(out)) {
        await tgApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: part }).catch(() => { });
    }
}

async function handleIncomingUpdate(upd) {
    const cfg = readConfig();
    if (!cfg.enabled || !cfg.botToken)
        return;

    if (upd.callback_query) {
        const cq = upd.callback_query;
        const fromChatId = cq.message?.chat?.id;
        const data = String(cq.data || '');
        if (cfg.chatId && Number(fromChatId) !== Number(cfg.chatId)) {
            await tgApi(cfg.botToken, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Unauthorized chat' }).catch(() => { });
            return;
        }
        if (data.startsWith('perm:allow:') || data.startsWith('perm:deny:')) {
            const allow = data.startsWith('perm:allow:');
            const requestId = data.split(':').slice(2).join(':');
            providerRuntimeService.resolveToolApproval(requestId, allow ? { allow: true } : { allow: false, message: 'Denied via Telegram' });
            await tgApi(cfg.botToken, 'answerCallbackQuery', { callback_query_id: cq.id, text: allow ? 'Allowed' : 'Denied' }).catch(() => { });
            if (cq.message?.message_id && fromChatId) {
                await tgApi(cfg.botToken, 'editMessageText', {
                    chat_id: fromChatId,
                    message_id: cq.message.message_id,
                    text: `${cq.message.text || 'Tool Request'}\n\n${allow ? '✅ Approved via Telegram' : '❌ Denied via Telegram'}`,
                }).catch(() => { });
            }
            return;
        }
        if (data.startsWith('pc:shot:')) {
            const nodeId = data.slice('pc:shot:'.length) || 'pc-1';
            await tgApi(cfg.botToken, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Capturing screenshot...' }).catch(() => { });
            try {
                const res = await pcBridgeService.callTool(nodeId, 'take_screenshot', { max_width: 1280 });
                const imgPart = res?.result?.content?.find((c) => c.type === 'image');
                if (imgPart?.data) {
                    await tgSendPhoto(cfg.botToken, fromChatId, Buffer.from(imgPart.data, 'base64'), `📸 ${res.nodeName}`);
                }
                else {
                    await tgApi(cfg.botToken, 'sendMessage', { chat_id: fromChatId, text: 'No image returned from PC.' });
                }
            }
            catch (err) {
                await tgApi(cfg.botToken, 'sendMessage', { chat_id: fromChatId, text: `❌ Screenshot failed: ${err?.message || err}` });
            }
            return;
        }
        if (data.startsWith('agent:run:')) {
            const agentId = data.slice('agent:run:'.length);
            try {
                await autonomousAgentService.runAgentNow(agentId, { trigger: 'telegram' });
                await tgApi(cfg.botToken, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Agent started!' }).catch(() => { });
            }
            catch (err) {
                await tgApi(cfg.botToken, 'answerCallbackQuery', { callback_query_id: cq.id, text: String(err?.message || err).slice(0, 180), show_alert: true }).catch(() => { });
            }
            return;
        }
        if (data.startsWith('combo:switch:')) {
            const parts = data.split(':');
            const comboId = parts[2];
            const stepId = parts[3];
            try {
                const updated = modelRouterService.switchComboStep(comboId, stepId, 'telegram');
                const step = updated.steps.find((s) => s.id === stepId);
                await tgApi(cfg.botToken, 'answerCallbackQuery', { callback_query_id: cq.id, text: `Switched -> ${step?.label || stepId}` }).catch(() => { });
            }
            catch (err) {
                await tgApi(cfg.botToken, 'answerCallbackQuery', { callback_query_id: cq.id, text: String(err?.message || err).slice(0, 180) }).catch(() => { });
            }
            return;
        }
        return;
    }

    const msg = upd.message;
    if (!msg || typeof msg.text !== 'string')
        return;
    const chatId = msg.chat?.id;
    const text = msg.text.trim();
    if (!chatId)
        return;

    if (text === '/start' || text.startsWith('/start ')) {
        // Bind only if no chatId is bound yet, or if it's the same chatId
        if (!cfg.chatId || Number(cfg.chatId) === Number(chatId)) {
            cfg.chatId = chatId;
            cfg.username = msg.from?.username || null;
            cfg.firstName = msg.from?.first_name || null;
            cfg.lastBoundAt = new Date().toISOString();
            cfg.lastError = null;
            writeConfig(cfg);
            await tgApi(cfg.botToken, 'sendMessage', {
                chat_id: chatId,
                text: `✅ CloudCLI connected!\nChat ID: ${chatId}\n\nCommands:\n/status — accounts, limits, PCs, combos, agents\n/pc — Windows PC status & screenshot\n/combos — switch model router steps\n/agents — run autonomous agents\n/run <prompt> — run task in CloudCLI\n/stop — abort active Telegram task`,
                reply_markup: {
                    inline_keyboard: [
                        [{ text: '📊 Status', callback_data: 'noop' }, { text: '📸 Screenshot PC #1', callback_data: 'pc:shot:pc-1' }],
                    ],
                },
            });
        }
        else {
            await tgApi(cfg.botToken, 'sendMessage', {
                chat_id: chatId,
                text: `🔒 Bot is already paired with another chat (${cfg.chatId}). Reset Chat ID in CloudCLI settings to rebind.`,
            });
        }
        return;
    }

    if (!cfg.chatId || Number(cfg.chatId) !== Number(chatId)) {
        return;
    }

    if (text === '/status') {
        const statusMsg = await buildStatusMessage();
        await tgApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: statusMsg });
    }
    else if (text === '/pc') {
        const list = await pcBridgeService.getStatus({ refresh: true });
        const lines = list.map((p) => `${p.online ? '🟢' : '🔴'} ${p.name} (${p.online ? `${p.latencyMs}ms, ${p.toolCount} tools` : (p.error || 'offline')})`);
        const keyboard = list.filter((p) => p.online).map((p) => ([{ text: `📸 Screenshot ${p.name}`, callback_data: `pc:shot:${p.id}` }]));
        await tgApi(cfg.botToken, 'sendMessage', {
            chat_id: chatId,
            text: lines.join('\n') || 'No PCs configured.',
            ...(keyboard.length > 0 ? { reply_markup: { inline_keyboard: keyboard } } : {}),
        });
    }
    else if (text === '/combos' || text === '/models') {
        const combos = modelRouterService.listCombos();
        if (combos.length === 0) {
            await tgApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: 'No model combos configured yet.' });
            return;
        }
        for (const c of combos.slice(0, 5)) {
            const buttons = c.steps.map((s) => ([{
                text: `${s.id === c.state?.activeStepId ? '✅ ' : ''}${s.label || s.modelId}`,
                callback_data: `combo:switch:${c.id}:${s.id}`.slice(0, 64),
            }]));
            await tgApi(cfg.botToken, 'sendMessage', {
                chat_id: chatId,
                text: `⚡ Combo: ${c.name}`,
                reply_markup: { inline_keyboard: buttons },
            });
        }
    }
    else if (text === '/agents') {
        const agents = autonomousAgentService.listAgents();
        if (agents.length === 0) {
            await tgApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: 'No autonomous agents configured yet.' });
            return;
        }
        const buttons = agents.slice(0, 8).map((a) => ([{
            text: `▶ Run: ${a.name} (${a.scheduleType})`,
            callback_data: `agent:run:${a.id}`.slice(0, 64),
        }]));
        await tgApi(cfg.botToken, 'sendMessage', {
            chat_id: chatId,
            text: '🤖 Autonomous Agents — tap to run now:',
            reply_markup: { inline_keyboard: buttons },
        });
    }
    else if (text === '/stop') {
        if (activeTelegramSessionId) {
            const ok = await providerRuntimeService.abort('claude', activeTelegramSessionId).catch(() => false);
            await tgApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: ok ? '🛑 Stopped active Telegram run.' : 'No active Telegram run.' });
        }
        else {
            await tgApi(cfg.botToken, 'sendMessage', { chat_id: chatId, text: 'No active Telegram run.' });
        }
    }
    else if (text.startsWith('/run ') || text.startsWith('/ask ')) {
        const prompt = text.slice(5).trim();
        if (prompt) {
            void runTelegramPrompt(cfg, chatId, prompt);
        }
    }
    else if (!text.startsWith('/')) {
        void runTelegramPrompt(cfg, chatId, text);
    }
}

async function pollLoop() {
    while (pollingActive) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.botToken) {
            await new Promise((r) => setTimeout(r, 5000));
            continue;
        }
        try {
            pollAbort = new AbortController();
            const url = `https://api.telegram.org/bot${cfg.botToken}/getUpdates?timeout=25&offset=${updateOffset}&allowed_updates=${encodeURIComponent(JSON.stringify(['message', 'callback_query']))}`;
            const resp = await fetch(url, { signal: pollAbort.signal });
            const data = await resp.json().catch(() => ({}));
            if (resp.ok && data.ok && Array.isArray(data.result)) {
                for (const upd of data.result) {
                    updateOffset = Math.max(updateOffset, (upd.update_id || 0) + 1);
                    await handleIncomingUpdate(upd).catch((err) => {
                        console.error('[Telegram] Update handler error:', err?.message || err);
                    });
                }
            }
            else if (data?.description) {
                await new Promise((r) => setTimeout(r, 5000));
            }
        }
        catch (err) {
            if (!pollingActive)
                break;
            await new Promise((r) => setTimeout(r, 4000));
        }
    }
}

export const telegramService = {
    getPublicConfig() {
        const cfg = readConfig();
        const tok = cfg.botToken || '';
        return {
            enabled: Boolean(cfg.enabled),
            hasBotToken: Boolean(tok),
            botTokenMasked: tok ? `${tok.slice(0, 8)}…${tok.slice(-4)}` : null,
            chatId: cfg.chatId || null,
            username: cfg.username || null,
            firstName: cfg.firstName || null,
            notifyOnComplete: cfg.notifyOnComplete !== false,
            notifyOnError: cfg.notifyOnError !== false,
            notifyOnRouterSwitch: cfg.notifyOnRouterSwitch !== false,
            notifyOnPermission: cfg.notifyOnPermission !== false,
            notifyOnPcStatus: cfg.notifyOnPcStatus !== false,
            notifyOnAgentRun: cfg.notifyOnAgentRun !== false,
            lastBoundAt: cfg.lastBoundAt || null,
            lastError: cfg.lastError || null,
            botUsername: 'CloudCLIBot',
        };
    },

    updateConfig(payload = {}) {
        const cfg = readConfig();
        if (typeof payload.enabled === 'boolean')
            cfg.enabled = payload.enabled;
        if (typeof payload.botToken === 'string' && payload.botToken.trim())
            cfg.botToken = payload.botToken.trim();
        if (payload.chatId === null || payload.chatId === '') {
            cfg.chatId = null;
            cfg.username = null;
            cfg.firstName = null;
        }
        else if (payload.chatId !== undefined) {
            cfg.chatId = String(payload.chatId).trim();
        }
        for (const k of ['notifyOnComplete', 'notifyOnError', 'notifyOnRouterSwitch', 'notifyOnPermission', 'notifyOnPcStatus', 'notifyOnAgentRun']) {
            if (typeof payload[k] === 'boolean')
                cfg[k] = payload[k];
        }
        writeConfig(cfg);
        return this.getPublicConfig();
    },

    async sendMessage(text, extra = {}) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.botToken || !cfg.chatId)
            return { sent: false, reason: 'not_configured' };
        try {
            await tgApi(cfg.botToken, 'sendMessage', {
                chat_id: cfg.chatId,
                text: String(text || '').slice(0, 4000),
                ...extra,
            });
            return { sent: true };
        }
        catch (err) {
            cfg.lastError = err instanceof Error ? err.message : String(err);
            writeConfig(cfg);
            return { sent: false, reason: cfg.lastError };
        }
    },

    async sendTest() {
        const cfg = readConfig();
        if (!cfg.botToken) {
            throw new AppError('Bot token is not configured.', { code: 'TELEGRAM_NO_TOKEN', statusCode: 400 });
        }
        if (!cfg.chatId) {
            throw new AppError('Open your Telegram bot and send /start first so CloudCLI binds your chat.', { code: 'TELEGRAM_NO_CHAT', statusCode: 400 });
        }
        await tgApi(cfg.botToken, 'sendMessage', {
            chat_id: cfg.chatId,
            text: '🔔 Test notification from CloudCLI — Telegram alerts & remote control are active!',
        });
        return { sent: true, chatId: cfg.chatId };
    },

    async notifyPermissionRequest({ requestId, toolName, input, sessionId }) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.chatId || !cfg.notifyOnPermission)
            return;
        const preview = JSON.stringify(input || {}).slice(0, 500);
        await this.sendMessage(`🛡️ Permission Request\nTool: ${toolName}\nSession: ${sessionId || '-'}\nInput: ${preview}`, {
            reply_markup: {
                inline_keyboard: [[
                    { text: '✅ Allow', callback_data: `perm:allow:${requestId}` },
                    { text: '❌ Deny', callback_data: `perm:deny:${requestId}` },
                ]],
            },
        });
    },

    async notifyTaskComplete({ provider, sessionId, exitCode, errorText }) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.chatId)
            return;
        if (sessionId && sessionId === activeTelegramSessionId)
            return; // Telegram remote runner sends full output itself
        if (errorText && cfg.notifyOnError) {
            await this.sendMessage(`❌ CloudCLI Task Error (${provider})\nSession: ${sessionId || '-'}\n${String(errorText).slice(0, 600)}`);
        }
        else if (!errorText && exitCode === 0 && cfg.notifyOnComplete) {
            await this.sendMessage(`✅ CloudCLI Task Complete (${provider})\nSession: ${sessionId || '-'}`);
        }
    },

    async notifyRouterEvent(evt) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.chatId || !cfg.notifyOnRouterSwitch)
            return;
        await this.sendMessage(`⚡ Router: ${evt.message}`);
    },

    async notifyPcChange(next, prev) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.chatId || !cfg.notifyOnPcStatus)
            return;
        await this.sendMessage(`${next.online ? '🟢' : '🔴'} ${next.name} is now ${next.online ? `ONLINE (${next.latencyMs}ms)` : `OFFLINE (${next.error || 'disconnected'})`}`);
    },

    async notifyAgentRun(record) {
        const cfg = readConfig();
        if (!cfg.enabled || !cfg.chatId || !cfg.notifyOnAgentRun)
            return;
        const icon = record.status === 'completed' ? '🤖✅' : '🤖❌';
        const sec = Math.round((record.durationMs || 0) / 1000);
        await this.sendMessage(`${icon} Agent "${record.agentName}" (${record.status} in ${sec}s, ${record.toolCalls} tools)\n\n${String(record.summary || '').slice(0, 2800)}`);
    },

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
