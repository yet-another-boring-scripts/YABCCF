import express from 'express';
import { providerAuthService } from '../../modules/providers/services/provider-auth.service.js';
import { claudeSettingsPermissionsService } from '../../modules/providers/services/claude-settings-permissions.service.js';
import { providerCapabilitiesService } from '../../modules/providers/services/provider-capabilities.service.js';
import { providerCliService } from '../../modules/providers/services/provider-cli.service.js';
import { providerMcpService } from '../../modules/providers/services/mcp.service.js';
import { providerModelsService } from '../../modules/providers/services/provider-models.service.js';
import { getAllClaudeLimitsSnapshots, getClaudeLimitsSnapshot } from '../../modules/providers/services/claude-limits.service.js';
import { claudeAccountsService } from '../../modules/providers/services/claude-accounts.service.js';
import { pcBridgeService } from '../../modules/providers/services/pc-bridge.service.js';
import { telegramService } from '../../modules/providers/services/telegram.service.js';
import { hubOptionsService } from '../../modules/providers/services/hub-options.service.js';
import { marketplaceService } from '../../modules/providers/services/marketplace.service.js';
import { autonomousAgentService } from '../../modules/providers/services/autonomous-agent.service.js';
import { promptVaultService } from '../../modules/providers/services/prompt-vault.service.js';
import { agentPluginsService } from '../../modules/providers/services/agent-plugins.service.js';
import { summary as usageSummary } from '../../modules/providers/services/yabtsp-usage.service.js';
import { modelRouterService } from '../../modules/providers/services/model-router.service.js';
import { providerTokenUsageService } from '../../modules/providers/services/provider-token-usage.service.js';
import { providerSkillsService } from '../../modules/providers/services/skills.service.js';
import { sessionConversationsSearchService } from '../../modules/providers/services/session-conversations-search.service.js';
import { sideQuestionsService } from '../../modules/providers/services/side-questions.service.js';
import { sessionsService } from '../../modules/providers/services/sessions.service.js';
import { subagentParents } from '../../modules/providers/services/subagent-parents.service.js';
import { AppError, asyncHandler, createApiSuccessResponse, SIDE_QUESTION_ID_PATTERN } from '../../shared/index.js';
const router = express.Router();
function readPinUserId(req) {
    const userId = Number(req.user?.id);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
        throw new AppError('Authentication is required.', { code: 'UNAUTHORIZED', statusCode: 401 });
    }
    return userId;
}
const readPathParam = (value, name) => {
    if (typeof value === 'string') {
        return value;
    }
    if (Array.isArray(value) && typeof value[0] === 'string') {
        return value[0];
    }
    throw new AppError(`${name} path parameter is invalid.`, {
        code: 'INVALID_PATH_PARAMETER',
        statusCode: 400,
    });
};
const normalizeProviderParam = (value) => readPathParam(value, 'provider').trim().toLowerCase();
const SESSION_ID_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;
const parseSessionId = (value) => {
    const sessionId = readPathParam(value, 'sessionId').trim();
    if (!SESSION_ID_PATTERN.test(sessionId)) {
        throw new AppError('Invalid sessionId.', {
            code: 'INVALID_SESSION_ID',
            statusCode: 400,
        });
    }
    return sessionId;
};
const parseSideQuestionId = (value) => {
    const sideQuestionId = readPathParam(value, 'sideQuestionId').trim();
    if (!SIDE_QUESTION_ID_PATTERN.test(sideQuestionId)) {
        throw new AppError('Invalid sideQuestionId.', {
            code: 'INVALID_SIDE_QUESTION_ID',
            statusCode: 400,
        });
    }
    return sideQuestionId;
};
/** A workflow run id as the harness mints one (`wf_16fbf852-274`). */
const WORKFLOW_RUN_ID_PATTERN = /^wf_[A-Za-z0-9-]+$/;
/** A workflow agent id as the CLI mints one: `a` and sixteen hex digits. */
const WORKFLOW_AGENT_ID_PATTERN = /^a[0-9a-f]{16}$/;
// Both ids name a file under the session's transcript directory, so nothing
// outside these shapes may reach the filesystem.
const parseWorkflowRunId = (value) => {
    const runId = readPathParam(value, 'runId');
    if (!WORKFLOW_RUN_ID_PATTERN.test(runId)) {
        throw new AppError('Invalid workflow run id.', {
            code: 'INVALID_WORKFLOW_RUN_ID',
            statusCode: 400,
        });
    }
    return runId;
};
const parseWorkflowAgentId = (value) => {
    const agentId = readPathParam(value, 'agentId');
    if (!WORKFLOW_AGENT_ID_PATTERN.test(agentId)) {
        throw new AppError('Invalid workflow agent id.', {
            code: 'INVALID_WORKFLOW_AGENT_ID',
            statusCode: 400,
        });
    }
    return agentId;
};
const readOptionalQueryString = (value) => {
    if (typeof value !== 'string') {
        return undefined;
    }
    const normalized = value.trim();
    return normalized.length > 0 ? normalized : undefined;
};
const parseOptionalBooleanQuery = (value, name) => {
    if (value === undefined) {
        return undefined;
    }
    const normalized = readOptionalQueryString(value);
    if (!normalized) {
        return undefined;
    }
    if (normalized === 'true') {
        return true;
    }
    if (normalized === 'false') {
        return false;
    }
    throw new AppError(`${name} must be "true" or "false".`, {
        code: 'INVALID_QUERY_PARAMETER',
        statusCode: 400,
    });
};
const parseMcpScope = (value) => {
    if (value === undefined) {
        return undefined;
    }
    const normalized = readOptionalQueryString(value);
    if (!normalized) {
        return undefined;
    }
    if (normalized === 'user' || normalized === 'local' || normalized === 'project') {
        return normalized;
    }
    throw new AppError(`Unsupported MCP scope "${normalized}".`, {
        code: 'INVALID_MCP_SCOPE',
        statusCode: 400,
    });
};
const parseMcpTransport = (value) => {
    const normalized = readOptionalQueryString(value);
    if (!normalized) {
        throw new AppError('transport is required.', {
            code: 'MCP_TRANSPORT_REQUIRED',
            statusCode: 400,
        });
    }
    if (normalized === 'stdio' || normalized === 'http' || normalized === 'sse') {
        return normalized;
    }
    throw new AppError(`Unsupported MCP transport "${normalized}".`, {
        code: 'INVALID_MCP_TRANSPORT',
        statusCode: 400,
    });
};
const parseMcpUpsertPayload = (payload) => {
    if (!payload || typeof payload !== 'object') {
        throw new AppError('Request body must be an object.', {
            code: 'INVALID_REQUEST_BODY',
            statusCode: 400,
        });
    }
    const body = payload;
    const name = readOptionalQueryString(body.name);
    if (!name) {
        throw new AppError('name is required.', {
            code: 'MCP_NAME_REQUIRED',
            statusCode: 400,
        });
    }
    const transport = parseMcpTransport(body.transport);
    const scope = parseMcpScope(body.scope);
    const workspacePath = readOptionalQueryString(body.workspacePath);
    return {
        name,
        transport,
        scope,
        workspacePath,
        command: readOptionalQueryString(body.command),
        args: Array.isArray(body.args) ? body.args.filter((entry) => typeof entry === 'string') : undefined,
        env: typeof body.env === 'object' && body.env !== null
            ? Object.fromEntries(Object.entries(body.env).filter((entry) => typeof entry[1] === 'string'))
            : undefined,
        cwd: readOptionalQueryString(body.cwd),
        url: readOptionalQueryString(body.url),
        headers: typeof body.headers === 'object' && body.headers !== null
            ? Object.fromEntries(Object.entries(body.headers).filter((entry) => typeof entry[1] === 'string'))
            : undefined,
        envVars: Array.isArray(body.envVars)
            ? body.envVars.filter((entry) => typeof entry === 'string')
            : undefined,
        bearerTokenEnvVar: readOptionalQueryString(body.bearerTokenEnvVar),
        envHttpHeaders: typeof body.envHttpHeaders === 'object' && body.envHttpHeaders !== null
            ? Object.fromEntries(Object.entries(body.envHttpHeaders).filter((entry) => typeof entry[1] === 'string'))
            : undefined,
    };
};
const parseProviderSkillCreatePayload = (payload) => {
    if (!payload || typeof payload !== 'object') {
        throw new AppError('Request body must be an object.', {
            code: 'INVALID_REQUEST_BODY',
            statusCode: 400,
        });
    }
    const body = payload;
    const rawEntries = Array.isArray(body.entries)
        ? body.entries
        : typeof body.content === 'string'
            ? [{
                    content: body.content,
                    directoryName: body.directoryName,
                    fileName: body.fileName,
                    files: body.files,
                }]
            : null;
    if (!rawEntries || rawEntries.length === 0) {
        throw new AppError('At least one skill entry is required.', {
            code: 'PROVIDER_SKILLS_REQUIRED',
            statusCode: 400,
        });
    }
    const entries = rawEntries.map((entry, index) => {
        if (!entry || typeof entry !== 'object') {
            throw new AppError(`Skill entry ${index + 1} must be an object.`, {
                code: 'INVALID_REQUEST_BODY',
                statusCode: 400,
            });
        }
        const record = entry;
        const content = typeof record.content === 'string' ? record.content : '';
        const directoryName = readOptionalQueryString(record.directoryName);
        const fileName = readOptionalQueryString(record.fileName);
        const rawFiles = record.files;
        if (!content.trim()) {
            throw new AppError(`Skill entry ${index + 1} must include markdown content.`, {
                code: 'PROVIDER_SKILL_CONTENT_REQUIRED',
                statusCode: 400,
            });
        }
        if (rawFiles !== undefined && !Array.isArray(rawFiles)) {
            throw new AppError(`Skill entry ${index + 1} files must be an array.`, {
                code: 'INVALID_REQUEST_BODY',
                statusCode: 400,
            });
        }
        const files = rawFiles?.map((file, fileIndex) => {
            if (!file || typeof file !== 'object') {
                throw new AppError(`Skill entry ${index + 1} file ${fileIndex + 1} must be an object.`, {
                    code: 'INVALID_REQUEST_BODY',
                    statusCode: 400,
                });
            }
            const fileRecord = file;
            const relativePath = readOptionalQueryString(fileRecord.relativePath);
            const fileContent = typeof fileRecord.content === 'string' ? fileRecord.content : null;
            const encoding = fileRecord.encoding === 'utf8' || fileRecord.encoding === 'base64'
                ? fileRecord.encoding
                : null;
            if (!relativePath || fileContent === null || !encoding) {
                throw new AppError(`Skill entry ${index + 1} file ${fileIndex + 1} requires relativePath, content, and encoding.`, {
                    code: 'INVALID_REQUEST_BODY',
                    statusCode: 400,
                });
            }
            return {
                relativePath,
                content: fileContent,
                encoding,
            };
        });
        return {
            content,
            directoryName,
            fileName,
            files,
        };
    });
    return { entries };
};
const parseProvider = (value) => {
    const normalized = normalizeProviderParam(value);
    if (normalized === 'claude'
        || normalized === 'codex'
        || normalized === 'cursor'
        || normalized === 'opencode'
        || normalized === 'agy') {
        return normalized;
    }
    throw new AppError(`Unsupported provider "${normalized}".`, {
        code: 'UNSUPPORTED_PROVIDER',
        statusCode: 400,
    });
};
/** Both fields are optional: an empty body forks the whole conversation. */
const parseSessionForkPayload = (payload) => {
    if (payload === undefined || payload === null) {
        return {};
    }
    if (typeof payload !== 'object') {
        throw new AppError('Request body must be an object.', {
            code: 'INVALID_REQUEST_BODY',
            statusCode: 400,
        });
    }
    const body = payload;
    const upToAnchorId = typeof body.upToAnchorId === 'string' ? body.upToAnchorId.trim() : '';
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    return {
        ...(upToAnchorId ? { upToAnchorId } : {}),
        ...(title ? { title } : {}),
    };
};
const parseSessionRenameSummary = (payload) => {
    if (!payload || typeof payload !== 'object') {
        throw new AppError('Request body must be an object.', {
            code: 'INVALID_REQUEST_BODY',
            statusCode: 400,
        });
    }
    const body = payload;
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    if (!summary) {
        throw new AppError('Summary is required.', {
            code: 'INVALID_SESSION_SUMMARY',
            statusCode: 400,
        });
    }
    if (summary.length > 500) {
        throw new AppError('Summary must not exceed 500 characters.', {
            code: 'INVALID_SESSION_SUMMARY',
            statusCode: 400,
        });
    }
    return summary;
};
const parseSessionSearchQuery = (value) => {
    const query = readOptionalQueryString(value) ?? '';
    if (query.length < 2) {
        throw new AppError('Query must be at least 2 characters', {
            code: 'INVALID_SEARCH_QUERY',
            statusCode: 400,
        });
    }
    return query;
};
const parseSessionSearchLimit = (value) => {
    const raw = readOptionalQueryString(value);
    if (!raw) {
        return 50;
    }
    const parsed = Number.parseInt(raw, 10);
    if (Number.isNaN(parsed)) {
        throw new AppError('limit must be a valid integer.', {
            code: 'INVALID_QUERY_PARAMETER',
            statusCode: 400,
        });
    }
    return Math.max(1, Math.min(parsed, 100));
};
const parseBoundedIntegerQuery = (value, name, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) => {
    const raw = readOptionalQueryString(value);
    if (raw === undefined) {
        return fallback;
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
        throw new AppError(`${name} must be an integer between ${minimum} and ${maximum}.`, {
            code: 'INVALID_QUERY_PARAMETER',
            statusCode: 400,
        });
    }
    return parsed;
};
const parseSessionModelPayload = (payload) => {
    if (!payload || typeof payload !== 'object') {
        throw new AppError('Request body must be an object.', {
            code: 'INVALID_REQUEST_BODY',
            statusCode: 400,
        });
    }
    const body = payload;
    const model = readOptionalQueryString(body.model);
    if (!model) {
        throw new AppError('model is required.', {
            code: 'MODEL_REQUIRED',
            statusCode: 400,
        });
    }
    return model;
};
const parseSessionEffortPayload = (payload) => {
    if (!payload || typeof payload !== 'object') {
        throw new AppError('Request body must be an object.', {
            code: 'INVALID_REQUEST_BODY',
            statusCode: 400,
        });
    }
    const body = payload;
    const effort = readOptionalQueryString(body.effort);
    if (!effort) {
        throw new AppError('effort is required.', {
            code: 'EFFORT_REQUIRED',
            statusCode: 400,
        });
    }
    if (effort.length > 32) {
        throw new AppError('effort must be 32 characters or fewer.', {
            code: 'INVALID_EFFORT',
            statusCode: 400,
        });
    }
    return effort;
};
const parseModelRecordId = (value) => {
    const rawRecordId = readPathParam(value, 'recordId').trim();
    if (!/^\d+$/.test(rawRecordId)) {
        throw new AppError('recordId must be a positive integer.', {
            code: 'INVALID_MODEL_RECORD_ID',
            statusCode: 400,
        });
    }
    const recordId = Number.parseInt(rawRecordId, 10);
    if (!Number.isSafeInteger(recordId) || recordId < 1) {
        throw new AppError('recordId must be a positive integer.', {
            code: 'INVALID_MODEL_RECORD_ID',
            statusCode: 400,
        });
    }
    return recordId;
};
const invalidModelEffort = (message) => new AppError(message, {
    code: 'INVALID_MODEL_EFFORT',
    statusCode: 400,
});
/**
 * Upper bound on declared effort levels, far above any provider's level set.
 * Checked before the per-entry loop so an oversized body (the JSON parser
 * accepts up to 50 MB) is rejected at once instead of being walked in full.
 */
