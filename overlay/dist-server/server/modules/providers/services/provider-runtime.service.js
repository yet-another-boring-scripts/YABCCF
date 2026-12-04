import { createCompleteMessage, createNormalizedMessage, errorMessage } from '../../../shared/utils.js';
import { providerRegistry } from '../../../modules/providers/provider.registry.js';
import { claudeAccountsService } from '../../../modules/providers/services/claude-accounts.service.js';
import { providerModelsService } from '../../../modules/providers/services/provider-models.service.js';
import { isApiErrorText, isComboModelId, modelRouterService } from '../../../modules/providers/services/model-router.service.js';
import { sessionsService } from '../../../modules/providers/services/sessions.service.js';
import { instanceAllowance, modelAllowed } from '../../production/production.db.js';

let runtimeNotificationHook = null;
export const setRuntimeEventHook = (hooks) => {
    runtimeNotificationHook = hooks && typeof hooks === 'object' ? hooks : null;
};

const defaultDependencies = {
    listProviders: () => providerRegistry.listProviders(),
    resolveProvider: (provider) => providerRegistry.resolveProvider(provider),
    resolveProviderSessionId: (sessionId) => sessionsService.resolveProviderSessionId(sessionId),
    resolveResumeModel: (provider, sessionId, requestedModel) => providerModelsService.resolveResumeModel(provider, sessionId, requestedModel),
    getProviderModels: (provider) => providerModelsService.getProviderModels(provider),
    getCustomModelRuntimeEnv: (provider, modelId) => providerModelsService.getCustomModelRuntimeEnv(provider, modelId),
    getUpstreamModelId: (provider, modelId) => providerModelsService.getUpstreamModelId(provider, modelId),
};

const mergeRuntimeEnvs = async (provider, modelId, accountId) => {
    const modelEnv = modelId ? dependenciesOrNull(providerModelsService.getCustomModelRuntimeEnv(provider, modelId)) : null;
    let accountEnv = null;
    if (provider === 'claude' && accountId && accountId !== 'default' && !modelEnv?.ANTHROPIC_API_KEY && !modelEnv?.ANTHROPIC_AUTH_TOKEN) {
        accountEnv = await claudeAccountsService.getAccountRuntimeEnv(accountId).catch(() => null);
    }
    if (!modelEnv && !accountEnv)
        return null;
    return { ...(accountEnv || {}), ...(modelEnv || {}) };
};

function dependenciesOrNull(val) {
    return val && typeof val === 'object' ? val : null;
}

