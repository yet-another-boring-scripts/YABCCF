import crypto from 'node:crypto';
import { appConfigDb, getConnection, projectsDb, sessionsDb } from '../../../modules/database/index.js';
import { providerRuntimeService } from '../../../modules/providers/services/provider-runtime.service.js';
import { chatRunRegistry } from '../../../modules/websocket/index.js';
import { AppError } from '../../../shared/utils.js';

const AGENTS_CONFIG_KEY = 'autonomous_agents:v1';
const AGENT_RUNS_CONFIG_KEY = 'autonomous_agent_runs:v1';
const SUPPORTED_PROVIDERS = new Set(['claude', 'codex', 'cursor', 'opencode']);

let notifyHook = null;
export const setAutonomousAgentNotifyHook = (fn) => {
    notifyHook = typeof fn === 'function' ? fn : null;
};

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

const readAgents = () => {
    const parsed = safeJsonParse(appConfigDb.get(AGENTS_CONFIG_KEY), []);
    return Array.isArray(parsed) ? parsed : [];
};

const writeAgents = (agents) => {
    appConfigDb.set(AGENTS_CONFIG_KEY, JSON.stringify(agents));
};

const readRuns = () => {
    const parsed = safeJsonParse(appConfigDb.get(AGENT_RUNS_CONFIG_KEY), []);
    return Array.isArray(parsed) ? parsed : [];
};

const writeRuns = (runs) => {
    appConfigDb.set(AGENT_RUNS_CONFIG_KEY, JSON.stringify(runs.slice(0, 100)));
};

const getDefaultUserId = () => {
    try {
        const row = getConnection().prepare('SELECT id FROM users WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get();
        return Number(row?.id) || 1;
    }
    catch {
        return 1;
    }
};

const getDefaultProjectPath = () => {
    try {
        const list = projectsDb.getProjectPaths();
        if (Array.isArray(list) && list.length > 0 && list[0]?.project_path) {
            return list[0].project_path;
        }
    }
    catch { }
    return '/workspaces';
};

// Lightweight 5-field cron matcher evaluated in Europe/Tallinn local time
const tallinnParts = (date) => {
    const fmt = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Tallinn',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
    const wkMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
        minute: Number(parts.minute),
        hour: Number(parts.hour) % 24,
        day: Number(parts.day),
        month: Number(parts.month),
        weekday: wkMap[parts.weekday] ?? 0,
    };
};

const matchCronField = (expr, value, min, max) => {
    for (const part of String(expr || '*').split(',')) {
        const p = part.trim();
        if (!p || p === '*')
            return true;
        const [rangeStr, stepStr] = p.split('/');
        const step = stepStr ? Math.max(1, Number.parseInt(stepStr, 10)) : 1;
        if (Number.isNaN(step))
            continue;
        if (rangeStr === '*') {
            if ((value - min) % step === 0)
                return true;
            continue;
        }
        if (rangeStr.includes('-')) {
            const [a, b] = rangeStr.split('-').map((x) => Number.parseInt(x, 10));
            if (!Number.isNaN(a) && !Number.isNaN(b) && value >= a && value <= b && (value - a) % step === 0)
                return true;
            continue;
        }
        const single = Number.parseInt(rangeStr, 10);
        if (!Number.isNaN(single) && single === value)
            return true;
    }
    return false;
};

const matchesCron = (cronExpr, date) => {
    const fields = String(cronExpr || '').trim().split(/\s+/);
    if (fields.length !== 5)
        return false;
    const p = tallinnParts(date);
    return (
        matchCronField(fields[0], p.minute, 0, 59) &&
        matchCronField(fields[1], p.hour, 0, 23) &&
        matchCronField(fields[2], p.day, 1, 31) &&
        matchCronField(fields[3], p.month, 1, 12) &&
        matchCronField(fields[4], p.weekday, 0, 6)
    );
};