const MAX_MODEL_EFFORT_LEVELS = 32;
/**
 * Parses the optional `effort` field of a custom-model payload.
 *
 * Only the shape is checked here (unique, trimmed, non-empty level ids and a
 * default drawn from them); which levels a provider accepts is decided by the
 * Providers service. `undefined` means "not sent" and `null` or an empty
 * `values` list means "no effort levels".
 */
const parseCustomProviderModelEffort = (value) => {
    if (value === undefined) {
        return undefined;
    }
    if (value === null) {
        return null;
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw invalidModelEffort('effort must be an object with a values array.');
    }
    const effort = value;
    if (!Array.isArray(effort.values)) {
        throw invalidModelEffort('effort.values must be an array of effort levels.');
    }
    if (effort.values.length > MAX_MODEL_EFFORT_LEVELS) {
        throw invalidModelEffort(`effort.values can list at most ${MAX_MODEL_EFFORT_LEVELS} effort levels.`);
    }
    const values = [];
    const seenLevels = new Set();
    for (const entry of effort.values) {
        const level = typeof entry === 'string' ? entry.trim() : '';
        if (!level || level.length > 40) {
            throw invalidModelEffort('effort.values must contain non-empty strings of 40 characters or fewer.');
        }
        if (seenLevels.has(level)) {
            throw invalidModelEffort(`effort.values contains "${level}" more than once.`);
        }
        seenLevels.add(level);
        values.push(level);
    }
    if (effort.default !== undefined && effort.default !== null && typeof effort.default !== 'string') {
        throw invalidModelEffort('effort.default must be a string.');
    }
    const defaultLevel = readOptionalQueryString(effort.default);
    if (values.length === 0) {
        if (defaultLevel) {
            throw invalidModelEffort('effort.default requires at least one effort level.');
        }
        return null;
    }
    if (defaultLevel && !values.includes(defaultLevel)) {
        throw invalidModelEffort('effort.default must be one of effort.values.');
    }
    return defaultLevel ? { values, default: defaultLevel } : { values };
};
const parseCustomProviderModelPayload = (payload) => {
    if (!payload || typeof payload !== 'object') {
        throw new AppError('Request body must be an object.', {
            code: 'INVALID_REQUEST_BODY',
            statusCode: 400,
        });
    }
    const body = payload;
    const model = readOptionalQueryString(body.model);
    const id = readOptionalQueryString(body.id);
    if (!model) {
        throw new AppError('model is required.', {
            code: 'MODEL_NAME_REQUIRED',
            statusCode: 400,
        });
    }
    if (!id) {
        throw new AppError('id is required.', {
            code: 'MODEL_ID_REQUIRED',
            statusCode: 400,
        });
    }
    if (model.length > 80) {
        throw new AppError('model must be 80 characters or fewer.', {
            code: 'MODEL_NAME_TOO_LONG',
            statusCode: 400,
        });
    }
    if (id.length > 200 || /\s/.test(id)) {
        throw new AppError('id must be 200 characters or fewer and cannot contain whitespace.', {
            code: 'INVALID_MODEL_ID',
            statusCode: 400,
        });
    }
    const effort = parseCustomProviderModelEffort(body.effort);
    const config = {};
    let hasConfigField = false;
    if (body.baseUrl !== undefined) {
        hasConfigField = true;
        if (body.baseUrl !== null && typeof body.baseUrl !== 'string') {
            throw new AppError('baseUrl must be a string.', { code: 'INVALID_MODEL_CONFIG', statusCode: 400 });
        }
        const trimmedUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
        if (trimmedUrl && !/^https?:\/\//i.test(trimmedUrl)) {
            throw new AppError('baseUrl must start with http:// or https://.', { code: 'INVALID_MODEL_CONFIG', statusCode: 400 });
        }
        config.baseUrl = trimmedUrl;
    }
    if (body.apiKey !== undefined) {
        hasConfigField = true;
        if (body.apiKey !== null && typeof body.apiKey !== 'string') {
            throw new AppError('apiKey must be a string.', { code: 'INVALID_MODEL_CONFIG', statusCode: 400 });
        }
        config.apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    }
    if (body.authType !== undefined) {
        hasConfigField = true;
        if (body.authType !== null && body.authType !== 'auth_token' && body.authType !== 'api_key') {
            throw new AppError('authType must be "auth_token" or "api_key".', { code: 'INVALID_MODEL_CONFIG', statusCode: 400 });
        }
        if (body.authType) config.authType = body.authType;
    }
    return {
        model,
        id,
        ...(effort === undefined ? {} : { effort }),
        ...(hasConfigField ? { config } : {}),
    };
};
/** Reads the `{ enabled: boolean }` body of the custom-models-only toggle. */
const parseCustomModelsOnlyPayload = (payload) => {
    const enabled = payload && typeof payload === 'object'
        ? payload.enabled
        : undefined;
    if (typeof enabled !== 'boolean') {
        throw new AppError('enabled must be true or false.', {
            code: 'INVALID_CUSTOM_MODELS_ONLY',
            statusCode: 400,
        });
    }
    return enabled;
};
router.get('/:provider/auth/status', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const status = await providerAuthService.getProviderAuthStatus(provider);
    res.json(createApiSuccessResponse(status));
}));
/** The installed CLI version, the newest npm release, whether this server can update the CLI and whether it is doing so. */
router.get('/:provider/cli', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    res.json(createApiSuccessResponse(await providerCliService.getCliStatus(provider)));
}));
/** Runs the CLI's own updater; refused while the provider is busy in a session. */
router.post('/:provider/cli/update', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    res.json(createApiSuccessResponse(await providerCliService.updateCli(provider)));
}));
router.get('/:provider/models', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const models = await providerModelsService.getProviderModels(provider);
    res.json(createApiSuccessResponse({ provider, models }));
}));
/** Turns "use only my models" on or off for one provider and returns its new catalog. */
router.put('/:provider/models/custom-only', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const enabled = parseCustomModelsOnlyPayload(req.body);
    const models = await providerModelsService.setCustomModelsOnly(provider, enabled);
    res.json(createApiSuccessResponse({ provider, models }));
}));
router.post('/:provider/models', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const input = parseCustomProviderModelPayload(req.body);
    const result = await providerModelsService.createCustomModel(provider, input);
    res.status(201).json(createApiSuccessResponse({ provider, ...result }));
}));
router.patch('/:provider/models/:recordId', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const recordId = parseModelRecordId(req.params.recordId);
    const input = parseCustomProviderModelPayload(req.body);
    const result = await providerModelsService.updateCustomModel(provider, recordId, input);
    res.json(createApiSuccessResponse({ provider, ...result }));
}));
router.delete('/:provider/models/:recordId', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const recordId = parseModelRecordId(req.params.recordId);
    const result = await providerModelsService.deleteCustomModel(provider, recordId);
    res.json(createApiSuccessResponse({ provider, ...result }));
}));
router.post('/:provider/models/test', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const result = await providerModelsService.testCustomModel(provider, req.body || {});
    res.json(createApiSuccessResponse(result));
}));
router.post('/:provider/models/discover', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const result = await providerModelsService.discoverEndpointModels(provider, req.body || {});
    res.json(createApiSuccessResponse(result));
}));
/**
 * Reports which model one session is using. `requestedModel` lets the client
 * pass the default it would otherwise send, so a session that has not been
 * sent on yet resolves to that instead of the catalog default.
 */
