import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appConfigDb } from '../../../modules/database/index.js';
import { AppError } from '../../../shared/utils.js';

const ACCOUNTS_CONFIG_KEY = 'claude_accounts:v1';
const CLAUDE_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const CLAUDE_OAUTH_AUTHORIZE_URL = 'https://claude.ai/oauth/authorize';
const CLAUDE_OAUTH_REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback';
const CLAUDE_OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const CLAUDE_OAUTH_SCOPES = 'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload';

const pendingOAuthLogins = new Map();

const getClaudeHomeDir = () => {
    const home = os.homedir();
    return home && home !== '/root' ? home : '/home/dev';
};

const getProfilesRootDir = () => path.join(getClaudeHomeDir(), '.claude-profiles');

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

const readJsonFileSafe = async (filePath) => {
    try {
        return JSON.parse(await fsPromises.readFile(filePath, 'utf8'));
    }
    catch {
        return null;
    }
};

const readRegistry = () => {
    const parsed = safeJsonParse(appConfigDb.get(ACCOUNTS_CONFIG_KEY), []);
    const list = Array.isArray(parsed) ? parsed : [];
    if (!list.some((a) => a && a.id === 'default')) {
        list.unshift({
            id: 'default',
            name: 'Default Account',
            isDefault: true,
            createdAt: new Date().toISOString(),
        });
    }
    return list;
};

const writeRegistry = (list) => {
    appConfigDb.set(ACCOUNTS_CONFIG_KEY, JSON.stringify(list));
};

const slugifyId = (name) => {
    const base = String(name || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 28);
    return `${base || 'acct'}-${crypto.randomBytes(2).toString('hex')}`;
};

const ensureProfileDirScaffold = async (accountId) => {
    if (accountId === 'default') {
        const homeDir = getClaudeHomeDir();
        return {
            configDir: path.join(homeDir, '.claude'),
            credentialsPath: path.join(homeDir, '.claude', '.credentials.json'),
            claudeJsonPath: path.join(homeDir, '.claude.json'),
        };
    }
    const homeDir = getClaudeHomeDir();
    const profileDir = path.join(getProfilesRootDir(), accountId);
    await fsPromises.mkdir(profileDir, { recursive: true, mode: 0o700 });

    // Sync hardened settings.json if missing
    const profileSettings = path.join(profileDir, 'settings.json');
    try {
        await fsPromises.access(profileSettings);
    }
    catch {
        const defaultSettings = await readJsonFileSafe(path.join(homeDir, '.claude', 'settings.json'));
        if (defaultSettings) {
            await fsPromises.writeFile(profileSettings, JSON.stringify(defaultSettings, null, 2), { mode: 0o600 });
        }
    }

    // Symlink skills folder so installed skills work across every Claude account
    const profileSkills = path.join(profileDir, 'skills');
    const defaultSkills = path.join(homeDir, '.claude', 'skills');
    try {
        await fsPromises.lstat(profileSkills);
    }
    catch {
        try {
            await fsPromises.mkdir(defaultSkills, { recursive: true });
            await fsPromises.symlink(defaultSkills, profileSkills);
        }
        catch { }
    }

    // Ensure .claude.json inherits mcpServers (e.g. cloudcli-pc) from default ~/.claude.json
    const profileClaudeJson = path.join(profileDir, '.claude.json');
    const existingProfileJson = (await readJsonFileSafe(profileClaudeJson)) || {};
    const defaultClaudeJson = (await readJsonFileSafe(path.join(homeDir, '.claude.json'))) || {};
    if (!existingProfileJson.mcpServers && defaultClaudeJson.mcpServers) {
        existingProfileJson.mcpServers = defaultClaudeJson.mcpServers;
        await fsPromises.writeFile(profileClaudeJson, JSON.stringify(existingProfileJson, null, 2), { mode: 0o600 });
    }

    return {
        configDir: profileDir,
        credentialsPath: path.join(profileDir, '.credentials.json'),
        claudeJsonPath: profileClaudeJson,
    };
};

