import { keysToTry, splitKeys } from './key-list.js';
import { restrictCatalog } from '../../production/production.db.js';
import { appConfigDb, providerModelsDb, sessionsDb } from '../../../modules/database/index.js';
import { providerRegistry } from '../../../modules/providers/provider.registry.js';
import { providerCapabilitiesService } from '../../../modules/providers/services/provider-capabilities.service.js';
import { isComboModelId, modelRouterService } from '../../../modules/providers/services/model-router.service.js';
import { AppError } from '../../../shared/utils.js';
/**
 * `app_config` key of one provider's "use only my models" flag. It is app-wide
 * like the custom rows it filters, which carry no user id either.
 */
const customModelsOnlyConfigKey = (provider) => (`provider_models_custom_only:${provider}`);
/**
 * Converts a stored custom row into a catalog option.
 *
 * `effort` is emitted in the same shape predefined models use, so the composer
 * and every runtime's effort validation treat declared levels identically.
 * Rows without declared levels omit `effort` on purpose: the composer then
 * hides Reasoning and runtimes send no effort, instead of guessing levels the
 * model might reject.
 */
const toCustomProviderModelOption = (record) => ({
    value: record.modelId,
    label: record.model,
    recordId: record.recordId,
    isCustom: true,
    ...(record.config?.baseUrl ? { baseUrl: record.config.baseUrl } : {}),
    ...(record.config?.authType ? { authType: record.config.authType } : {}),
    hasApiKey: Boolean(record.config?.apiKey),
    hasApiConfig: Boolean(record.config?.baseUrl || record.config?.apiKey),
    ...(record.effort
        ? {
            effort: {
                ...(record.effort.default ? { default: record.effort.default } : {}),
                values: record.effort.values.map((value) => ({ value })),
            },
        }
        : {}),
});
/**
 * Effort levels a custom model of this provider may declare, weakest first:
 * the levels its runtime can pass on, from the capability matrix. Empty
 * (Cursor) means no effort support at all.
 *
 * Deliberately not derived from the predefined models: OpenCode narrows its
 * catalog to the upstream providers this machine has connected, and only its
 * OpenCode Go models declare effort, so a catalog-derived set would vanish for
 * Zen, Anthropic, or OpenAI users and change with unrelated credentials.
 */
const readCustomModelEffortLevels = (provider) => (providerCapabilitiesService.getProviderCapabilities(provider).effortLevels);
/**
 * Builds the catalog every picker, command, and runtime reads.
 *
 * Built-in models come first, then custom ones. With `customModelsOnly` set the
 * built-ins are left out and the first custom model becomes the default, so a
 * provider pointed at a gateway lists only what that gateway serves. The flag
 * only applies while at least one custom model exists: an empty catalog would
 * leave the composer and the runtimes with no model at all.
 *
 * A custom row whose id later became a built-in (a user added a new model by
 * hand, then an update shipped it) is left out while the built-ins are listed:
 * ids must stay unique in a picker, and lookups already found the built-in
 * first. The row is kept, so it returns if the built-in is ever removed.
 */