router.get('/:provider/sessions/:sessionId/active-model', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const requestedModel = readOptionalQueryString(req.query.requestedModel);
    const result = await providerModelsService.resolveSessionModel(provider, {
        sessionId,
        requestedModel,
    });
    res.json(createApiSuccessResponse({
        ...result,
        permissionMode: providerModelsService.readSessionPermissionMode(sessionId),
    }));
}));
router.post('/:provider/sessions/:sessionId/active-model', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const model = parseSessionModelPayload(req.body);
    const stored = providerModelsService.setSessionModel(provider, sessionId, model);
    // A session row only exists once the gateway has allocated one. Report the
    // selection back either way so the client can hold it until the first send.
    res.json(createApiSuccessResponse(stored ?? { provider, sessionId, model, effort: null, source: 'session' }));
}));
/** Records the reasoning-effort choice for one app session. */
router.post('/:provider/sessions/:sessionId/active-effort', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const effort = parseSessionEffortPayload(req.body);
    const stored = providerModelsService.setSessionEffort(provider, sessionId, effort);
    // Mirror active-model behavior for a composer that picked an effort just
    // before the session gateway created its row.
    res.json(createApiSuccessResponse(stored ?? { provider, sessionId, effort, source: 'session' }));
}));
/** Records the permission-mode choice for one app session. */
router.post('/:provider/sessions/:sessionId/active-permission-mode', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const sessionId = parseSessionId(req.params.sessionId);
    const permissionMode = readOptionalQueryString(req.body?.permissionMode);
    if (!permissionMode) {
        throw new AppError('permissionMode is required.', {
            code: 'PERMISSION_MODE_REQUIRED',
            statusCode: 400,
        });
    }
    if (!providerCapabilitiesService.getProviderCapabilities(provider).permissionModes.includes(permissionMode)) {
        throw new AppError(`${provider} does not support permission mode "${permissionMode}".`, {
            code: 'INVALID_PERMISSION_MODE',
            statusCode: 400,
        });
    }
    const stored = providerModelsService.setSessionPermissionMode(provider, sessionId, permissionMode);
    // A row that refused the mode belongs to a provider without it (the URL can name another one).
    if (!stored && providerModelsService.hasSession(sessionId)) {
        throw new AppError(`This session's provider does not support permission mode "${permissionMode}".`, {
            code: 'INVALID_PERMISSION_MODE',
            statusCode: 400,
        });
    }
    // Mirror active-model behavior for a composer that picked a mode just
    // before the session gateway created its row.
    res.json(createApiSuccessResponse(stored ?? { provider, sessionId, permissionMode, source: 'session' }));
}));
/** The model, effort and permission mode a new chat in one project starts with. */
router.get('/:provider/project-selection', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    if (!workspacePath) {
        throw new AppError('workspacePath is required.', {
            code: 'WORKSPACE_PATH_REQUIRED',
            statusCode: 400,
        });
    }
    res.json(createApiSuccessResponse(providerModelsService.resolveProjectSelection(provider, workspacePath)));
}));
// ----------------- Skills routes -----------------
router.get('/:provider/skills', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const skills = await providerSkillsService.listProviderSkills(provider, { workspacePath });
    res.json(createApiSuccessResponse({ provider, skills }));
}));
router.post('/:provider/skills', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const input = parseProviderSkillCreatePayload(req.body);
    const skills = await providerSkillsService.addProviderSkills(provider, input);
    res.json(createApiSuccessResponse({ provider, skills }));
}));
router.delete('/:provider/skills/:directoryName', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const result = await providerSkillsService.removeProviderSkill(provider, {
        directoryName: readPathParam(req.params.directoryName, 'directoryName'),
    });
    res.json(createApiSuccessResponse(result));
}));
// ----------------- MCP routes -----------------
router.get('/:provider/mcp/servers', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const scope = parseMcpScope(req.query.scope);
    if (scope) {
        const servers = await providerMcpService.listProviderMcpServersForScope(provider, scope, { workspacePath });
        res.json(createApiSuccessResponse({ provider, scope, servers }));
        return;
    }
    const groupedServers = await providerMcpService.listProviderMcpServers(provider, { workspacePath });
    res.json(createApiSuccessResponse({ provider, scopes: groupedServers }));
}));
router.post('/:provider/mcp/servers', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const payload = parseMcpUpsertPayload(req.body);
    const server = await providerMcpService.upsertProviderMcpServer(provider, payload);
    res.status(201).json(createApiSuccessResponse({ server }));
}));
router.delete('/:provider/mcp/servers/:name', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const scope = parseMcpScope(req.query.scope);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const result = await providerMcpService.removeProviderMcpServer(provider, {
        name: readPathParam(req.params.name, 'name'),
        scope,
        workspacePath,
    });
    res.json(createApiSuccessResponse(result));
}));
router.post('/mcp/servers/global', asyncHandler(async (req, res) => {
    const payload = parseMcpUpsertPayload(req.body);
    if (payload.scope === 'local') {
        throw new AppError('Global MCP add supports only "user" or "project" scopes.', {
            code: 'INVALID_GLOBAL_MCP_SCOPE',
            statusCode: 400,
        });
    }
    const results = await providerMcpService.addMcpServerToAllProviders({
        ...payload,
        scope: payload.scope === 'user' ? 'user' : 'project',
    });
    res.status(201).json(createApiSuccessResponse({ results }));
}));
router.get('/capabilities', asyncHandler(async (_req, res) => {
    res.json(createApiSuccessResponse({
        providers: providerCapabilitiesService.listAllProviderCapabilities(),
    }));
}));
router.get('/:provider/capabilities', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    res.json(createApiSuccessResponse(providerCapabilitiesService.getProviderCapabilities(provider)));
}));
// Read-only: the rules Claude's own settings files add on top of the UI's lists.
router.get('/claude/settings-permissions', asyncHandler(async (_req, res) => {
    const sources = await claudeSettingsPermissionsService.listRuleSources();
    res.json(createApiSuccessResponse({ sources }));
}));
// ----------------- Session routes -----------------
/**
 * Session gateway entry point: allocates the stable app-facing session id for
 * a brand-new chat. The frontend must call this before the first `chat.send`
 * so the session id in the URL, the store, and the websocket all agree from
 * the very first message — there is no client-visible session-id handoff.
 */