const readAccountDetails = async (entry) => {
    const paths = await ensureProfileDirScaffold(entry.id).catch(() => null);
    if (!paths) {
        return { ...entry, authenticated: false, email: entry.email || null };
    }
    const creds = await readJsonFileSafe(paths.credentialsPath);
    const claudeJson = await readJsonFileSafe(paths.claudeJsonPath);
    const oauth = creds?.claudeAiOauth || null;
    const oauthAcct = claudeJson?.oauthAccount || null;
    const apiKey = creds?.apiKey || entry.apiKey || null;
    const oauthToken = creds?.oauthToken || entry.oauthToken || null;
    const hasOAuth = Boolean(oauth?.accessToken || oauth?.refreshToken);
    const authMethod = hasOAuth ? 'oauth' : (oauthToken ? 'oauth_token' : (apiKey ? 'api_key' : 'none'));
    const email = oauthAcct?.emailAddress || creds?.email || entry.email || null;
    const organizationName = oauthAcct?.organizationName || entry.organizationName || null;
    const plan = oauth?.subscriptionType || oauthAcct?.organizationType || entry.plan || null;

    return {
        id: entry.id,
        name: entry.name || email || entry.id,
        isDefault: entry.id === 'default',
        authMethod,
        authenticated: authMethod !== 'none',
        email,
        organizationName,
        plan,
        rateLimitTier: oauth?.rateLimitTier || oauthAcct?.organizationRateLimitTier || null,
        expiresAt: oauth?.expiresAt || null,
        hasRefreshToken: Boolean(oauth?.refreshToken),
        hasApiKey: Boolean(apiKey),
        baseUrl: creds?.baseUrl || entry.baseUrl || null,
        configDir: entry.id === 'default' ? null : paths.configDir,
        createdAt: entry.createdAt,
    };
};