const buildComboCatalogOptions = (provider) => {
    try {
        const effortLevels = readCustomModelEffortLevels(provider);
        const comboEffort = effortLevels.length > 0
            ? {
                default: effortLevels.includes('high') ? 'high' : effortLevels[0],
                values: effortLevels.map((value) => ({ value })),
            }
            : undefined;
        return modelRouterService.listComboOptions(provider).map((opt) => ({
            ...opt,
            ...(comboEffort ? { effort: comboEffort } : {}),
        }));
    } catch {
        return [];
    }
};
const mergeProviderModels = (provider, predefined, custom, customModelsOnly) => {
    const customOptions = custom.map(toCustomProviderModelOption);
    const comboOptions = buildComboCatalogOptions(provider);
    const listOnlyCustomModels = customModelsOnly && customOptions.length > 0;
    const builtInIds = new Set(predefined.OPTIONS.map((option) => option.value));
    const baseOptions = listOnlyCustomModels
        ? customOptions
        : [
            ...predefined.OPTIONS.map((option) => ({ ...option, isCustom: false })),
            ...customOptions.filter((option) => !builtInIds.has(option.value)),
        ];
    return {
        OPTIONS: [
            ...baseOptions,
            ...comboOptions,
        ],
        DEFAULT: listOnlyCustomModels ? customOptions[0].value : predefined.DEFAULT,
        // Copied so no caller can mutate the shared capability matrix.
        EFFORT_LEVELS: [...readCustomModelEffortLevels(provider)],
        CUSTOM_MODELS_ONLY: customModelsOnly,
    };
};
const normalizeCustomModelConfig = (config) => {
    if (config === undefined) return undefined;
    if (config === null) return null;
    const out = {};
    if (config.baseUrl !== undefined) {
        out.baseUrl = typeof config.baseUrl === 'string' ? config.baseUrl.trim() : '';
    }
    if (config.apiKey !== undefined) {
        out.apiKey = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
    }
    if (config.authType === 'api_key' || config.authType === 'auth_token') {
        out.authType = config.authType;
    }
    return out;
};
const normalizeCustomModelInput = (input) => ({
    id: input.id.trim(),
    model: input.model.trim(),
    ...(input.effort === undefined ? {} : { effort: input.effort }),
    ...(input.config === undefined ? {} : { config: normalizeCustomModelConfig(input.config) }),
});
export const buildCustomModelRuntimeEnv = (provider, config) => {
    if (!config) return null;
    const env = {};
    if (provider === 'claude') {
        if (config.baseUrl) env.ANTHROPIC_BASE_URL = config.baseUrl;
        const key = keysToTry(config.apiKey)[0];
        if (key) {
            if (config.authType === 'api_key') {
                env.ANTHROPIC_API_KEY = key;
                env.ANTHROPIC_AUTH_TOKEN = null;
            } else {
                env.ANTHROPIC_AUTH_TOKEN = key;
                env.ANTHROPIC_API_KEY = null;
            }
        }
    } else if (provider === 'codex') {
        if (config.baseUrl) env.OPENAI_BASE_URL = config.baseUrl;
        const key = keysToTry(config.apiKey)[0];
        if (key) env.OPENAI_API_KEY = key;
    }
    return Object.keys(env).length > 0 ? env : null;
};
const probeModelEndpoint = async ({ provider, modelId, baseUrl, apiKey, authType }) => {
    const started = Date.now();
    const isClaude = provider === 'claude';
    const root = (baseUrl || (isClaude ? 'https://api.anthropic.com' : 'https://api.openai.com/v1')).replace(/\/+$/, '');
    let url = root;
    const headers = { 'Content-Type': 'application/json' };
    let body = null;
    if (isClaude) {
        if (url.endsWith('/v1/messages')) {
            // keep
        } else if (url.endsWith('/v1')) {
            url = `${url}/messages`;
        } else {
            url = `${url}/v1/messages`;
        }
        headers['anthropic-version'] = '2023-06-01';
        if (apiKey) {
            if (authType === 'api_key') headers['x-api-key'] = apiKey;
            else headers['Authorization'] = `Bearer ${apiKey}`;
        }
        body = JSON.stringify({ model: modelId, max_tokens: 4, messages: [{ role: 'user', content: 'ping' }] });
    } else {
        if (!url.endsWith('/chat/completions')) {
            url = url.endsWith('/v1') ? `${url}/chat/completions` : `${url}/v1/chat/completions`;
        }
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
        body = JSON.stringify({ model: modelId, max_tokens: 4, messages: [{ role: 'user', content: 'ping' }] });
    }
    try {
        const resp = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(12_000) });
        const latencyMs = Date.now() - started;
        const text = await resp.text();
        let data = null;
        try { data = JSON.parse(text); } catch {}
        if (resp.ok) {
            return { ok: true, status: resp.status, latencyMs, url, model: data?.model || modelId, message: `OK (${resp.status}) in ${latencyMs}ms` };
        }
        const errMsg = data?.error?.message || data?.message || text.slice(0, 220) || `HTTP ${resp.status}`;
        return { ok: false, status: resp.status, latencyMs, url, model: modelId, message: errMsg };
    } catch (err) {
        return { ok: false, status: 0, latencyMs: Date.now() - started, url, model: modelId, message: err instanceof Error ? err.message : String(err) };
    }
};
const assertEffortLevelsSupported = (provider, input) => {
    const declaredLevels = input.effort?.values ?? [];
    if (declaredLevels.length === 0) {
        return;
    }
    const supportedLevels = readCustomModelEffortLevels(provider);
    if (supportedLevels.length === 0) {
        throw new AppError(`${provider} models do not support reasoning effort.`, {
            code: 'MODEL_EFFORT_NOT_SUPPORTED',
            statusCode: 400,
        });
    }
    const unsupportedLevel = declaredLevels.find((level) => !supportedLevels.includes(level));
    if (unsupportedLevel) {
        throw new AppError(`"${unsupportedLevel}" is not a ${provider} effort level. Use one of: ${supportedLevels.join(', ')}.`, {
            code: 'INVALID_MODEL_EFFORT',
            statusCode: 400,
        });
    }
};
const isUniqueConstraintError = (error) => (error !== null
    && error !== undefined
    && typeof error === 'object'
    && 'code' in error
    && String(error.code).startsWith('SQLITE_CONSTRAINT'));