router.post('/sessions', asyncHandler(async (req, res) => {
    const body = (req.body ?? {});
    const provider = parseProvider(body.provider);
    const projectPath = typeof body.projectPath === 'string' ? body.projectPath : '';
    const initialMessage = typeof body.initialMessage === 'string' ? body.initialMessage : '';
    const result = sessionsService.createAppSession(provider, projectPath, initialMessage);
    // The client switches to the new id before its first send records the
    // selection, so the row has to answer with it from the start.
    providerModelsService.recordSessionSelection(provider, result.sessionId, body);
    res.status(201).json(createApiSuccessResponse(result));
}));
router.get('/sessions/running', asyncHandler(async (_req, res) => {
    const sessions = await sessionsService.listRunningSessions();
    res.json(createApiSuccessResponse({ sessions }));
}));
router.get('/sessions/recent', asyncHandler(async (req, res) => {
    const limit = parseBoundedIntegerQuery(req.query.limit, 'limit', 40, 1, 100);
    const offset = parseBoundedIntegerQuery(req.query.offset, 'offset', 0, 0);
    const page = sessionsService.listRecentSessions(limit, offset);
    res.json(createApiSuccessResponse(page));
}));
router.get('/sessions/archived', asyncHandler(async (_req, res) => {
    const sessions = sessionsService.listArchivedSessions();
    res.json(createApiSuccessResponse({ sessions }));
}));
router.get('/sessions/pinned', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse({ sessions: sessionsService.listPinnedSessions(readPinUserId(req)) }));
}));
router.put('/sessions/:sessionId/pin', asyncHandler(async (req, res) => {
    const userId = readPinUserId(req);
    const sessionId = parseSessionId(req.params.sessionId);
    const isPinned = req.body?.isPinned;
    if (typeof isPinned !== 'boolean') {
        throw new AppError('isPinned must be a boolean.', { code: 'INVALID_SESSION_PIN', statusCode: 400 });
    }
    const sessions = sessionsService.setSessionPinned(userId, sessionId, isPinned);
    res.json(createApiSuccessResponse({ sessions }));
}));
router.get('/sessions/:sessionId/provider-id', asyncHandler(async (req, res) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const providerSessionId = sessionsService.getProviderSessionId(sessionId);
    res.json(createApiSuccessResponse({ sessionId: providerSessionId }));
}));
router.get('/sessions/:sessionId/token-usage', asyncHandler(async (req, res) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = await providerTokenUsageService.getSessionTokenUsage(sessionId);
    res.json(createApiSuccessResponse(result));
}));
// Declared before the generic `/sessions/:sessionId` routes below, like every
// other session-specific route in this file.
router.delete('/sessions/:sessionId/side-questions/:sideQuestionId', asyncHandler(async (req, res) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const sideQuestionId = parseSideQuestionId(req.params.sideQuestionId);
    // `dismiss` broadcasts the `dismissed` event itself, through the same
    // connected-clients fan-out the `chat.side_question` handler uses.
    const deleted = sideQuestionsService.dismiss(sessionId, sideQuestionId);
    if (!deleted) {
        throw new AppError('Side question not found.', {
            code: 'SIDE_QUESTION_NOT_FOUND',
            statusCode: 404,
        });
    }
    res.json(createApiSuccessResponse({ deleted: true }));
}));
// Must stay registered after the static and session-specific routes so their
// literals never match the generic `:sessionId` parameter.
router.get('/sessions/:sessionId', asyncHandler(async (req, res) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = sessionsService.getSessionDetailsById(sessionId);
    res.json(createApiSuccessResponse(result));
}));
router.delete('/sessions/:sessionId', asyncHandler(async (req, res) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const force = parseOptionalBooleanQuery(req.query.force, 'force') ?? false;
    const deletedFromDisk = parseOptionalBooleanQuery(req.query.deletedFromDisk, 'deletedFromDisk') ?? force;
    // No compaction comes for a deleted chat, so its subagents go with it, running ones included.
    if (force) {
        await subagentParents.removeChildren(sessionId, { evenRunning: true });
    }
    const result = await sessionsService.deleteOrArchiveSessionById(sessionId, {
        force,
        deletedFromDisk,
    });
    res.json(createApiSuccessResponse(result));
}));
router.post('/sessions/:sessionId/restore', asyncHandler(async (req, res) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = sessionsService.restoreSessionById(sessionId);
    res.json(createApiSuccessResponse(result));
}));
// Starts the session's next message on a fresh context; its history stays.
router.post('/sessions/:sessionId/clear-context', asyncHandler(async (req, res) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = await sessionsService.clearSessionContext(sessionId);
    res.json(createApiSuccessResponse(result));
}));
router.post('/sessions/:sessionId/fork', asyncHandler(async (req, res) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = await sessionsService.forkSessionById(sessionId, parseSessionForkPayload(req.body));
    res.status(201).json(createApiSuccessResponse(result));
}));
router.put('/sessions/:sessionId', asyncHandler(async (req, res) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const summary = parseSessionRenameSummary(req.body);
    const result = sessionsService.renameSessionById(sessionId, summary);
    res.json(createApiSuccessResponse(result));
}));
router.get('/sessions/:sessionId/messages', asyncHandler(async (req, res) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const limit = parseBoundedIntegerQuery(req.query.limit, 'limit', null, 0);
    const offset = parseBoundedIntegerQuery(req.query.offset, 'offset', 0, 0);
    const result = await sessionsService.fetchHistory(sessionId, {
        limit,
        offset,
    });
    // The session's whole side-question list, on every page: side questions
    // are not part of the paged transcript, and the client wants to draw
    // every one of them regardless of which page it is looking at.
    const sideQuestions = sideQuestionsService.listForSession(sessionId);
    res.json(createApiSuccessResponse({ ...result, sideQuestions }));
}));
/**
 * One workflow agent's timeline, read on demand when its row in the workflow
 * card is opened. History does not carry it: a run can spawn a dozen agents
 * with hundreds of tool calls each, and the card only lists them.
 */
