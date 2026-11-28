import crypto from 'node:crypto';
import { appConfigDb, providerModelsDb } from '../../../modules/database/index.js';
import { getClaudeLimitsSnapshot } from '../../../modules/providers/services/claude-limits.service.js';
import { AppError } from '../../../shared/utils.js';

const COMBOS_CONFIG_KEY = 'model_combos:v1';
const COMBO_STATE_CONFIG_KEY = 'model_combo_state:v1';
const COMBO_EVENTS_CONFIG_KEY = 'model_combo_events:v1';
const SUPPORTED_PROVIDERS = new Set(['claude', 'codex', 'cursor', 'opencode']);

let switchNotificationHook = null;
export const setRouterEventHook = (fn) => {
    switchNotificationHook = typeof fn === 'function' ? fn : null;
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

const readCombosRaw = () => {
    const parsed = safeJsonParse(appConfigDb.get(COMBOS_CONFIG_KEY), []);
    return Array.isArray(parsed) ? parsed : [];
};

const writeCombosRaw = (combos) => {
    appConfigDb.set(COMBOS_CONFIG_KEY, JSON.stringify(combos));
};

const readStateMap = () => {
    const parsed = safeJsonParse(appConfigDb.get(COMBO_STATE_CONFIG_KEY), {});
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
};

const writeStateMap = (stateMap) => {
    appConfigDb.set(COMBO_STATE_CONFIG_KEY, JSON.stringify(stateMap));
};

const readEventsRaw = () => {
    const parsed = safeJsonParse(appConfigDb.get(COMBO_EVENTS_CONFIG_KEY), []);
    return Array.isArray(parsed) ? parsed : [];
};

const appendComboEvent = (event) => {
    try {
        const events = readEventsRaw();
        events.unshift({
            id: `evt_${crypto.randomBytes(4).toString('hex')}`,
            at: new Date().toISOString(),
            ...event,
        });
        if (events.length > 60) {
            events.length = 60;
        }
        appConfigDb.set(COMBO_EVENTS_CONFIG_KEY, JSON.stringify(events));
        if (switchNotificationHook) {
            Promise.resolve(switchNotificationHook(events[0])).catch(() => { });
        }
    }
    catch { }
};

const clampPct = (value) => {
    if (value === null || value === undefined || value === '')
        return null;
    const num = Number(value);
    if (!Number.isFinite(num))
        throw new AppError('Limit threshold must be a number between 1 and 100.', { code: 'INVALID_COMBO_THRESHOLD', statusCode: 400 });
    const rounded = Math.round(num);
    if (rounded < 1 || rounded > 100)
        throw new AppError('Limit threshold must be between 1 and 100%.', { code: 'INVALID_COMBO_THRESHOLD', statusCode: 400 });
    return rounded;
};

const clampInt = (value, fallback, min, max, label) => {
    if (value === null || value === undefined || value === '')
        return fallback;
    const num = Number(value);
    if (!Number.isInteger(num) || num < min || num > max)
        throw new AppError(`${label} must be an integer between ${min} and ${max}.`, { code: 'INVALID_COMBO_VALUE', statusCode: 400 });
    return num;
};

const slugify = (name) => {
    const base = String(name || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40);
    return base || 'combo';
};

const hasCustomEndpointConfig = (provider, modelId) => {
    try {
        const custom = providerModelsDb.findCustomProviderModelByModelId(provider, modelId);
        return Boolean(custom?.config?.baseUrl || custom?.config?.apiKey);
    }
    catch {
        return false;
    }
};

const normalizeStep = (step, defaultProvider, index) => {
    if (!step || typeof step !== 'object') {
        throw new AppError(`Step ${index + 1} must be an object.`, { code: 'INVALID_COMBO_STEP', statusCode: 400 });
    }
    const provider = typeof step.provider === 'string' && SUPPORTED_PROVIDERS.has(step.provider.trim().toLowerCase())
        ? step.provider.trim().toLowerCase()
        : defaultProvider;
    const modelId = typeof step.modelId === 'string' ? step.modelId.trim() : '';
    if (!modelId || /\s/.test(modelId) || modelId.startsWith('combo:')) {
        throw new AppError(`Step ${index + 1} requires a valid model ID.`, { code: 'INVALID_COMBO_STEP', statusCode: 400 });
    }
    const label = typeof step.label === 'string' && step.label.trim() ? step.label.trim().slice(0, 80) : modelId;
    const accountId = provider === 'claude' && typeof step.accountId === 'string' && step.accountId.trim()
        ? step.accountId.trim()
        : 'default';
    const isOAuthClaudeDefault = provider === 'claude' && !hasCustomEndpointConfig(provider, modelId);
    return {
        id: typeof step.id === 'string' && step.id.trim() ? step.id.trim() : `step_${crypto.randomBytes(4).toString('hex')}`,
        provider,
        modelId,
        label,
        accountId,
        maxFiveHourPct: clampPct(step.maxFiveHourPct),
        maxSevenDayPct: clampPct(step.maxSevenDayPct),
        maxConsecutiveErrors: clampInt(step.maxConsecutiveErrors, 3, 1, 50, 'maxConsecutiveErrors'),
        switchOnLimitError: step.switchOnLimitError !== false,
        checkOAuthLimits: typeof step.checkOAuthLimits === 'boolean' ? step.checkOAuthLimits : isOAuthClaudeDefault,
    };
};

const normalizeComboInput = (payload, existingCombo = null) => {
    if (!payload || typeof payload !== 'object') {
        throw new AppError('Request body must be an object.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!name || name.length > 80) {
        throw new AppError('Combo name is required (max 80 characters).', { code: 'INVALID_COMBO_NAME', statusCode: 400 });
    }
    const provider = typeof payload.provider === 'string' && SUPPORTED_PROVIDERS.has(payload.provider.trim().toLowerCase())
        ? payload.provider.trim().toLowerCase()
        : (existingCombo?.provider || 'claude');
    const rawSteps = Array.isArray(payload.steps) ? payload.steps : [];
    if (rawSteps.length === 0 || rawSteps.length > 20) {
        throw new AppError('Combo must have between 1 and 20 steps.', { code: 'INVALID_COMBO_STEPS', statusCode: 400 });
    }
    const steps = rawSteps.map((s, i) => normalizeStep(s, provider, i));
    const cooldownMinutes = clampInt(payload.cooldownMinutes, existingCombo?.cooldownMinutes ?? 30, 0, 10080, 'cooldownMinutes');
    const autoRetryOnError = typeof payload.autoRetryOnError === 'boolean' ? payload.autoRetryOnError : (existingCombo?.autoRetryOnError ?? true);
    const autoReturnOnReset = typeof payload.autoReturnOnReset === 'boolean' ? payload.autoReturnOnReset : (existingCombo?.autoReturnOnReset ?? true);
    const waitReserveTaskFinish = typeof payload.waitReserveTaskFinish === 'boolean' ? payload.waitReserveTaskFinish : (existingCombo?.waitReserveTaskFinish ?? true);
    const nowIso = new Date().toISOString();
    const id = existingCombo?.id || `combo:${slugify(name)}-${crypto.randomBytes(3).toString('hex')}`;
    return {
        id,
        name,
        provider,
        cooldownMinutes,
        autoRetryOnError,
        autoReturnOnReset,
        waitReserveTaskFinish,
        steps,
        createdAt: existingCombo?.createdAt || nowIso,
        updatedAt: nowIso,
    };
};

export const isComboModelId = (modelId) => typeof modelId === 'string' && modelId.trim().startsWith('combo:');

export const isApiErrorText = (text) => {
    if (typeof text !== 'string' || !text.trim())
        return false;
    const t = text.trim();
    return (
        /^API Error:\s*\d{3}\b/i.test(t) ||
        /oauth_not_allowed_for_organization/i.test(t) ||
        /can't use your Claude subscription/i.test(t) ||
        /payment is past due/i.test(t) ||
        /you(?:'ve| have) hit your limit/i.test(t) ||
        /out of extra usage/i.test(t) ||
        /credit balance is too low/i.test(t) ||
        /rate[_\s-]*limit(?:ed| exceeded)?/i.test(t) ||
        /overloaded_error/i.test(t) ||
        /authentication_error|invalid x-api-key|invalid api key/i.test(t) ||
        /^Execution error/i.test(t)
    );
};

export const isLimitOrQuotaErrorText = (text) => {
    if (typeof text !== 'string' || !text.trim())
        return false;
    const t = text.trim();
    return (
        /\b429\b/.test(t) ||
        /\b403\b/.test(t) ||
        /oauth_not_allowed_for_organization/i.test(t) ||
        /can't use your Claude subscription/i.test(t) ||
        /payment is past due/i.test(t) ||
        /you(?:'ve| have) hit your limit/i.test(t) ||
        /out of extra usage/i.test(t) ||
        /rate[_\s-]*limit/i.test(t) ||
        /too many requests/i.test(t) ||
        /quota|usage limit|limit reached/i.test(t) ||
        /credit balance is too low/i.test(t) ||
        /overloaded/i.test(t)
    );
};

const parseResetTimestampMs = (limitsSnapshot, preferSevenDay = false) => {
    if (!limitsSnapshot?.limits)
        return null;
    const raw = preferSevenDay
        ? (limitsSnapshot.limits.sevenDay?.resetsAt || limitsSnapshot.limits.fiveHour?.resetsAt)
        : (limitsSnapshot.limits.fiveHour?.resetsAt || limitsSnapshot.limits.sevenDay?.resetsAt);
    if (!raw)
        return null;
    const ts = Date.parse(raw);
    if (!Number.isFinite(ts) || ts <= Date.now())
        return null;
    return ts + 15_000;
};

const hydrateComboWithState = (combo, stateMap) => {
    const now = Date.now();
    const cState = stateMap[combo.id] || { steps: {}, activeStepId: null, totalSwitches: 0, lastSwitchedAt: null };
    const stepsState = {};
    for (const step of combo.steps) {
        const st = cState.steps?.[step.id] || {};
        const trippedUntil = typeof st.trippedUntil === 'number' && st.trippedUntil > now ? st.trippedUntil : null;
        stepsState[step.id] = {
            consecutiveErrors: trippedUntil === null && st.trippedUntil ? 0 : (st.consecutiveErrors || 0),
            lastError: st.lastError || null,
            lastErrorAt: st.lastErrorAt || null,
            trippedUntil,
            trippedReason: trippedUntil ? (st.trippedReason || null) : null,
            resetsAt: st.resetsAt || null,
            cooldownRemainingSec: trippedUntil ? Math.ceil((trippedUntil - now) / 1000) : 0,
        };
    }
    return {
        ...combo,
        state: {
            activeStepId: cState.activeStepId || combo.steps[0]?.id || null,
            manualStepId: cState.manualStepId || null,
            totalSwitches: cState.totalSwitches || 0,
            lastSwitchedAt: cState.lastSwitchedAt || null,
            steps: stepsState,
        },
    };
};

export const modelRouterService = {
    listCombos(provider = null) {
        const combos = readCombosRaw();
        const stateMap = readStateMap();
        const filtered = provider ? combos.filter((c) => c.provider === provider) : combos;
        return filtered.map((c) => hydrateComboWithState(c, stateMap));
    },

    listComboOptions(provider) {
        const combos = this.listCombos(provider);
        return combos.map((combo) => {
            const chain = combo.steps.map((s) => s.label || s.modelId).join(' -> ');
            const activeStep = combo.steps.find((s) => s.id === combo.state?.activeStepId) || combo.steps[0];
            return {
                value: combo.id,
                label: combo.name,
                description: `Router (${activeStep?.label || activeStep?.modelId || '?'}): ${chain}`,
                isCustom: false,
                isCombo: true,
                comboId: combo.id,
            };
        });
    },

    listEvents(limit = 50) {
        const n = Math.max(1, Math.min(60, Number(limit) || 50));
        return readEventsRaw().slice(0, n);
    },

    clearEvents() {
        appConfigDb.set(COMBO_EVENTS_CONFIG_KEY, '[]');
        return { cleared: true };
    },

    getCombo(comboId) {
        if (!comboId)
            return null;
        const combos = readCombosRaw();
        const found = combos.find((c) => c.id === comboId);
        if (!found)
            return null;
        return hydrateComboWithState(found, readStateMap());
    },

    createCombo(payload) {
        const combos = readCombosRaw();
        const created = normalizeComboInput(payload);
        combos.push(created);
        writeCombosRaw(combos);
        return hydrateComboWithState(created, readStateMap());
    },

    updateCombo(comboId, payload) {
        const combos = readCombosRaw();
        const idx = combos.findIndex((c) => c.id === comboId);
        if (idx === -1) {
            throw new AppError('Combo not found.', { code: 'COMBO_NOT_FOUND', statusCode: 404 });
        }
        const updated = normalizeComboInput(payload, combos[idx]);
        combos[idx] = updated;
        writeCombosRaw(combos);
        return hydrateComboWithState(updated, readStateMap());
    },

    deleteCombo(comboId) {
        const combos = readCombosRaw();
        const idx = combos.findIndex((c) => c.id === comboId);
        if (idx === -1) {
            throw new AppError('Combo not found.', { code: 'COMBO_NOT_FOUND', statusCode: 404 });
        }
        const [removed] = combos.splice(idx, 1);
        writeCombosRaw(combos);
        const stateMap = readStateMap();
        delete stateMap[comboId];
        writeStateMap(stateMap);
        return removed;
    },

    resetComboState(comboId) {
        const combo = this.getCombo(comboId);
        if (!combo) {
            throw new AppError('Combo not found.', { code: 'COMBO_NOT_FOUND', statusCode: 404 });
        }
        const stateMap = readStateMap();
        delete stateMap[comboId];
        writeStateMap(stateMap);
        appendComboEvent({ type: 'reset', comboId, comboName: combo.name, message: 'Combo state reset to step #1' });
        return hydrateComboWithState(combo, stateMap);
    },

    switchComboStep(comboId, stepId, reason = 'manual switch') {
        const combos = readCombosRaw();
        const combo = combos.find((c) => c.id === comboId);
        if (!combo) {
            throw new AppError('Combo not found.', { code: 'COMBO_NOT_FOUND', statusCode: 404 });
        }
        const step = combo.steps.find((s) => s.id === stepId);
        if (!step) {
            throw new AppError('Step not found in combo.', { code: 'STEP_NOT_FOUND', statusCode: 404 });
        }
        const stateMap = readStateMap();
        const cState = stateMap[comboId] || { steps: {}, activeStepId: null, totalSwitches: 0, lastSwitchedAt: null };
        const prevId = cState.activeStepId;
        cState.activeStepId = step.id;
        cState.manualStepId = step.id === combo.steps[0]?.id ? null : step.id;
        cState.totalSwitches = (cState.totalSwitches || 0) + (prevId !== step.id ? 1 : 0);
        cState.lastSwitchedAt = new Date().toISOString();
        if (cState.steps?.[step.id]) {
            cState.steps[step.id].trippedUntil = null;
            cState.steps[step.id].trippedReason = null;
            cState.steps[step.id].consecutiveErrors = 0;
        }
        stateMap[comboId] = cState;
        writeStateMap(stateMap);
        appendComboEvent({
            type: 'manual_switch',
            comboId,
            comboName: combo.name,
            toStepId: step.id,
            toLabel: step.label || step.modelId,
            message: `Switched to ${step.label || step.modelId} (${reason})`,
        });
        return hydrateComboWithState(combo, stateMap);
    },

    async selectStepForCombo(combo, excludeStepIds = new Set(), { sessionId = null } = {}) {
        const stateMap = readStateMap();
        const now = Date.now();
        let stateDirty = false;
        const cState = stateMap[combo.id] || { steps: {}, activeStepId: null, totalSwitches: 0, lastSwitchedAt: null };
        if (!cState.steps)
            cState.steps = {};

        // Gather distinct Claude account IDs needed by candidate steps
        const accountSnapshots = new Map();
        const neededAccounts = new Set();
        for (const s of combo.steps) {
            if (!excludeStepIds.has(s.id) && s.checkOAuthLimits && (s.maxFiveHourPct != null || s.maxSevenDayPct != null || s.switchOnLimitError)) {
                neededAccounts.add(s.accountId || 'default');
            }
        }
        await Promise.all([...neededAccounts].map(async (acctId) => {
            const snap = await getClaudeLimitsSnapshot({ forceRefresh: false, accountId: acctId }).catch(() => null);
            accountSnapshots.set(acctId, snap);
        }));

        // If user manually pinned a reserve step (until reset/manual switch back), honor it unless excluded or tripped
        if (cState.manualStepId && !excludeStepIds.has(cState.manualStepId)) {
            const manualIdx = combo.steps.findIndex((s) => s.id === cState.manualStepId);
            if (manualIdx !== -1) {
                const mStep = combo.steps[manualIdx];
                const mSt = cState.steps[mStep.id];
                if (!mSt?.trippedUntil || mSt.trippedUntil <= now) {
                    return { step: mStep, index: manualIdx, skippedReasons: [], allExhausted: false, accountSnapshots };
                }
            }
        }

        // If a task is currently locked to a reserve step in this session (waitReserveTaskFinish), keep it until task finishes!
        if (sessionId && combo.waitReserveTaskFinish !== false && cState.sessionLocks?.[sessionId]) {
            const lock = cState.sessionLocks[sessionId];
            if (lock.until > now && !excludeStepIds.has(lock.stepId)) {
                const lockedIdx = combo.steps.findIndex((s) => s.id === lock.stepId);
                if (lockedIdx !== -1) {
                    return { step: combo.steps[lockedIdx], index: lockedIdx, skippedReasons: [], allExhausted: false, accountSnapshots, lockedToReserve: true };
                }
            }
        }

        const skippedReasons = [];
        for (let i = 0; i < combo.steps.length; i += 1) {
            const step = combo.steps[i];
            if (excludeStepIds.has(step.id))
                continue;

            const st = cState.steps[step.id];
            if (st?.trippedUntil) {
                if (st.trippedUntil > now) {
                    const mins = Math.max(1, Math.ceil((st.trippedUntil - now) / 60000));
                    skippedReasons.push({ stepId: step.id, modelId: step.modelId, reason: `${st.trippedReason || 'cooldown'} (${mins}m left)` });
                    continue;
                }
                else {
                    st.trippedUntil = null;
                    st.trippedReason = null;
                    st.resetsAt = null;
                    st.consecutiveErrors = 0;
                    stateDirty = true;
                }
            }

            const limitsSnapshot = accountSnapshots.get(step.accountId || 'default') || null;
            if (step.checkOAuthLimits && limitsSnapshot) {
                if (!limitsSnapshot.ok && (limitsSnapshot.error?.status === 403 || limitsSnapshot.error?.code === 'oauth_not_allowed_for_organization') && step.switchOnLimitError) {
                    skippedReasons.push({ stepId: step.id, modelId: step.modelId, reason: `Claude OAuth disabled (${limitsSnapshot.error.status})` });
                    continue;
                }
                if (limitsSnapshot.ok && limitsSnapshot.limits) {
                    const fiveHour = limitsSnapshot.limits.fiveHour?.utilization;
                    const sevenDay = limitsSnapshot.limits.sevenDay?.utilization;
                    let limitHit = null;
                    let preferSeven = false;
                    if (step.maxFiveHourPct != null && typeof fiveHour === 'number' && fiveHour >= step.maxFiveHourPct) {
                        limitHit = `5h limit ${Math.round(fiveHour)}% >= ${step.maxFiveHourPct}%`;
                    }
                    else if (step.maxSevenDayPct != null && typeof sevenDay === 'number' && sevenDay >= step.maxSevenDayPct) {
                        limitHit = `7d limit ${Math.round(sevenDay)}% >= ${step.maxSevenDayPct}%`;
                        preferSeven = true;
                    }
                    if (limitHit) {
                        const resetTs = parseResetTimestampMs(limitsSnapshot, preferSeven);
                        if (resetTs) {
                            cState.steps[step.id] = {
                                ...(st || {}),
                                trippedUntil: resetTs,
                                trippedReason: limitHit,
                                resetsAt: new Date(resetTs).toISOString(),
                            };
                            stateDirty = true;
                        }
                        skippedReasons.push({ stepId: step.id, modelId: step.modelId, reason: limitHit });
                        continue;
                    }
                }
            }

            if (stateDirty) {
                stateMap[combo.id] = cState;
                writeStateMap(stateMap);
            }
            return { step, index: i, skippedReasons, allExhausted: false, accountSnapshots };
        }

        if (stateDirty) {
            stateMap[combo.id] = cState;
            writeStateMap(stateMap);
        }

        const fallbackIndex = combo.steps.findIndex((s) => !excludeStepIds.has(s.id));
        if (fallbackIndex !== -1) {
            return { step: combo.steps[fallbackIndex], index: fallbackIndex, skippedReasons, allExhausted: true, accountSnapshots };
        }
        return { step: null, index: -1, skippedReasons, allExhausted: true, accountSnapshots };
    },

    markStepActive(comboId, stepId, { sessionId = null, isReserve = false, comboName = null, stepLabel = null, reason = null } = {}) {
        const stateMap = readStateMap();
        const cState = stateMap[comboId] || { steps: {}, activeStepId: null, totalSwitches: 0, lastSwitchedAt: null };
        const changed = cState.activeStepId && cState.activeStepId !== stepId;
        if (changed) {
            cState.totalSwitches = (cState.totalSwitches || 0) + 1;
            cState.lastSwitchedAt = new Date().toISOString();
            appendComboEvent({
                type: 'switch',
                comboId,
                comboName: comboName || comboId,
                fromStepId: cState.activeStepId,
                toStepId: stepId,
                toLabel: stepLabel || stepId,
                reason: reason || 'step change',
                message: `${comboName || comboId}: switched to ${stepLabel || stepId}${reason ? ` (${reason})` : ''}`,
            });
        }
        cState.activeStepId = stepId;
        if (sessionId && isReserve) {
            if (!cState.sessionLocks)
                cState.sessionLocks = {};
            cState.sessionLocks[sessionId] = { stepId, until: Date.now() + 2 * 3600_000 };
        }
        stateMap[comboId] = cState;
        writeStateMap(stateMap);
    },

    async recordStepSuccess(combo, step, { sessionId = null } = {}) {
        const stateMap = readStateMap();
        const cState = stateMap[combo.id] || { steps: {}, activeStepId: step.id, totalSwitches: 0, lastSwitchedAt: null };
        if (!cState.steps)
            cState.steps = {};
        cState.steps[step.id] = {
            consecutiveErrors: 0,
            lastError: null,
            lastErrorAt: null,
            trippedUntil: null,
            trippedReason: null,
            resetsAt: null,
        };
        if (sessionId && cState.sessionLocks?.[sessionId]) {
            delete cState.sessionLocks[sessionId];
        }
        cState.activeStepId = step.id;

        // Check if we finished a task on a reserve step and primary's reset time has passed -> auto-return for NEXT task!
        let autoReturnedTo = null;
        const primary = combo.steps[0];
        if (combo.autoReturnOnReset !== false && primary && step.id !== primary.id && !cState.manualStepId) {
            const pState = cState.steps[primary.id];
            const now = Date.now();
            const resetPassed = !pState?.trippedUntil || pState.trippedUntil <= now;
            if (resetPassed) {
                let primaryReady = true;
                if (primary.checkOAuthLimits) {
                    const snap = await getClaudeLimitsSnapshot({ forceRefresh: false, accountId: primary.accountId || 'default' }).catch(() => null);
                    if (snap && !snap.ok && (snap.error?.status === 403 || snap.error?.status === 401)) {
                        primaryReady = false;
                    }
                    else if (snap?.ok && snap.limits) {
                        const fh = snap.limits.fiveHour?.utilization;
                        const sd = snap.limits.sevenDay?.utilization;
                        if (primary.maxFiveHourPct != null && typeof fh === 'number' && fh >= primary.maxFiveHourPct)
                            primaryReady = false;
                        if (primary.maxSevenDayPct != null && typeof sd === 'number' && sd >= primary.maxSevenDayPct)
                            primaryReady = false;
                    }
                }
                if (primaryReady) {
                    cState.steps[primary.id] = {
                        consecutiveErrors: 0,
                        lastError: null,
                        lastErrorAt: null,
                        trippedUntil: null,
                        trippedReason: null,
                        resetsAt: null,
                    };
                    cState.activeStepId = primary.id;
                    cState.totalSwitches = (cState.totalSwitches || 0) + 1;
                    cState.lastSwitchedAt = new Date().toISOString();
                    autoReturnedTo = primary;
                    appendComboEvent({
                        type: 'auto_return',
                        comboId: combo.id,
                        comboName: combo.name,
                        fromStepId: step.id,
                        toStepId: primary.id,
                        toLabel: primary.label || primary.modelId,
                        message: `${combo.name}: reserve finished task & primary limit reset -> returning to ${primary.label || primary.modelId}`,
                    });
                }
            }
        }

        stateMap[combo.id] = cState;
        writeStateMap(stateMap);
        return { autoReturnedTo };
    },

    async recordStepError(combo, step, errorMessage, { sessionId = null } = {}) {
        const stateMap = readStateMap();
        const cState = stateMap[combo.id] || { steps: {}, activeStepId: step.id, totalSwitches: 0, lastSwitchedAt: null };
        if (!cState.steps)
            cState.steps = {};
        if (sessionId && cState.sessionLocks?.[sessionId]) {
            delete cState.sessionLocks[sessionId];
        }
        const prev = cState.steps[step.id] || {};
        const nextErrors = (prev.consecutiveErrors || 0) + 1;
        const isLimit = isLimitOrQuotaErrorText(errorMessage);
        const shouldTripByLimit = isLimit && step.switchOnLimitError;
        const shouldTripByCount = nextErrors >= (step.maxConsecutiveErrors || 3);
        const tripped = shouldTripByLimit || shouldTripByCount;

        let resetTs = null;
        if (tripped && isLimit && step.checkOAuthLimits) {
            const snap = await getClaudeLimitsSnapshot({ forceRefresh: false, accountId: step.accountId || 'default' }).catch(() => null);
            resetTs = parseResetTimestampMs(snap, false);
        }

        const cooldownMs = (combo.cooldownMinutes ?? 30) * 60 * 1000;
        const trippedUntil = tripped
            ? (resetTs || (cooldownMs > 0 ? Date.now() + cooldownMs : Date.now() + 365 * 24 * 3600 * 1000))
            : null;
        const reason = shouldTripByLimit
            ? 'limit/quota error'
            : (shouldTripByCount ? `${nextErrors}/${step.maxConsecutiveErrors || 3} consecutive errors` : `error ${nextErrors}/${step.maxConsecutiveErrors || 3}`);

        cState.steps[step.id] = {
            consecutiveErrors: nextErrors,
            lastError: String(errorMessage || 'Error').slice(0, 400),
            lastErrorAt: new Date().toISOString(),
            trippedUntil,
            trippedReason: tripped ? reason : null,
            resetsAt: resetTs ? new Date(resetTs).toISOString() : null,
        };
        if (cState.manualStepId === step.id && tripped) {
            cState.manualStepId = null;
        }
        stateMap[combo.id] = cState;
        writeStateMap(stateMap);
        if (tripped) {
            appendComboEvent({
                type: 'tripped',
                comboId: combo.id,
                comboName: combo.name,
                stepId: step.id,
                label: step.label || step.modelId,
                reason,
                resetsAt: cState.steps[step.id].resetsAt,
                message: `${combo.name}: ${step.label || step.modelId} tripped (${reason})`,
            });
        }
        return {
            tripped,
            consecutiveErrors: nextErrors,
            maxConsecutiveErrors: step.maxConsecutiveErrors || 3,
            isLimit,
            reason,
        };
    },
};