/**
 * Creates the provider model application service used by Providers routes,
 * Commands, and provider runtimes.
 *
 * Curated adapter definitions stay source-controlled and are merged at read
 * time with custom SQLite rows. This deliberately has no predefined-model
 * persistence, memory cache, disk cache, TTL, or provider-native discovery.
 * Tests inject a small custom-model store through the same boundary.
 */
export const createProviderModelsService = (dependencies = {}) => {
    const resolveProvider = dependencies.resolveProvider ?? providerRegistry.resolveProvider;
    const catalog = dependencies.catalog ?? providerModelsDb;
    const sessions = dependencies.sessions ?? sessionsDb;
    const settings = dependencies.settings ?? appConfigDb;
    const isCustomModelsOnly = (provider) => (settings.get(customModelsOnlyConfigKey(provider)) === 'true');
    /** Merges the adapter catalog with the provider's stored custom rows and flag. */
    // restrictCatalog: inside a user's own instance (Production Server mode) only the models of their group are listed.
    const readMergedCatalog = (provider, predefined) => restrictCatalog(provider, mergeProviderModels(provider, predefined, catalog.listCustomProviderModels(provider), isCustomModelsOnly(provider)));
    const getProviderModels = async (provider) => {
        const predefined = await resolveProvider(provider).models.getSupportedModels();
        return readMergedCatalog(provider, predefined);
    };
    /**
     * Turns "use only my models" on or off for one provider and returns the
     * catalog it produces. Turning it on with no custom models is allowed: the
     * built-ins stay listed until the first custom model is added.
     */
    const setCustomModelsOnly = async (provider, enabled) => {
        const predefined = await resolveProvider(provider).models.getSupportedModels();
        settings.set(customModelsOnlyConfigKey(provider), enabled ? 'true' : 'false');
        return readMergedCatalog(provider, predefined);
    };
    const getCurrentActiveModel = async (provider, sessionId) => resolveProvider(provider).models.getCurrentActiveModel(sessionId);
    const readCustomModel = (provider, recordId) => {
        const existing = catalog.getCustomProviderModel(provider, recordId);
        if (!existing) {
            throw new AppError('Model not found.', {
                code: 'MODEL_NOT_FOUND',
                statusCode: 404,
            });
        }
        return existing;
    };
    const normEndpoint = (url) => String(url || '').trim().replace(/\/+$/, '').toLowerCase();
    /** Saved config (key, auth type) of another custom model on the same endpoint, if any has a key. */
    const findEndpointConfig = (provider, baseUrl) => (normEndpoint(baseUrl)
        ? catalog.listCustomProviderModels(provider).map((record) => record.config).find((config) => config?.apiKey && normEndpoint(config.baseUrl) === normEndpoint(baseUrl)) || null
        : null);
    const assertModelIdAvailable = (provider, predefined, modelId, currentRecordId) => {
        const customOwner = catalog.findCustomProviderModelByModelId(provider, modelId);
        // A row keeping its own id stays editable even after a built-in took that
        // id: with custom-models-only on it is still listed, and renaming it must
        // not be refused because of an update the user had no part in.
        if (customOwner && customOwner.recordId === currentRecordId) {
            return;
        }
        if (customOwner || predefined.OPTIONS.some((option) => option.value === modelId)) {
            throw new AppError(`A ${provider} model with this ID already exists.`, {
                code: 'MODEL_ID_ALREADY_EXISTS',
                statusCode: 409,
            });
        }
    };
    const createCustomModel = async (provider, input) => {
        const predefined = await resolveProvider(provider).models.getSupportedModels();
        const normalized = normalizeCustomModelInput(input);
        // The key is entered once per endpoint: a new model on it reuses the saved one.
        // Without any key the CLI would send the user's own account token to that URL, so refuse.
        if (normalized.config?.baseUrl && !normalized.config.apiKey) {
            const saved = findEndpointConfig(provider, normalized.config.baseUrl);
            if (!saved) {
                throw new AppError('An API key is required for a custom endpoint.', { code: 'API_KEY_REQUIRED', statusCode: 400 });
            }
            normalized.config = { ...normalized.config, apiKey: saved.apiKey, authType: normalized.config.authType || saved.authType };
        }
        // The same model under another endpoint (e.g. a Codex login and an API key): the picker needs a unique value,
        // so the copy gets `id#n` and the id the gateway knows is kept in config.upstreamId.
        if (normalized.config?.baseUrl && (predefined.OPTIONS.some((option) => option.value === normalized.id) || catalog.findCustomProviderModelByModelId(provider, normalized.id))) {
            const upstreamId = normalized.id;
            const taken = (id) => catalog.findCustomProviderModelByModelId(provider, id) || predefined.OPTIONS.some((option) => option.value === id);
            let n = 2;
            while (taken(`${upstreamId}#${n}`))
                n++;
            normalized.id = `${upstreamId}#${n}`;
            normalized.config = { ...normalized.config, upstreamId };
        }
        assertModelIdAvailable(provider, predefined, normalized.id);
        assertEffortLevelsSupported(provider, normalized);
        try {
            const created = catalog.createCustomProviderModel(provider, normalized);
            return {
                model: toCustomProviderModelOption(created),
                models: readMergedCatalog(provider, predefined),
            };
        }
        catch (error) {
            if (isUniqueConstraintError(error)) {
                throw new AppError(`A ${provider} model with this ID already exists.`, {
                    code: 'MODEL_ID_ALREADY_EXISTS',
                    statusCode: 409,
                });
            }
            throw error;
        }
    };
    const updateCustomModel = async (provider, recordId, input) => {
        const predefined = await resolveProvider(provider).models.getSupportedModels();
        const existing = readCustomModel(provider, recordId);
        const rawNormalized = normalizeCustomModelInput(input);
        const mergedConfig = rawNormalized.config === undefined
            ? existing.config
            : (rawNormalized.config === null
                ? null
                : {
                    ...(existing.config || {}),
                    ...rawNormalized.config,
                    apiKey: rawNormalized.config.apiKey === undefined ? existing.config?.apiKey : rawNormalized.config.apiKey,
                });
        const normalized = { ...rawNormalized, config: mergedConfig };
        // A renamed copy is a plain model now: the gateway must get the new id, not the old upstream one.
        if (normalized.config?.upstreamId && normalized.id !== existing.modelId)
            normalized.config = Object.fromEntries(Object.entries(normalized.config).filter(([key]) => key !== 'upstreamId'));
        assertModelIdAvailable(provider, predefined, normalized.id, recordId);
        assertEffortLevelsSupported(provider, normalized);
        try {
            const updated = catalog.updateCustomProviderModel(provider, recordId, normalized);
            if (!updated) {
                throw new AppError('Model not found.', {
                    code: 'MODEL_NOT_FOUND',
                    statusCode: 404,
                });
            }
            return {
                model: toCustomProviderModelOption(updated),
                models: readMergedCatalog(provider, predefined),
            };
        }
        catch (error) {
            if (isUniqueConstraintError(error)) {
                throw new AppError(`A ${provider} model with this ID already exists.`, {
                    code: 'MODEL_ID_ALREADY_EXISTS',
                    statusCode: 409,
                });
            }
            throw error;
        }
    };
    const deleteCustomModel = async (provider, recordId) => {
        const predefined = await resolveProvider(provider).models.getSupportedModels();
        readCustomModel(provider, recordId);
        // Sessions on the deleted model move to the default of the catalog left
        // behind: the first remaining custom model (the new DEFAULT) while only
        // custom models are listed, or the built-in default once none remain.
        const fallbackModelId = mergeProviderModels(provider, predefined, catalog.listCustomProviderModels(provider).filter((record) => record.recordId !== recordId), isCustomModelsOnly(provider)).DEFAULT;
        const removed = catalog.deleteCustomProviderModel(provider, recordId, fallbackModelId);
        if (!removed) {
            throw new AppError('Model not found.', {
                code: 'MODEL_NOT_FOUND',
                statusCode: 404,
            });
        }
        return {
            model: toCustomProviderModelOption(removed),
            models: readMergedCatalog(provider, predefined),
        };
    };
    const readRecordedSessionSelection = (sessionId) => {
        const session = sessions.getSessionById(sessionId);
        if (!session) {
            return null;
        }
        return {
            model: session.model?.trim() || null,
            effort: session.effort?.trim() || null,
        };
    };
    /**
     * Records the model one session runs with.
     *
     * Called from the active-model route when the user picks a model and from
     * `chat.send` on every turn, so the row always matches what the session last
     * ran with. Sessions the app has not created yet (no row) are ignored rather
     * than treated as an error: the client keeps its own pending selection and
     * the value lands on the row with the first send.
     */
    const setSessionModel = (provider, sessionId, model) => {
        const normalizedSessionId = sessionId.trim();
        const normalizedModel = model.trim();
        if (!normalizedSessionId || !normalizedModel) {
            return null;
        }
        const recordedSelection = readRecordedSessionSelection(normalizedSessionId);
        if (!recordedSelection) {
            return null;
        }
        sessions.setSessionModel(normalizedSessionId, normalizedModel);
        return {
            provider,
            sessionId: normalizedSessionId,
            model: normalizedModel,
            effort: recordedSelection.effort,
            source: 'session',
        };
    };
    /**
     * Records the reasoning effort one session runs with.
     *
     * Like `setSessionModel`, this ignores an id that has not been allocated by
     * the session gateway yet. The websocket send path records it once the row
     * exists, so a pre-session composer choice is not lost.
     */
    const setSessionEffort = (provider, sessionId, effort) => {
        const normalizedSessionId = sessionId.trim();
        const normalizedEffort = effort.trim();
        if (!normalizedSessionId || !normalizedEffort) {
            return null;
        }
        if (!readRecordedSessionSelection(normalizedSessionId)) {
            return null;
        }
        sessions.setSessionEffort(normalizedSessionId, normalizedEffort);
        return {
            provider,
            sessionId: normalizedSessionId,
            effort: normalizedEffort,
            source: 'session',
        };
    };
    /**
     * Records the permission mode one session runs with.
     *
     * Like `setSessionEffort`, this ignores an id without a session row. A mode
     * the provider does not offer is ignored too, so the row only ever holds a
     * mode the composer can show again.
     */
    const setSessionPermissionMode = (provider, sessionId, permissionMode) => {
        const normalizedSessionId = sessionId.trim();
        const row = normalizedSessionId ? sessions.getSessionById(normalizedSessionId) : null;
        // Checked against the session's own provider: the URL's can name another one.
        const rowProvider = (row?.provider || provider);
        if (!row || !providerCapabilitiesService.getProviderCapabilities(rowProvider).permissionModes.includes(permissionMode)) {
            return null;
        }
        sessions.setSessionPermissionMode(normalizedSessionId, permissionMode);
        return { provider: rowProvider, sessionId: normalizedSessionId, permissionMode, source: 'session' };
    };
    /**
     * Records the model, effort and permission mode a session runs with, from an
     * untrusted payload. Blank or missing values are skipped, so a partial
     * payload never clears what the row already holds.
     */
    const recordSessionSelection = (provider, sessionId, selection) => {
        if (typeof selection.model === 'string' && selection.model.trim()) {
            setSessionModel(provider, sessionId, selection.model);
        }
        if (typeof selection.effort === 'string' && selection.effort.trim()) {
            setSessionEffort(provider, sessionId, selection.effort);
        }
        if (typeof selection.permissionMode === 'string') {
            setSessionPermissionMode(provider, sessionId, selection.permissionMode);
        }
    };
    /** Whether the session has a row the selection setters can write to. */
    const hasSession = (sessionId) => Boolean(sessions.getSessionById(sessionId.trim()));
    /** The permission mode recorded on one session row, or null when none was. */
    const readSessionPermissionMode = (sessionId) => (sessions.getSessionById(sessionId.trim())?.permission_mode?.trim() || null);
    /**
     * What a new chat in a project starts with: the selection of the provider's
     * most recently active session there. Nulls mean the project has no answer
     * and the composer keeps its per-provider default.
     */
    const resolveProjectSelection = (provider, projectPath) => {
        const row = sessions.getLatestProjectSelection(projectPath, provider);
        return {
            provider,
            model: row?.model?.trim() || null,
            effort: row?.effort?.trim() || null,
            permissionMode: row?.permission_mode?.trim() || null,
        };
    };
    /**
     * Answers "which model is this session using?" for every display surface.
     *
     * Precedence, highest first:
     *   1. the model recorded on the session row;
     *   2. the provider's own session state for externally-created sessions;
     *   3. `requestedModel`, the client's current default;
     *   4. the source-controlled provider catalog default.
     */
    const getCustomModelRuntimeEnv = (provider, modelId) => {
        if (!modelId || isComboModelId(modelId)) return null;
        try {
            const record = catalog.findCustomProviderModelByModelId(provider, modelId);
            return buildCustomModelRuntimeEnv(provider, record?.config || null);
        } catch {
            return null;
        }
    };
    /** The model id the gateway receives: the real one for an `id#n` copy, otherwise the id itself. */
    const getUpstreamModelId = (provider, modelId) => {
        if (!modelId || isComboModelId(modelId)) return modelId;
        try {
            return catalog.findCustomProviderModelByModelId(provider, modelId)?.config?.upstreamId || modelId;
        }
        catch {
            return modelId;
        }
    };
    const testCustomModel = async (provider, payload = {}) => {
        const rawRecordId = payload.recordId;
        let stored = null;
        if (rawRecordId !== undefined && rawRecordId !== null && String(rawRecordId).trim() !== '') {
            stored = catalog.getCustomProviderModel(provider, Number(rawRecordId));
        }
        const modelId = (typeof payload.modelId === 'string' && payload.modelId.trim()) || stored?.modelId || '';
        if (!modelId) {
            throw new AppError('modelId is required to test a model.', { code: 'MODEL_ID_REQUIRED', statusCode: 400 });
        }
        if (!stored) {
            stored = catalog.findCustomProviderModelByModelId(provider, modelId);
        }
        const baseUrl = payload.baseUrl !== undefined ? String(payload.baseUrl || '').trim() : (stored?.config?.baseUrl || '');
        const apiKey = splitKeys(payload.apiKey !== undefined && String(payload.apiKey).trim() !== ''
            ? String(payload.apiKey).trim()
            : (stored?.config?.apiKey || (baseUrl && findEndpointConfig(provider, baseUrl)?.apiKey) || ''))[0] ?? '';
        const authType = payload.authType === 'api_key' || payload.authType === 'auth_token'
            ? payload.authType
            : (stored?.config?.authType || 'auth_token');
        return probeModelEndpoint({ provider, modelId, baseUrl, apiKey, authType });
    };
    /**
     * Lists the models an Anthropic- or OpenAI-compatible endpoint serves, from the server so
     * browser CORS rules don't apply and a key saved for that endpoint can be used.
     */
    const discoverEndpointModels = async (provider, payload = {}) => {
        if (provider !== 'claude' && provider !== 'codex') {
            throw new AppError('Only Claude and Codex models can use a custom endpoint.', { code: 'UNSUPPORTED_PROVIDER', statusCode: 400 });
        }
        const baseUrl = String(payload.baseUrl || '').trim().replace(/\/+$/, '');
        if (!/^https?:\/\/\S+$/i.test(baseUrl)) {
            throw new AppError('baseUrl must start with http:// or https://.', { code: 'INVALID_MODEL_CONFIG', statusCode: 400 });
        }
        const saved = findEndpointConfig(provider, baseUrl);
        const apiKey = splitKeys(String(payload.apiKey || '').trim() || saved?.apiKey || '')[0] ?? '';
        const isClaude = provider === 'claude';
        const url = isClaude && !/\/v1$/.test(baseUrl) ? `${baseUrl}/v1/models` : `${baseUrl}/models`;
        const headers = { Accept: 'application/json' };
        if (apiKey) {
            headers.Authorization = `Bearer ${apiKey}`;
            if (isClaude) headers['x-api-key'] = apiKey;
        }
        if (isClaude) headers['anthropic-version'] = '2023-06-01';
        let resp;
        try {
            resp = await fetch(url, { headers, signal: AbortSignal.timeout(12_000) });
        }
        catch (err) {
            throw new AppError(`Could not reach ${url}: ${err instanceof Error ? err.message : String(err)}`, { code: 'ENDPOINT_UNREACHABLE', statusCode: 502 });
        }
        const text = await resp.text();
        let data = null;
        try { data = JSON.parse(text); } catch { }
        if (!resp.ok) {
            const reason = data?.error?.message || data?.message || text.slice(0, 200) || 'no details';
            throw new AppError(`Listing models failed (HTTP ${resp.status}): ${reason}`, { code: 'ENDPOINT_ERROR', statusCode: 502 });
        }
        const list = Array.isArray(data) ? data : (data?.data || data?.models || []);
        const models = (Array.isArray(list) ? list : [])
            .map((m) => (typeof m === 'string' ? { id: m, name: m } : { id: m?.id || m?.name, name: m?.display_name || m?.name || m?.id }))
            .filter((m) => typeof m.id === 'string' && m.id)
            .slice(0, 2000);
        return { models, hasSavedKey: Boolean(saved) };
    };
    const resolveSessionModel = async (provider, options = {}) => {
        const normalizedSessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
        const normalizedRequestedModel = typeof options.requestedModel === 'string'
            ? options.requestedModel.trim()
            : '';
        if (normalizedSessionId) {
            const recordedSelection = readRecordedSessionSelection(normalizedSessionId);
            if (recordedSelection?.model) {
                return {
                    provider,
                    sessionId: normalizedSessionId,
                    model: recordedSelection.model,
                    effort: recordedSelection.effort,
                    source: 'session',
                };
            }
            const predefined = await resolveProvider(provider).models.getSupportedModels();
            const providerCatalog = readMergedCatalog(provider, predefined);
            const providerModel = await getCurrentActiveModel(provider, normalizedSessionId);
            const resolvedProviderModel = providerModel.model?.trim();
            // Adapters flag the built-in default they answer with when they know
            // nothing about the session; a session that really runs on that model
            // (e.g. Cursor's `auto`) is still a provider answer.
            if (resolvedProviderModel && !providerModel.isFallback) {
                return {
                    provider,
                    sessionId: normalizedSessionId,
                    model: resolvedProviderModel,
                    effort: recordedSelection?.effort ?? null,
                    source: 'provider',
                };
            }
            return {
                provider,
                sessionId: normalizedSessionId,
                model: normalizedRequestedModel || providerCatalog.DEFAULT,
                effort: recordedSelection?.effort ?? null,
                source: normalizedRequestedModel ? 'session' : 'default',
            };
        }
        if (normalizedRequestedModel) {
            return {
                provider,
                sessionId: null,
                model: normalizedRequestedModel,
                effort: null,
                source: 'session',
            };
        }
        const providerCatalog = await getProviderModels(provider);
        return {
            provider,
            sessionId: null,
            model: providerCatalog.DEFAULT,
            effort: null,
            source: 'default',
        };
    };
    /**
     * Picks the model one resumed provider run should use.
     *
     * Provider-global state is deliberately ignored because it must never
     * override the model explicitly selected in the composer.
     */
    const resolveResumeModel = async (provider, sessionId, requestedModel) => {
        void provider;
        const normalizedRequestedModel = typeof requestedModel === 'string' ? requestedModel.trim() : '';
        const normalizedSessionId = sessionId?.trim();
        if (!normalizedSessionId) {
            return normalizedRequestedModel || undefined;
        }
        const recordedModel = readRecordedSessionSelection(normalizedSessionId)?.model;
        if (recordedModel && isComboModelId(recordedModel) && normalizedRequestedModel && !isComboModelId(normalizedRequestedModel)) {
            return normalizedRequestedModel;
        }
        return recordedModel || normalizedRequestedModel || undefined;
    };
    return {
        getProviderModels,
        getCustomModelRuntimeEnv,
        getUpstreamModelId,
        testCustomModel,
        discoverEndpointModels,
        setCustomModelsOnly,
        createCustomModel,
        updateCustomModel,
        deleteCustomModel,
        setSessionModel,
        setSessionEffort,
        setSessionPermissionMode,
        recordSessionSelection,
        readSessionPermissionMode,
        hasSession,
        resolveProjectSelection,
        resolveSessionModel,
        resolveResumeModel,
    };
};
/** Shared Providers service used by routes, Commands, and provider runtimes. */
export const providerModelsService = createProviderModelsService();
//# sourceMappingURL=provider-models.service.js.map