router.get('/sessions/:sessionId/workflows/:runId/agents/:agentId', asyncHandler(async (req, res) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const runId = parseWorkflowRunId(req.params.runId);
    const agentId = parseWorkflowAgentId(req.params.agentId);
    const result = await sessionsService.readWorkflowAgentActivity(sessionId, runId, agentId);
    res.json(createApiSuccessResponse(result));
}));
router.get('/search/sessions', asyncHandler(async (req, res) => {
    const query = parseSessionSearchQuery(req.query.q);
    const limit = parseSessionSearchLimit(req.query.limit);
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    let closed = false;
    const abortController = new AbortController();
    req.on('close', () => {
        closed = true;
        abortController.abort();
    });
    try {
        await sessionConversationsSearchService.search({
            query,
            limit,
            signal: abortController.signal,
            onTitleResults: (titleResults) => {
                if (!closed) {
                    res.write(`event: title-results\ndata: ${JSON.stringify({ titleResults })}\n\n`);
                }
            },
            onProgress: ({ projectResult, totalMatches, scannedProjects, totalProjects }) => {
                if (closed) {
                    return;
                }
                if (projectResult) {
                    res.write(`event: result\ndata: ${JSON.stringify({ projectResult, totalMatches, scannedProjects, totalProjects })}\n\n`);
                    return;
                }
                res.write(`event: progress\ndata: ${JSON.stringify({ totalMatches, scannedProjects, totalProjects })}\n\n`);
            },
        });
        if (!closed) {
            res.write('event: done\ndata: {}\n\n');
        }
    }
    catch (error) {
        console.error('Error searching conversations:', error);
        if (!closed) {
            res.write(`event: error\ndata: ${JSON.stringify({ error: 'Search failed' })}\n\n`);
        }
    }
    finally {
        if (!closed) {
            res.end();
        }
    }
}));
router.get('/claude/limits', asyncHandler(async (req, res) => {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const accountId = readOptionalQueryString(req.query.accountId) || 'default';
    const payload = await getClaudeLimitsSnapshot({ forceRefresh, accountId });
    res.json(payload);
}));