const computeNextRunAt = (agent, fromMs = Date.now()) => {
    if (!agent.enabled || agent.scheduleType === 'manual')
        return null;
    if (agent.scheduleType === 'interval') {
        const mins = Math.max(1, Number(agent.intervalMinutes) || 60);
        const base = agent.lastRunAt ? Math.max(Date.parse(agent.lastRunAt) || fromMs, fromMs - 1000) : fromMs;
        return new Date(base + mins * 60_000).toISOString();
    }
    if (agent.scheduleType === 'daily') {
        const [hhStr, mmStr] = String(agent.dailyTime || '09:00').split(':');
        const targetH = Math.min(23, Math.max(0, Number.parseInt(hhStr, 10) || 9));
        const targetM = Math.min(59, Math.max(0, Number.parseInt(mmStr, 10) || 0));
        const start = new Date(fromMs + 60_000);
        for (let i = 0; i < 60 * 25; i += 1) {
            const candidate = new Date(start.getTime() + i * 60_000);
            const p = tallinnParts(candidate);
            if (p.hour === targetH && p.minute === targetM) {
                candidate.setUTCSeconds(0, 0);
                return candidate.toISOString();
            }
        }
        return new Date(fromMs + 24 * 3600_000).toISOString();
    }
    if (agent.scheduleType === 'cron') {
        const start = new Date(fromMs + 60_000);
        start.setUTCSeconds(0, 0);
        for (let i = 0; i < 60 * 24 * 7; i += 1) {
            const candidate = new Date(start.getTime() + i * 60_000);
            if (matchesCron(agent.cronExpr, candidate)) {
                return candidate.toISOString();
            }
        }
        return null;
    }
    return null;
};

