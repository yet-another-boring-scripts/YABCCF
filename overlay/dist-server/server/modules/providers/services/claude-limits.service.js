import { claudeAccountsService } from '../../../modules/providers/services/claude-accounts.service.js';
import { limitSessionsService } from './limit-sessions.service.js';

const cachedByAccount = new Map();
const cachedAtByAccount = new Map();
const lastGoodByAccount = new Map();
const lastUpstreamByAccount = new Map();

function mapUsageWindow(win) {
    if (!win || typeof win !== 'object')
        return null;
    return {
        utilization: typeof win.utilization === 'number' ? win.utilization : null,
        resetsAt: typeof win.resets_at === 'string' ? win.resets_at : (typeof win.resetsAt === 'string' ? win.resetsAt : null),
    };
}

// Every caller (card, router, run-complete sample) goes through here, so each fresh reading feeds the sessions-left ledger.
export async function getClaudeLimitsSnapshot(opts = {}) {
    return limitSessionsService.annotate(await fetchLimitsSnapshot(opts));
}

async function fetchLimitsSnapshot({ forceRefresh = false, accountId = 'default' } = {}) {
    const acctId = !accountId || accountId === 'default' ? 'default' : String(accountId).trim();
    const now = Date.now();
    const cached = cachedByAccount.get(acctId) || null;
    const cachedAt = cachedAtByAccount.get(acctId) || 0;
    const lastGood = lastGoodByAccount.get(acctId) || null;
    const lastUpstream = lastUpstreamByAccount.get(acctId) || 0;
    const lastStatus = cached?.error?.status;
    const ttlMs = lastStatus === 429 ? 300_000 : 180_000;

    if (forceRefresh && lastStatus === 429 && (now - lastUpstream) < 15_000 && cached) {
        if (lastGood) {
            return {
                ...lastGood,
                accountId: acctId,
                stale: true,
                rateLimited: true,
                error: cached.error,
                errorAt: cached.fetchedAt,
            };
        }
        return cached;
    }

    if (!forceRefresh && cached && (now - cachedAt) < ttlMs) {
        if (!cached.ok && lastGood && (cached.error?.status === 429 || cached.error?.status >= 500 || cached.error?.status === 0)) {
            return {
                ...lastGood,
                accountId: acctId,
                stale: true,
                rateLimited: cached.error?.status === 429,
                error: cached.error,
                errorAt: cached.fetchedAt,
            };
        }
        return cached;
    }

    const { creds, claudeJson } = await claudeAccountsService.ensureFreshOAuthToken(acctId);
    const oauth = creds?.claudeAiOauth || null;
    const oauthAcct = claudeJson?.oauthAccount || null;
    const account = {
        id: acctId,
        email: oauthAcct?.emailAddress || creds?.email || null,
        organizationName: oauthAcct?.organizationName || null,
        organizationType: oauthAcct?.organizationType || oauth?.subscriptionType || null,
        billingType: oauthAcct?.billingType || null,
        rateLimitTier: oauth?.rateLimitTier || oauthAcct?.organizationRateLimitTier || null,
        expiresAt: oauth?.expiresAt || null,
    };

    const accessToken = oauth?.accessToken || creds?.oauthToken || null;
    if (!accessToken) {
        const isApiKeyOnly = Boolean(creds?.apiKey);
        const payload = {
            ok: false,
            accountId: acctId,
            fetchedAt: new Date().toISOString(),
            account,
            limits: null,
            error: {
                status: isApiKeyOnly ? 200 : 401,
                code: isApiKeyOnly ? 'api_key_account' : 'no_credentials',
                message: isApiKeyOnly ? 'API Key profile (no OAuth usage window).' : 'Claude OAuth token not found for this profile.',
            },
        };
        cachedByAccount.set(acctId, payload);
        cachedAtByAccount.set(acctId, now);
        return payload;
    }

    lastUpstreamByAccount.set(acctId, now);
    try {
        const resp = await fetch('https://api.anthropic.com/api/oauth/usage', {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${accessToken}`,
                'anthropic-beta': 'oauth-2025-04-20',
                'anthropic-version': '2023-06-01',
                'User-Agent': 'claude-cli/2.1.332 (external, cli)',
                'x-app': 'cli',
                'Accept': 'application/json',
            },
            signal: AbortSignal.timeout(8000),
        });
        const text = await resp.text();
        let data = null;
        try {
            data = JSON.parse(text);
        }
        catch { }

        if (!resp.ok) {
            const errObj = data?.error || {};
            const errInfo = {
                status: resp.status,
                code: errObj?.details?.error_code || errObj?.type || 'http_error',
                message: errObj?.message || text.slice(0, 300) || `HTTP ${resp.status}`,
            };
            const payload = {
                ok: false,
                accountId: acctId,
                fetchedAt: new Date().toISOString(),
                account,
                limits: null,
                error: errInfo,
            };
            if (resp.status === 401 || resp.status === 403) {
                lastGoodByAccount.delete(acctId);
            }
            cachedByAccount.set(acctId, payload);
            cachedAtByAccount.set(acctId, now);
            if (lastGood && (resp.status === 429 || resp.status >= 500)) {
                return {
                    ...lastGood,
                    accountId: acctId,
                    stale: true,
                    rateLimited: resp.status === 429,
                    error: errInfo,
                    errorAt: payload.fetchedAt,
                };
            }
            return payload;
        }

        const extra = data?.extra_usage && typeof data.extra_usage === 'object'
            ? {
                isEnabled: Boolean(data.extra_usage.is_enabled),
                monthlyLimit: data.extra_usage.monthly_limit ?? null,
                usedCredits: data.extra_usage.used_credits ?? null,
                utilization: typeof data.extra_usage.utilization === 'number' ? data.extra_usage.utilization : null,
            }
            : null;
        const payload = {
            ok: true,
            accountId: acctId,
            fetchedAt: new Date().toISOString(),
            account,
            limits: {
                fiveHour: mapUsageWindow(data?.five_hour),
                sevenDay: mapUsageWindow(data?.seven_day),
                sevenDaySonnet: mapUsageWindow(data?.seven_day_sonnet),
                sevenDayOpus: mapUsageWindow(data?.seven_day_opus),
                extraUsage: extra,
            },
            error: null,
        };
        cachedByAccount.set(acctId, payload);
        cachedAtByAccount.set(acctId, now);
        lastGoodByAccount.set(acctId, payload);
        return payload;
    }
    catch (err) {
        const errInfo = {
            status: 0,
            code: 'network_error',
            message: err instanceof Error ? err.message : String(err),
        };
        const payload = {
            ok: false,
            accountId: acctId,
            fetchedAt: new Date().toISOString(),
            account,
            limits: null,
            error: errInfo,
        };
        cachedByAccount.set(acctId, payload);
        cachedAtByAccount.set(acctId, now);
        if (lastGood) {
            return {
                ...lastGood,
                accountId: acctId,
                stale: true,
                rateLimited: false,
                error: errInfo,
                errorAt: payload.fetchedAt,
            };
        }
        return payload;
    }
}

export async function getAllClaudeLimitsSnapshots({ forceRefresh = false } = {}) {
    const accounts = await claudeAccountsService.listAccounts();
    const snapshots = await Promise.all(accounts.map(async (acct) => ({
        accountInfo: acct,
        snapshot: await getClaudeLimitsSnapshot({ forceRefresh, accountId: acct.id }),
    })));
    return snapshots;
}