router.get('/combos', asyncHandler(async (req, res) => {
    const providerParam = readOptionalQueryString(req.query.provider);
    const provider = providerParam ? parseProvider(providerParam) : null;
    const combos = modelRouterService.listCombos(provider);
    res.json(createApiSuccessResponse({ combos }));
}));

router.post('/combos', asyncHandler(async (req, res) => {
    const combo = modelRouterService.createCombo(req.body);
    res.status(201).json(createApiSuccessResponse({ combo }));
}));

router.patch('/combos/:comboId', asyncHandler(async (req, res) => {
    const comboId = readPathParam(req.params.comboId, 'comboId').trim();
    const combo = modelRouterService.updateCombo(comboId, req.body);
    res.json(createApiSuccessResponse({ combo }));
}));

router.delete('/combos/events', asyncHandler(async (_req, res) => {
    const result = modelRouterService.clearEvents();
    res.json(createApiSuccessResponse(result));
}));
router.delete('/combos/:comboId', asyncHandler(async (req, res) => {
    const comboId = readPathParam(req.params.comboId, 'comboId').trim();
    const combo = modelRouterService.deleteCombo(comboId);
    res.json(createApiSuccessResponse({ combo }));
}));

router.post('/combos/:comboId/reset', asyncHandler(async (req, res) => {
    const comboId = readPathParam(req.params.comboId, 'comboId').trim();
    const combo = modelRouterService.resetComboState(comboId);
    res.json(createApiSuccessResponse({ combo }));
}));