export function createProviderRuntimeService(dependencyOverrides = {}) {
    const dependencies = { ...defaultDependencies, ...dependencyOverrides };

    const createRuntimeContext = (provider) => ({
        resolveProviderSessionId: dependencies.resolveProviderSessionId,
        resolveResumeModel: (sessionId, requestedModel) => dependencies.resolveResumeModel(provider.id, sessionId, requestedModel),
        getUpstreamModelId: (modelId) => dependencies.getUpstreamModelId(provider.id, modelId),
        getProviderModels: async () => dependencies.getProviderModels(provider.id),
        normalizeMessage: (raw, sessionId) => provider.sessions.normalizeMessage(raw, sessionId),
        async isProviderInstalled() {
            try {
                return (await provider.auth.getStatus()).installed;
            }
            catch {
                return true;
            }
        },
    });

    const runWithCombo = async (combo, sessionProviderName, command, options, writer) => {
        const triedStepIds = new Set();
        const maxAttempts = Math.max(1, combo.steps.length);
        let hadProviderSessionId = Boolean(options.providerSessionId);
        if (!hadProviderSessionId && options.sessionId) {
            try {
                hadProviderSessionId = Boolean(await dependencies.resolveProviderSessionId(options.sessionId));
            }
            catch { }
        }
        const prevActiveStepId = combo.state?.activeStepId || combo.steps[0]?.id || null;

        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            const selection = await modelRouterService.selectStepForCombo(combo, triedStepIds, {
                sessionId: options.sessionId || null,
            });
            const step = selection.step;
            if (!step) {
                break;
            }
            triedStepIds.add(step.id);
            const isReserve = step.id !== combo.steps[0]?.id;
            const switchReason = selection.skippedReasons.length > 0
                ? selection.skippedReasons.map((r) => `${r.modelId}: ${r.reason}`).join('; ')
                : null;
            modelRouterService.markStepActive(combo.id, step.id, {
                sessionId: options.sessionId || null,
                isReserve,
                comboName: combo.name,
                stepLabel: step.label || step.modelId,
                reason: switchReason,
            });

            const stepProvider = dependencies.resolveProvider(step.provider);
            const sameProvider = step.provider === sessionProviderName;
            const modelEnv = dependencies.getCustomModelRuntimeEnv(step.provider, step.modelId);
            const accountEnv = step.provider === 'claude' && step.accountId && step.accountId !== 'default' && !modelEnv?.ANTHROPIC_API_KEY && !modelEnv?.ANTHROPIC_AUTH_TOKEN
                ? await claudeAccountsService.getAccountRuntimeEnv(step.accountId).catch(() => null)
                : null;
            const customModelEnv = (modelEnv || accountEnv) ? { ...(accountEnv || {}), ...(modelEnv || {}) } : null;

            if (attempt === 0 && selection.skippedReasons.length > 0) {
                const skipNote = selection.skippedReasons.map((r) => `${r.modelId}: ${r.reason}`).join('; ');
                writer.send(createNormalizedMessage({
                    kind: 'status',
                    text: `Router -> ${step.label || step.modelId}`,
                    provider: sessionProviderName,
                    sessionId: options.sessionId || null,
                }));
                if (prevActiveStepId !== step.id) {
                    writer.send(createNormalizedMessage({
                        kind: 'text',
                        role: 'assistant',
                        content: `⚡ **Model Router:** using **${step.label || step.modelId}** _(skipped ${skipNote})_`,
                        provider: sessionProviderName,
                        sessionId: options.sessionId || null,
                    }));
                }
            }

            const stepOptions = {
                ...options,
                model: dependencies.getUpstreamModelId(step.provider, step.modelId),
                resolvedComboModel: step.modelId,
                customModelEnv,
                ...(sameProvider ? {} : { providerSessionId: undefined, resumeFromScratch: true }),
                ...(attempt > 0 && !hadProviderSessionId ? { providerSessionId: undefined, resumeFromScratch: true } : {}),
            };

            let sawToolUse = false;
            let sawRealAssistantText = false;
            const heldErrors = [];
            let heldComplete = null;
            const detectedErrors = [];

            const attemptWriter = {
                userId: writer.userId,
                isWebSocketWriter: writer.isWebSocketWriter,
                getSessionId: () => writer.getSessionId?.(),
                setSessionId: (sid) => {
                    if (sameProvider) {
                        writer.setSessionId?.(sid);
                    }
                },
                updateWebSocket: (ws) => writer.updateWebSocket?.(ws),
                sendComplete: (opts) => {
                    heldComplete = createCompleteMessage({
                        provider: sessionProviderName,
                        sessionId: options.sessionId || null,
                        exitCode: opts?.exitCode ?? 0,
                        aborted: opts?.aborted,
                    });
                },
                send: (msg) => {
                    if (!msg || typeof msg !== 'object') {
                        return;
                    }
                    if (!sameProvider && msg.kind === 'session_created') {
                        return;
                    }
                    if (msg.kind === 'permission_request' && runtimeNotificationHook?.onPermissionRequest) {
                        Promise.resolve(runtimeNotificationHook.onPermissionRequest(msg)).catch(() => { });
                    }
                    if (msg.kind === 'complete') {
                        heldComplete = msg;
                        return;
                    }
                    if (msg.kind === 'error') {
                        detectedErrors.push(msg.content || msg.error || 'Provider error');
                        heldErrors.push(msg);
                        return;
                    }
                    if (msg.kind === 'tool_use') {
                        sawToolUse = true;
                    }
                    if (msg.kind === 'text' && msg.role === 'assistant') {
                        if (msg.isError || isApiErrorText(msg.content)) {
                            detectedErrors.push(msg.content || 'API error');
                            heldErrors.push(msg);
                            return;
                        }
                        if (typeof msg.content === 'string' && msg.content.trim()) {
                            sawRealAssistantText = true;
                        }
                    }
                    writer.send(msg);
                },
            };

            let thrownError = null;
            try {
                await stepProvider.runtime.run(command, stepOptions, attemptWriter, createRuntimeContext(stepProvider));
            }
            catch (error) {
                thrownError = error;
                detectedErrors.push(errorMessage(error));
            }

            if (heldComplete?.aborted) {
                writer.send(heldComplete);
                return;
            }

            const exitFailed = Boolean(heldComplete && typeof heldComplete.exitCode === 'number' && heldComplete.exitCode !== 0);
            const failed = Boolean(thrownError || detectedErrors.length > 0 || (exitFailed && !sawRealAssistantText));

            if (!failed) {
                const successOutcome = await modelRouterService.recordStepSuccess(combo, step, {
                    sessionId: options.sessionId || null,
                });
                if (successOutcome?.autoReturnedTo) {
                    writer.send(createNormalizedMessage({
                        kind: 'text',
                        role: 'assistant',
                        content: `\n\n⚡ **Model Router:** Reserve task completed & primary limits have reset — next message will switch back to **${successOutcome.autoReturnedTo.label || successOutcome.autoReturnedTo.modelId}**.`,
                        provider: sessionProviderName,
                        sessionId: options.sessionId || null,
                    }));
                }
                if (heldComplete) {
                    writer.send(heldComplete);
                }
                else {
                    writer.send(createCompleteMessage({ provider: sessionProviderName, sessionId: options.sessionId || null, exitCode: 0 }));
                }
                if (runtimeNotificationHook?.onRunComplete) {
                    Promise.resolve(runtimeNotificationHook.onRunComplete({
                        provider: sessionProviderName,
                        sessionId: options.sessionId || null,
                        exitCode: heldComplete?.exitCode ?? 0,
                        errorText: null,
                    })).catch(() => { });
                }
                return;
            }

            const errSummary = detectedErrors.join(' | ') || (thrownError ? errorMessage(thrownError) : 'Run failed');
            const outcome = await modelRouterService.recordStepError(combo, step, errSummary, {
                sessionId: options.sessionId || null,
            });
            const nextSelection = await modelRouterService.selectStepForCombo(combo, triedStepIds, {
                sessionId: options.sessionId || null,
            });
            const canRetry = Boolean(
                combo.autoRetryOnError !== false
                && outcome.tripped
                && !sawToolUse
                && !sawRealAssistantText
                && nextSelection.step
            );

            if (canRetry) {
                writer.send(createNormalizedMessage({
                    kind: 'text',
                    role: 'assistant',
                    content: `⚡ **Model Router:** **${step.label || step.modelId}** failed (${outcome.reason}). Switching to **${nextSelection.step.label || nextSelection.step.modelId}**…`,
                    provider: sessionProviderName,
                    sessionId: options.sessionId || null,
                }));
                continue;
            }

            if (heldErrors.length > 0) {
                for (const errMsg of heldErrors) {
                    writer.send(errMsg);
                }
            }
            else {
                writer.send(createNormalizedMessage({
                    kind: 'error',
                    content: errSummary,
                    provider: sessionProviderName,
                    sessionId: options.sessionId || null,
                }));
            }
            if (heldComplete) {
                writer.send(heldComplete);
            }
            else {
                writer.send(createCompleteMessage({ provider: sessionProviderName, sessionId: options.sessionId || null, exitCode: 1 }));
            }
            if (runtimeNotificationHook?.onRunComplete) {
                Promise.resolve(runtimeNotificationHook.onRunComplete({
                    provider: sessionProviderName,
                    sessionId: options.sessionId || null,
                    exitCode: 1,
                    errorText: errSummary,
                })).catch(() => { });
            }
            return;
        }

        writer.send(createNormalizedMessage({
            kind: 'error',
            content: `Model Router "${combo.name}" has no available models left to run.`,
            provider: sessionProviderName,
            sessionId: options.sessionId || null,
        }));
        writer.send(createCompleteMessage({ provider: sessionProviderName, sessionId: options.sessionId || null, exitCode: 1 }));
    };

    const run = async (providerName, command, options, writer) => {
        const provider = dependencies.resolveProvider(providerName);
        let selectedModel = typeof options?.model === 'string' && options.model.trim() ? options.model.trim() : null;
        if (options?.sessionId) {
            try {
                const resolved = await dependencies.resolveResumeModel(providerName, options.sessionId, options.model);
                if (resolved)
                    selectedModel = resolved;
            }
            catch { }
        }
        // Production Server mode: a user's instance runs only the models of their group.
        if (!modelAllowed(instanceAllowance(), providerName, selectedModel)) {
            const sessionId = options?.sessionId || null;
            writer.send(createNormalizedMessage({ kind: 'error', content: 'This model is not available for your account. Pick another model.', provider: providerName, sessionId }));
            writer.send(createCompleteMessage({ provider: providerName, sessionId, exitCode: 1 }));
            return;
        }
        if (selectedModel && isComboModelId(selectedModel)) {
            const combo = modelRouterService.getCombo(selectedModel);
            if (combo) {
                return runWithCombo(combo, providerName, command, options, writer);
            }
        }
        const modelEnv = selectedModel ? dependencies.getCustomModelRuntimeEnv(providerName, selectedModel) : null;
        const accountEnv = providerName === 'claude' && options?.accountId && options.accountId !== 'default' && !modelEnv?.ANTHROPIC_API_KEY && !modelEnv?.ANTHROPIC_AUTH_TOKEN
            ? await claudeAccountsService.getAccountRuntimeEnv(options.accountId).catch(() => null)
            : null;
        const customModelEnv = (modelEnv || accountEnv) ? { ...(accountEnv || {}), ...(modelEnv || {}) } : null;
        const upstreamModel = selectedModel ? dependencies.getUpstreamModelId(providerName, selectedModel) : selectedModel;
        const nextOptions = customModelEnv || upstreamModel !== selectedModel
            ? { ...options, ...(customModelEnv ? { customModelEnv } : {}), model: upstreamModel ?? options.model }
            : options;

        let lastErr = null;
        const wrappedWriter = runtimeNotificationHook ? {
            userId: writer.userId,
            isWebSocketWriter: writer.isWebSocketWriter,
            getSessionId: () => writer.getSessionId?.(),
            setSessionId: (sid) => writer.setSessionId?.(sid),
            updateWebSocket: (ws) => writer.updateWebSocket?.(ws),
            sendComplete: (opts) => {
                writer.sendComplete?.(opts);
                Promise.resolve(runtimeNotificationHook.onRunComplete?.({
                    provider: providerName,
                    sessionId: options?.sessionId || null,
                    exitCode: opts?.exitCode ?? 0,
                    errorText: lastErr,
                })).catch(() => { });
            },
            send: (msg) => {
                if (msg?.kind === 'permission_request') {
                    Promise.resolve(runtimeNotificationHook.onPermissionRequest?.(msg)).catch(() => { });
                }
                else if (msg?.kind === 'error') {
                    lastErr = msg.content || msg.error || 'Error';
                }
                else if (msg?.kind === 'complete') {
                    Promise.resolve(runtimeNotificationHook.onRunComplete?.({
                        provider: providerName,
                        sessionId: options?.sessionId || null,
                        exitCode: msg.exitCode ?? 0,
                        errorText: lastErr,
                    })).catch(() => { });
                }
                writer.send(msg);
            },
        } : writer;

        return provider.runtime.run(command, nextOptions, wrappedWriter, createRuntimeContext(provider));
    };

    return {
        run,
        hasRuntime(providerName) {
            try {
                return Boolean(dependencies.resolveProvider(providerName).runtime);
            }
            catch {
                return false;
            }
        },
        getRunner(provider) {
            return (command, options, writer) => run(provider, command, options, writer);
        },
        async abort(providerName, sessionId) {
            return Boolean(await dependencies.resolveProvider(providerName).runtime.abort(sessionId));
        },
        async stopBackgroundTask(providerName, sessionId, taskId) {
            const { runtime } = dependencies.resolveProvider(providerName);
            return Boolean(await runtime.stopBackgroundTask?.(sessionId, taskId));
        },
        async steer(providerName, sessionId, command, options) {
            const { runtime } = dependencies.resolveProvider(providerName);
            return Boolean(await runtime.steer?.(sessionId, command, options));
        },
        hasBackgroundWork(sessionId) {
            return dependencies.listProviders().some((provider) => (provider.runtime.listBackgroundWork?.() ?? []).some((entry) => entry.sessionId === sessionId));
        },
        resolveToolApproval(requestId, decision) {
            for (const provider of dependencies.listProviders()) {
                provider.runtime.permissions?.resolve(requestId, decision);
            }
        },
        getPendingApprovalsForSession(sessionId) {
            return dependencies.listProviders().flatMap((provider) => provider.runtime.permissions?.listPending(sessionId) ?? []);
        },
        async askSideQuestion(providerName, request, sink) {
            try {
                const provider = dependencies.resolveProvider(providerName);
                const context = {
                    ...createRuntimeContext(provider),
                    createQuery: dependencies.createQuery,
                };
                if (provider.runtime.askSideQuestion) {
                    return await provider.runtime.askSideQuestion(request, sink, context);
                }
                return { status: 'error', error: `Provider "${providerName}" has no side questions.`, answer: '' };
            }
            catch (error) {
                return { status: 'error', error: errorMessage(error), answer: '' };
            }
        },
    };
}

export const providerRuntimeService = createProviderRuntimeService();