const base64Url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const claudeAccountsService = {
    getPathsForAccount(accountId = 'default') {
        const id = !accountId || accountId === 'default' ? 'default' : String(accountId).trim();
        const homeDir = getClaudeHomeDir();
        if (id === 'default') {
            return {
                id: 'default',
                configDir: path.join(homeDir, '.claude'),
                credentialsPath: path.join(homeDir, '.claude', '.credentials.json'),
                claudeJsonPath: path.join(homeDir, '.claude.json'),
            };
        }
        const profileDir = path.join(getProfilesRootDir(), id);
        return {
            id,
            configDir: profileDir,
            credentialsPath: path.join(profileDir, '.credentials.json'),
            claudeJsonPath: path.join(profileDir, '.claude.json'),
        };
    },

    async listAccounts() {
        const reg = readRegistry();
        return Promise.all(reg.map((entry) => readAccountDetails(entry)));
    },

    async getAccount(accountId = 'default') {
        const reg = readRegistry();
        const entry = reg.find((a) => a.id === (accountId || 'default'));
        if (!entry)
            return null;
        return readAccountDetails(entry);
    },

    async getAccountRuntimeEnv(accountId = 'default') {
        const id = !accountId || accountId === 'default' ? 'default' : String(accountId).trim();
        if (id === 'default') {
            return {};
        }
        const reg = readRegistry();
        const entry = reg.find((a) => a.id === id);
        if (!entry) {
            throw new AppError(`Claude account "${id}" not found.`, { code: 'ACCOUNT_NOT_FOUND', statusCode: 404 });
        }
        const paths = await ensureProfileDirScaffold(id);
        const creds = await readJsonFileSafe(paths.credentialsPath);
        const env = {
            CLAUDE_CONFIG_DIR: paths.configDir,
        };
        if (creds?.apiKey) {
            env.ANTHROPIC_API_KEY = creds.apiKey;
        }
        if (creds?.oauthToken) {
            env.CLAUDE_CODE_OAUTH_TOKEN = creds.oauthToken;
        }
        if (creds?.baseUrl) {
            env.ANTHROPIC_BASE_URL = creds.baseUrl;
        }
        return env;
    },

    async ensureFreshOAuthToken(accountId = 'default') {
        const paths = this.getPathsForAccount(accountId);
        const creds = await readJsonFileSafe(paths.credentialsPath);
        const oauth = creds?.claudeAiOauth;
        if (!oauth?.accessToken) {
            return { creds, claudeJson: await readJsonFileSafe(paths.claudeJsonPath) };
        }
        const expiresAt = typeof oauth.expiresAt === 'number' ? oauth.expiresAt : 0;
        const shouldRefresh = expiresAt > 0 && Date.now() >= (expiresAt - 5 * 60_000) && Boolean(oauth.refreshToken);
        if (shouldRefresh) {
            try {
                const resp = await fetch(CLAUDE_OAUTH_TOKEN_URL, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'User-Agent': 'claude-cli/2.1.332 (external, cli)',
                    },
                    body: JSON.stringify({
                        grant_type: 'refresh_token',
                        refresh_token: oauth.refreshToken,
                        client_id: CLAUDE_OAUTH_CLIENT_ID,
                    }),
                    signal: AbortSignal.timeout(10_000),
                });
                if (resp.ok) {
                    const data = await resp.json();
                    const updatedOAuth = {
                        ...oauth,
                        accessToken: data.access_token || oauth.accessToken,
                        refreshToken: data.refresh_token || oauth.refreshToken,
                        expiresAt: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : oauth.expiresAt,
                        ...(data.scope ? { scopes: String(data.scope).split(/\s+/).filter(Boolean) } : {}),
                    };
                    const updatedCreds = { ...creds, claudeAiOauth: updatedOAuth };
                    await fsPromises.writeFile(paths.credentialsPath, JSON.stringify(updatedCreds, null, 2), { mode: 0o600 });
                    return { creds: updatedCreds, claudeJson: await readJsonFileSafe(paths.claudeJsonPath), refreshed: true };
                }
            }
            catch { }
        }
        return { creds, claudeJson: await readJsonFileSafe(paths.claudeJsonPath) };
    },

    startOAuthLogin({ name = '', accountId = '' } = {}) {
        const now = Date.now();
        for (const [k, v] of pendingOAuthLogins.entries()) {
            if (now - v.createdAt > 15 * 60_000) {
                pendingOAuthLogins.delete(k);
            }
        }
        const verifier = base64Url(crypto.randomBytes(32));
        const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
        const state = base64Url(crypto.randomBytes(32));
        const loginId = `oauth_${crypto.randomBytes(6).toString('hex')}`;
        const params = new URLSearchParams({
            code: 'true',
            client_id: CLAUDE_OAUTH_CLIENT_ID,
            response_type: 'code',
            redirect_uri: CLAUDE_OAUTH_REDIRECT_URI,
            scope: CLAUDE_OAUTH_SCOPES,
            code_challenge: challenge,
            code_challenge_method: 'S256',
            state,
        });
        const authorizeUrl = `${CLAUDE_OAUTH_AUTHORIZE_URL}?${params.toString()}`;
        pendingOAuthLogins.set(loginId, {
            loginId,
            name: String(name || '').trim(),
            accountId: String(accountId || '').trim(),
            verifier,
            state,
            createdAt: now,
        });
        return { loginId, authorizeUrl };
    },

    async completeOAuthLogin({ loginId, code, name = '' } = {}) {
        const pending = pendingOAuthLogins.get(String(loginId || '').trim());
        if (!pending) {
            throw new AppError('OAuth session expired or not found. Start login again.', { code: 'OAUTH_SESSION_NOT_FOUND', statusCode: 400 });
        }
        let raw = String(code || '').trim();
        if (!raw) {
            throw new AppError('Authorization code is required.', { code: 'OAUTH_CODE_REQUIRED', statusCode: 400 });
        }
        let authCode = raw;
        let returnedState = pending.state;
        if (raw.startsWith('http://') || raw.startsWith('https://')) {
            try {
                const parsed = new URL(raw);
                authCode = parsed.searchParams.get('code') || raw;
                returnedState = parsed.searchParams.get('state') || pending.state;
            }
            catch { }
        }
        else if (raw.includes('#')) {
            const parts = raw.split('#');
            authCode = parts[0].trim();
            returnedState = parts[1]?.trim() || pending.state;
        }
        if (returnedState !== pending.state) {
            throw new AppError('OAuth state mismatch. Please start login again.', { code: 'OAUTH_STATE_MISMATCH', statusCode: 400 });
        }

        const tokenResp = await fetch(CLAUDE_OAUTH_TOKEN_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': 'claude-cli/2.1.332 (external, cli)',
            },
            body: JSON.stringify({
                grant_type: 'authorization_code',
                client_id: CLAUDE_OAUTH_CLIENT_ID,
                code: authCode,
                redirect_uri: CLAUDE_OAUTH_REDIRECT_URI,
                code_verifier: pending.verifier,
                state: returnedState,
            }),
            signal: AbortSignal.timeout(15_000),
        });
        const text = await tokenResp.text();
        let data = null;
        try {
            data = JSON.parse(text);
        }
        catch { }
        if (!tokenResp.ok || !data?.access_token) {
            throw new AppError(data?.error_description || data?.error?.message || data?.error || `OAuth token exchange failed (${tokenResp.status})`, {
                code: 'OAUTH_TOKEN_EXCHANGE_FAILED',
                statusCode: 400,
            });
        }
        pendingOAuthLogins.delete(pending.loginId);

        const acctInfo = data.account || {};
        const orgInfo = data.organization || {};
        const email = acctInfo.email_address || acctInfo.email || null;
        const orgName = orgInfo.name || null;
        const acctName = String(name || pending.name || email || 'Claude Account').trim();
        const targetId = pending.accountId && pending.accountId !== 'new'
            ? pending.accountId
            : slugifyId(email ? email.split('@')[0] : acctName);

        const paths = await ensureProfileDirScaffold(targetId);
        const credsPayload = {
            claudeAiOauth: {
                accessToken: data.access_token,
                refreshToken: data.refresh_token || null,
                expiresAt: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : Date.now() + 8 * 3600_000,
                scopes: String(data.scope || CLAUDE_OAUTH_SCOPES).split(/\s+/).filter(Boolean),
                subscriptionType: orgInfo.organization_type || acctInfo.subscription_type || 'claude_max',
                rateLimitTier: orgInfo.rate_limit_tier || null,
            },
        };
        await fsPromises.writeFile(paths.credentialsPath, JSON.stringify(credsPayload, null, 2), { mode: 0o600 });

        const claudeJson = (await readJsonFileSafe(paths.claudeJsonPath)) || {};
        claudeJson.oauthAccount = {
            ...(claudeJson.oauthAccount || {}),
            accountUuid: acctInfo.uuid || claudeJson.oauthAccount?.accountUuid,
            emailAddress: email || claudeJson.oauthAccount?.emailAddress,
            organizationUuid: orgInfo.uuid || claudeJson.oauthAccount?.organizationUuid,
            organizationName: orgName || claudeJson.oauthAccount?.organizationName,
            organizationType: orgInfo.organization_type || claudeJson.oauthAccount?.organizationType,
            billingType: orgInfo.billing_type || claudeJson.oauthAccount?.billingType,
            organizationRateLimitTier: orgInfo.rate_limit_tier || claudeJson.oauthAccount?.organizationRateLimitTier,
        };
        await fsPromises.writeFile(paths.claudeJsonPath, JSON.stringify(claudeJson, null, 2), { mode: 0o600 });

        const reg = readRegistry();
        const existingIdx = reg.findIndex((a) => a.id === targetId);
        const entry = {
            id: targetId,
            name: acctName,
            email,
            organizationName: orgName,
            isDefault: targetId === 'default',
            createdAt: existingIdx !== -1 ? reg[existingIdx].createdAt : new Date().toISOString(),
        };
        if (existingIdx !== -1) {
            reg[existingIdx] = entry;
        }
        else {
            reg.push(entry);
        }
        writeRegistry(reg);
        return readAccountDetails(entry);
    },

    async importAccount(payload = {}) {
        const name = String(payload.name || '').trim() || 'Imported Account';
        const targetId = payload.id && String(payload.id).trim() ? String(payload.id).trim() : slugifyId(name);
        if (targetId === 'default' && payload.createNew) {
            throw new AppError('Cannot overwrite default ID with createNew.', { code: 'INVALID_ACCOUNT_ID', statusCode: 400 });
        }
        const paths = await ensureProfileDirScaffold(targetId);
        let credsPayload = {};
        if (payload.credentialsJson) {
            const parsed = typeof payload.credentialsJson === 'string'
                ? safeJsonParse(payload.credentialsJson, null)
                : payload.credentialsJson;
            if (!parsed || typeof parsed !== 'object') {
                throw new AppError('Invalid credentials JSON.', { code: 'INVALID_CREDENTIALS_JSON', statusCode: 400 });
            }
            credsPayload = parsed;
        }
        else if (payload.oauthToken) {
            credsPayload = { oauthToken: String(payload.oauthToken).trim() };
        }
        else if (payload.apiKey) {
            credsPayload = {
                apiKey: String(payload.apiKey).trim(),
                ...(payload.baseUrl ? { baseUrl: String(payload.baseUrl).trim() } : {}),
            };
        }
        else {
            throw new AppError('Provide credentialsJson, oauthToken, or apiKey.', { code: 'CREDENTIALS_REQUIRED', statusCode: 400 });
        }

        await fsPromises.writeFile(paths.credentialsPath, JSON.stringify(credsPayload, null, 2), { mode: 0o600 });
        if (payload.email) {
            const cj = (await readJsonFileSafe(paths.claudeJsonPath)) || {};
            cj.oauthAccount = { ...(cj.oauthAccount || {}), emailAddress: String(payload.email).trim() };
            await fsPromises.writeFile(paths.claudeJsonPath, JSON.stringify(cj, null, 2), { mode: 0o600 });
        }

        const reg = readRegistry();
        const existingIdx = reg.findIndex((a) => a.id === targetId);
        const entry = {
            id: targetId,
            name,
            email: payload.email ? String(payload.email).trim() : (credsPayload.email || null),
            isDefault: targetId === 'default',
            createdAt: existingIdx !== -1 ? reg[existingIdx].createdAt : new Date().toISOString(),
        };
        if (existingIdx !== -1) {
            reg[existingIdx] = entry;
        }
        else {
            reg.push(entry);
        }
        writeRegistry(reg);
        return readAccountDetails(entry);
    },

    async deleteAccount(accountId) {
        const id = String(accountId || '').trim();
        if (!id || id === 'default') {
            throw new AppError('Cannot delete the default account.', { code: 'CANNOT_DELETE_DEFAULT', statusCode: 400 });
        }
        const reg = readRegistry();
        const idx = reg.findIndex((a) => a.id === id);
        if (idx === -1) {
            throw new AppError('Account not found.', { code: 'ACCOUNT_NOT_FOUND', statusCode: 404 });
        }
        reg.splice(idx, 1);
        writeRegistry(reg);
        try {
            await fsPromises.rm(path.join(getProfilesRootDir(), id), { recursive: true, force: true });
        }
        catch { }
        return { deleted: true, id };
    },
};