// --- CloudCLI Hub Routes ---
router.get('/claude/limits/all', asyncHandler(async (req, res) => {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const snapshots = await getAllClaudeLimitsSnapshots({ forceRefresh });
    res.json(createApiSuccessResponse({ snapshots }));
}));

router.get('/claude/accounts', asyncHandler(async (_req, res) => {
    const accounts = await claudeAccountsService.listAccounts();
    res.json(createApiSuccessResponse({ accounts }));
}));

router.post('/claude/accounts/oauth/start', asyncHandler(async (req, res) => {
    const result = claudeAccountsService.startOAuthLogin(req.body || {});
    res.json(createApiSuccessResponse(result));
}));

router.post('/claude/accounts/oauth/complete', asyncHandler(async (req, res) => {
    const account = await claudeAccountsService.completeOAuthLogin(req.body || {});
    res.status(201).json(createApiSuccessResponse({ account }));
}));

router.post('/claude/accounts/import', asyncHandler(async (req, res) => {
    const account = await claudeAccountsService.importAccount(req.body || {});
    res.status(201).json(createApiSuccessResponse({ account }));
}));

router.post('/claude/accounts/:accountId/test', asyncHandler(async (req, res) => {
    const accountId = readPathParam(req.params.accountId, 'accountId').trim();
    const snapshot = await getClaudeLimitsSnapshot({ forceRefresh: true, accountId });
    res.json(createApiSuccessResponse({ snapshot }));
}));

router.delete('/claude/accounts/:accountId', asyncHandler(async (req, res) => {
    const accountId = readPathParam(req.params.accountId, 'accountId').trim();
    const result = await claudeAccountsService.deleteAccount(accountId);
    res.json(createApiSuccessResponse(result));
}));

router.post('/:provider/models/test', asyncHandler(async (req, res) => {
    const provider = parseProvider(req.params.provider);
    const result = await providerModelsService.testCustomModel(provider, req.body || {});
    res.json(createApiSuccessResponse(result));
}));

router.get('/combos/events', asyncHandler(async (req, res) => {
    const limit = Number(req.query.limit) || 50;
    const events = modelRouterService.listEvents(limit);
    res.json(createApiSuccessResponse({ events }));
}));


router.post('/combos/:comboId/switch', asyncHandler(async (req, res) => {
    const comboId = readPathParam(req.params.comboId, 'comboId').trim();
    const stepId = readOptionalQueryString(req.body?.stepId);
    if (!stepId) {
        throw new AppError('stepId is required.', { code: 'STEP_ID_REQUIRED', statusCode: 400 });
    }
    const combo = modelRouterService.switchComboStep(comboId, stepId, 'UI manual switch');
    res.json(createApiSuccessResponse({ combo }));
}));

router.get('/pc/status', asyncHandler(async (req, res) => {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const nodes = await pcBridgeService.getStatus({ refresh });
    res.json(createApiSuccessResponse({ nodes }));
}));

router.post('/pc/nodes', asyncHandler(async (req, res) => {
    const nodes = await pcBridgeService.upsertNode(req.body || {});
    res.status(201).json(createApiSuccessResponse({ nodes }));
}));

router.delete('/pc/nodes/:nodeId', asyncHandler(async (req, res) => {
    const nodeId = readPathParam(req.params.nodeId, 'nodeId').trim();
    const result = pcBridgeService.deleteNode(nodeId);
    res.json(createApiSuccessResponse(result));
}));

router.post('/pc/nodes/:nodeId/call', asyncHandler(async (req, res) => {
    const nodeId = readPathParam(req.params.nodeId, 'nodeId').trim();
    const toolName = readOptionalQueryString(req.body?.tool);
    if (!toolName) {
        throw new AppError('tool is required.', { code: 'TOOL_REQUIRED', statusCode: 400 });
    }
    const result = await pcBridgeService.callTool(nodeId, toolName, req.body?.arguments || {});
    res.json(createApiSuccessResponse(result));
}));

router.post('/pc/guide', asyncHandler(async (req, res) => {
    const guide = pcBridgeService.generateSecondPcGuide(req.body || {});
    res.json(createApiSuccessResponse(guide));
}));

router.get('/telegram', asyncHandler(async (_req, res) => {
    res.json(createApiSuccessResponse({ config: telegramService.getPublicConfig() }));
}));

router.put('/telegram', asyncHandler(async (req, res) => {
    const config = await telegramService.updateConfig(req.body || {});
    res.json(createApiSuccessResponse({ config }));
}));

router.post('/telegram/pair', asyncHandler(async (_req, res) => {
    res.json(createApiSuccessResponse(await telegramService.createPairing()));
}));