const normalizeAgentInput = (payload, existing = null) => {
    if (!payload || typeof payload !== 'object') {
        throw new AppError('Request body must be an object.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    const name = String(payload.name || '').trim();
    if (!name || name.length > 80) {
        throw new AppError('Agent name is required (max 80 chars).', { code: 'INVALID_AGENT_NAME', statusCode: 400 });
    }
    const prompt = String(payload.prompt || '').trim();
    if (!prompt) {
        throw new AppError('Agent prompt is required.', { code: 'INVALID_AGENT_PROMPT', statusCode: 400 });
    }
    const provider = typeof payload.provider === 'string' && SUPPORTED_PROVIDERS.has(payload.provider.trim().toLowerCase())
        ? payload.provider.trim().toLowerCase()
        : (existing?.provider || 'claude');
    const scheduleType = ['interval', 'daily', 'cron', 'manual'].includes(payload.scheduleType)
        ? payload.scheduleType
        : (existing?.scheduleType || 'manual');
    const intervalMinutes = Math.max(1, Math.min(10080, Number.parseInt(payload.intervalMinutes, 10) || existing?.intervalMinutes || 60));
    const dailyTime = /^\d{1,2}:\d{2}$/.test(String(payload.dailyTime || '').trim())
        ? String(payload.dailyTime).trim()
        : (existing?.dailyTime || '09:00');
    const cronExpr = typeof payload.cronExpr === 'string' && payload.cronExpr.trim()
        ? payload.cronExpr.trim()
        : (existing?.cronExpr || '0 */6 * * *');
    if (scheduleType === 'cron' && cronExpr.split(/\s+/).length !== 5) {
        throw new AppError('Cron expression must have 5 fields (min hour day month weekday).', { code: 'INVALID_CRON', statusCode: 400 });
    }
    const permissionMode = ['bypassPermissions', 'acceptEdits', 'default', 'plan'].includes(payload.permissionMode)
        ? payload.permissionMode
        : (existing?.permissionMode || 'bypassPermissions');
    const notifyTelegram = ['always', 'errors_only', 'never'].includes(payload.notifyTelegram)
        ? payload.notifyTelegram
        : (existing?.notifyTelegram || 'always');
    const enabled = typeof payload.enabled === 'boolean' ? payload.enabled : (existing?.enabled ?? true);
    const nowIso = new Date().toISOString();

    const agent = {
        id: existing?.id || `agent_${crypto.randomBytes(4).toString('hex')}`,
        name,
        enabled,
        projectPath: String(payload.projectPath || existing?.projectPath || getDefaultProjectPath()).trim(),
        provider,
        model: typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : (existing?.model || ''),
        accountId: typeof payload.accountId === 'string' && payload.accountId.trim() ? payload.accountId.trim() : (existing?.accountId || 'default'),
        prompt,
        permissionMode,
        scheduleType,
        intervalMinutes,
        dailyTime,
        cronExpr,
        timeoutMinutes: Math.max(1, Math.min(120, Number.parseInt(payload.timeoutMinutes, 10) || existing?.timeoutMinutes || 15)),
        notifyTelegram,
        keepSession: typeof payload.keepSession === 'boolean' ? payload.keepSession : (existing?.keepSession ?? false),
        sessionId: existing?.sessionId || null,
        lastRunAt: existing?.lastRunAt || null,
        lastStatus: existing?.lastStatus || null,
        runCount: existing?.runCount || 0,
        createdAt: existing?.createdAt || nowIso,
        updatedAt: nowIso,
    };
    agent.nextRunAt = computeNextRunAt(agent);
    return agent;
};

const runningAgentIds = new Map(); // agentId -> { runId, sessionId, startedAt }
let schedulerTimer = null;

export const autonomousAgentService = {
    listAgents() {
        return readAgents().map((a) => ({
            ...a,
            isRunning: runningAgentIds.has(a.id),
            activeRun: runningAgentIds.get(a.id) || null,
        }));
    },

    listRuns(agentId = null, limit = 40) {
        const runs = readRuns();
        const filtered = agentId ? runs.filter((r) => r.agentId === agentId) : runs;
        return filtered.slice(0, Math.max(1, Math.min(100, Number(limit) || 40)));
    },

    createAgent(payload) {
        const agents = readAgents();
        const created = normalizeAgentInput(payload);
        agents.push(created);
        writeAgents(agents);
        return { ...created, isRunning: false };
    },

    updateAgent(agentId, payload) {
        const agents = readAgents();
        const idx = agents.findIndex((a) => a.id === agentId);
        if (idx === -1) {
            throw new AppError('Autonomous agent not found.', { code: 'AGENT_NOT_FOUND', statusCode: 404 });
        }
        const updated = normalizeAgentInput(payload, agents[idx]);
        agents[idx] = updated;
        writeAgents(agents);
        return { ...updated, isRunning: runningAgentIds.has(agentId) };
    },

    toggleAgent(agentId, enabled) {
        const agents = readAgents();
        const idx = agents.findIndex((a) => a.id === agentId);
        if (idx === -1) {
            throw new AppError('Autonomous agent not found.', { code: 'AGENT_NOT_FOUND', statusCode: 404 });
        }
        agents[idx].enabled = Boolean(enabled);
        agents[idx].updatedAt = new Date().toISOString();
        agents[idx].nextRunAt = computeNextRunAt(agents[idx]);
        writeAgents(agents);
        return { ...agents[idx], isRunning: runningAgentIds.has(agentId) };
    },

    deleteAgent(agentId) {
        const agents = readAgents();
        const idx = agents.findIndex((a) => a.id === agentId);
        if (idx === -1) {
            throw new AppError('Autonomous agent not found.', { code: 'AGENT_NOT_FOUND', statusCode: 404 });
        }
        const [removed] = agents.splice(idx, 1);
        writeAgents(agents);
        return removed;
    },

    async stopAgent(agentId) {
        const active = runningAgentIds.get(agentId);
        if (!active)
            return { stopped: false };
        const agents = readAgents();
        const agent = agents.find((a) => a.id === agentId);
        if (agent) {
            await providerRuntimeService.abort(agent.provider, active.sessionId).catch(() => false);
        }
        return { stopped: true, sessionId: active.sessionId };
    },

    async runAgentNow(agentId, { trigger = 'manual' } = {}) {
        const agents = readAgents();
        const agent = agents.find((a) => a.id === agentId);
        if (!agent) {
            throw new AppError('Autonomous agent not found.', { code: 'AGENT_NOT_FOUND', statusCode: 404 });
        }
        if (runningAgentIds.has(agentId)) {
            throw new AppError(`Agent "${agent.name}" is already running.`, { code: 'AGENT_ALREADY_RUNNING', statusCode: 409 });
        }
        const runId = `arun_${crypto.randomBytes(4).toString('hex')}`;
        const startedAt = new Date().toISOString();
        const projectPath = agent.projectPath || getDefaultProjectPath();

        let sessionId = agent.keepSession && agent.sessionId ? agent.sessionId : null;
        let session = sessionId ? sessionsDb.getSessionById(sessionId) : null;
        if (!session) {
            sessionId = `auto_${crypto.randomBytes(6).toString('hex')}`;
            sessionsDb.createAppSession(sessionId, agent.provider, projectPath, `🤖 ${agent.name}`);
            session = sessionsDb.getSessionById(sessionId);
        }

        runningAgentIds.set(agentId, { runId, sessionId, startedAt });

        // Launch asynchronously so HTTP/Telegram calls return immediately
        void (async () => {
            const startedMs = Date.now();
            const userId = getDefaultUserId();
            const chatRun = chatRunRegistry.startRun({
                appSessionId: sessionId,
                provider: agent.provider,
                providerSessionId: session?.provider_session_id || null,
                connection: null,
                userId,
            });
            const chunks = [];
            const errors = [];
            let toolCalls = 0;

            const baseWriter = chatRun?.writer || {
                userId,
                isWebSocketWriter: false,
                getSessionId: () => sessionId,
                setSessionId: () => { },
                send: () => { },
                sendComplete: () => { },
            };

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
                        else if (msg.kind === 'tool_use') {
                            toolCalls += 1;
                        }
                        else if (msg.kind === 'error') {
                            errors.push(msg.content || msg.error || 'Error');
                        }
                    }
                    baseWriter.send?.(msg);
                },
            };

            const timeoutMs = (agent.timeoutMinutes || 15) * 60_000;
            const timeoutTimer = setTimeout(() => {
                errors.push(`Timed out after ${agent.timeoutMinutes || 15}m`);
                void providerRuntimeService.abort(agent.provider, sessionId).catch(() => { });
            }, timeoutMs);

            let status = 'completed';
            try {
                await providerRuntimeService.run(agent.provider, agent.prompt, {
                    sessionId,
                    cwd: projectPath,
                    projectPath,
                    model: agent.model || undefined,
                    accountId: agent.accountId || 'default',
                    permissionMode: agent.permissionMode || 'bypassPermissions',
                    toolsSettings: agent.permissionMode === 'bypassPermissions'
                        ? { allowedTools: [], disallowedTools: [], skipPermissions: true }
                        : undefined,
                }, collectorWriter);
                if (errors.length > 0 && chunks.length === 0) {
                    status = 'failed';
                }
            }
            catch (err) {
                status = 'failed';
                errors.push(err instanceof Error ? err.message : String(err));
            }
            finally {
                clearTimeout(timeoutTimer);
                if (chatRun) {
                    chatRunRegistry.completeRunIfCurrent(chatRun, {
                        exitCode: status === 'completed' ? 0 : 1,
                        aborted: false,
                    });
                }
                runningAgentIds.delete(agentId);
            }

            const finishedAt = new Date().toISOString();
            const durationMs = Date.now() - startedMs;
            const summary = chunks.join('\n').trim().slice(-2500) || errors.join(' | ').slice(0, 1000) || '(no output)';

            const curAgents = readAgents();
            const aIdx = curAgents.findIndex((a) => a.id === agentId);
            if (aIdx !== -1) {
                curAgents[aIdx].lastRunAt = finishedAt;
                curAgents[aIdx].lastStatus = status;
                curAgents[aIdx].runCount = (curAgents[aIdx].runCount || 0) + 1;
                if (curAgents[aIdx].keepSession) {
                    curAgents[aIdx].sessionId = sessionId;
                }
                curAgents[aIdx].nextRunAt = computeNextRunAt(curAgents[aIdx], Date.now());
                writeAgents(curAgents);
            }

            const runs = readRuns();
            const record = {
                id: runId,
                agentId: agent.id,
                agentName: agent.name,
                trigger,
                provider: agent.provider,
                model: agent.model || 'default',
                sessionId,
                status,
                toolCalls,
                durationMs,
                startedAt,
                finishedAt,
                summary,
                errors,
            };
            runs.unshift(record);
            writeRuns(runs);

            const shouldNotify = agent.notifyTelegram === 'always' || (agent.notifyTelegram === 'errors_only' && status !== 'completed');
            if (shouldNotify && notifyHook) {
                Promise.resolve(notifyHook(record)).catch(() => { });
            }
        })();

        return { started: true, runId, sessionId, agentId };
    },

    tick() {
        const now = Date.now();
        const agents = readAgents();
        let dirty = false;
        for (const agent of agents) {
            if (!agent.enabled || agent.scheduleType === 'manual')
                continue;
            if (runningAgentIds.has(agent.id))
                continue;
            if (!agent.nextRunAt) {
                agent.nextRunAt = computeNextRunAt(agent, now);
                dirty = true;
                continue;
            }
            const dueMs = Date.parse(agent.nextRunAt);
            if (Number.isFinite(dueMs) && dueMs <= now) {
                // Advance nextRunAt immediately so overlapping ticks never double-trigger
                agent.lastRunAt = new Date(now).toISOString();
                agent.nextRunAt = computeNextRunAt(agent, now + 1000);
                dirty = true;
                void this.runAgentNow(agent.id, { trigger: 'schedule' }).catch((err) => {
                    console.error('[AutonomousAgent] Failed scheduled run:', agent.name, err?.message || err);
                });
            }
        }
        if (dirty) {
            writeAgents(agents);
        }
    },

    startScheduler() {
        if (schedulerTimer)
            return;
        schedulerTimer = setInterval(() => {
            try {
                this.tick();
            }
            catch { }
        }, 30_000);
        schedulerTimer.unref?.();
    },

    stopScheduler() {
        if (schedulerTimer) {
            clearInterval(schedulerTimer);
            schedulerTimer = null;
        }
    },
};