router.get('/hub-options', asyncHandler(async (_req, res) => {
    res.json(createApiSuccessResponse(hubOptionsService.get()));
}));

router.put('/hub-options', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse(hubOptionsService.set(req.body || {})));
}));

router.post('/telegram/test', asyncHandler(async (_req, res) => {
    const result = await telegramService.sendTest();
    res.json(createApiSuccessResponse(result));
}));

router.get('/marketplace', asyncHandler(async (_req, res) => {
    const overview = await marketplaceService.getOverview();
    res.json(createApiSuccessResponse(overview));
}));

router.post('/marketplace/install', asyncHandler(async (req, res) => {
    const itemId = readOptionalQueryString(req.body?.id);
    if (!itemId) {
        throw new AppError('id is required.', { code: 'ITEM_ID_REQUIRED', statusCode: 400 });
    }
    const result = await marketplaceService.installCatalogItem(itemId, req.body?.options || {});
    res.status(201).json(createApiSuccessResponse(result));
}));

router.post('/marketplace/skills', asyncHandler(async (req, res) => {
    const result = await marketplaceService.installCustomSkill(req.body || {});
    res.status(201).json(createApiSuccessResponse(result));
}));

router.post('/marketplace/mcp', asyncHandler(async (req, res) => {
    const result = await marketplaceService.installCustomMcp(req.body || {});
    res.status(201).json(createApiSuccessResponse(result));
}));

router.delete('/marketplace/:kind/:name', asyncHandler(async (req, res) => {
    const kind = readPathParam(req.params.kind, 'kind').trim();
    const name = readPathParam(req.params.name, 'name').trim();
    const scope = readOptionalQueryString(req.query.scope) || 'user';
    const result = await marketplaceService.uninstallItem({ kind, name, scope });
    res.json(createApiSuccessResponse(result));
}));

router.get('/autonomous-agents', asyncHandler(async (_req, res) => {
    const agents = autonomousAgentService.listAgents();
    const runs = autonomousAgentService.listRuns(null, 40);
    res.json(createApiSuccessResponse({ agents, runs }));
}));

router.get('/autonomous-agents/runs', asyncHandler(async (req, res) => {
    const agentId = readOptionalQueryString(req.query.agentId) || null;
    const limit = Number(req.query.limit) || 40;
    const runs = autonomousAgentService.listRuns(agentId, limit);
    res.json(createApiSuccessResponse({ runs }));
}));

router.post('/autonomous-agents', asyncHandler(async (req, res) => {
    const agent = autonomousAgentService.createAgent(req.body || {});
    res.status(201).json(createApiSuccessResponse({ agent }));
}));

router.patch('/autonomous-agents/:agentId', asyncHandler(async (req, res) => {
    const agentId = readPathParam(req.params.agentId, 'agentId').trim();
    const agent = autonomousAgentService.updateAgent(agentId, req.body || {});
    res.json(createApiSuccessResponse({ agent }));
}));

router.post('/autonomous-agents/:agentId/toggle', asyncHandler(async (req, res) => {
    const agentId = readPathParam(req.params.agentId, 'agentId').trim();
    const agent = autonomousAgentService.toggleAgent(agentId, Boolean(req.body?.enabled));
    res.json(createApiSuccessResponse({ agent }));
}));

router.post('/autonomous-agents/:agentId/run', asyncHandler(async (req, res) => {
    const agentId = readPathParam(req.params.agentId, 'agentId').trim();
    const result = await autonomousAgentService.runAgentNow(agentId, { trigger: 'manual' });
    res.json(createApiSuccessResponse(result));
}));

router.post('/autonomous-agents/:agentId/stop', asyncHandler(async (req, res) => {
    const agentId = readPathParam(req.params.agentId, 'agentId').trim();
    const result = await autonomousAgentService.stopAgent(agentId);
    res.json(createApiSuccessResponse(result));
}));

router.delete('/autonomous-agents/:agentId', asyncHandler(async (req, res) => {
    const agentId = readPathParam(req.params.agentId, 'agentId').trim();
    const agent = autonomousAgentService.deleteAgent(agentId);
    res.json(createApiSuccessResponse({ agent }));
}));

router.get('/agent-plugins/pack', asyncHandler(async (_req, res) => {
    res.json(createApiSuccessResponse(await agentPluginsService.packStatus()));
}));

router.put('/agent-plugins/pack/preset', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse(await agentPluginsService.setPreset(req.body?.name)));
}));

router.put('/agent-plugins/pack/cap', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse(await agentPluginsService.setCap(req.body?.tokens)));
}));

router.put('/agent-plugins/pack/compaction-model', asyncHandler(async (req, res) => {
    res.json(createApiSuccessResponse(await agentPluginsService.setCompactionModel(req.body?.model)));
}));

router.get('/agent-plugins/usage', asyncHandler(async (_req, res) => {
    res.json(createApiSuccessResponse(usageSummary()));
}));

router.get('/agent-plugins', asyncHandler(async (_req, res) => {
    res.json(createApiSuccessResponse(await agentPluginsService.status()));
}));

router.post('/agent-plugins/reload', asyncHandler(async (_req, res) => {
    res.json(createApiSuccessResponse(await agentPluginsService.reload()));
}));

router.put('/agent-plugins/:name', asyncHandler(async (req, res) => {
    const name = readPathParam(req.params.name, 'name').trim();
    if (typeof req.body?.enabled !== 'boolean') {
        throw new AppError('enabled must be true or false.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    res.json(createApiSuccessResponse(await agentPluginsService.setEnabled(name, req.body.enabled)));
}));

router.get('/prompts', asyncHandler(async (_req, res) => {
    const prompts = promptVaultService.listPrompts();
    res.json(createApiSuccessResponse({ prompts }));
}));

router.post('/prompts', asyncHandler(async (req, res) => {
    const prompt = promptVaultService.createPrompt(req.body || {});
    res.status(201).json(createApiSuccessResponse({ prompt }));
}));

router.delete('/prompts/:promptId', asyncHandler(async (req, res) => {
    const promptId = readPathParam(req.params.promptId, 'promptId').trim();
    const prompt = promptVaultService.deletePrompt(promptId);
    res.json(createApiSuccessResponse({ prompt }));
}));


export default router;
//# sourceMappingURL=provider.routes.js.map