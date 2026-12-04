// Production Server mode: every non-admin user gets their own CloudCLI process ("instance") with its own HOME, database
// and workspace folder, started on demand behind the gateway. The instance runs in platform mode (no login of its own:
// the gateway has already checked the user) and refuses any request without the gateway secret.
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { apiKeysDb, providerModelsDb } from '../database/index.js';
import { ALLOWED_KEY, ProductionError, allowanceFor, getUser, modelAllowed } from './production.db.js';

const run = promisify(execFile);
const SERVER_DIR = path.dirname(fileURLToPath(new URL('../../index.js', import.meta.url)));
const DB_INDEX = new URL('../database/index.js', import.meta.url).href;
// Custom models reachable through /v1, by provider (see yabccf-api): Anthropic-compatible and OpenAI-compatible.
const V1_PROVIDERS = { claude: '', codex: '/v1' };

// The instance does not inherit the main server's environment: provider keys (ANTHROPIC_*, OPENAI_*) stay out of it.
const PASS_ENV = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'SHELL', 'USER', 'LOGNAME', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy'];

// Runs inside the instance's own environment: creates its database and user row and writes the models the gateway allows.
const SYNC_SCRIPT = `
const plan = JSON.parse(process.env.YABCCF_SYNC);
const { initializeDatabase, userDb, appConfigDb, providerModelsDb } = await import(process.env.YABCCF_DB_INDEX);
await initializeDatabase();
if (!userDb.hasUsers()) userDb.createUser(plan.username, '!'); // '!' never matches a password: the instance has no login of its own
appConfigDb.set(plan.allowedKey, JSON.stringify(plan.items));
const MANAGED = 'yabccf_managed_models:v1';
const wanted = new Set(plan.models.map((m) => JSON.stringify([m.provider, m.id])));
for (const [provider, id] of JSON.parse(appConfigDb.get(MANAGED) || '[]')) {
    if (wanted.has(JSON.stringify([provider, id]))) continue;
    const record = providerModelsDb.findCustomProviderModelByModelId(provider, id);
    if (record) providerModelsDb.deleteCustomProviderModel(provider, record.recordId, null);
}
for (const m of plan.models) {
    const input = { id: m.id, model: m.name, config: { baseUrl: m.baseUrl, apiKey: plan.apiKey, authType: 'api_key' }, ...(m.effort ? { effort: m.effort } : {}) };
    const record = providerModelsDb.findCustomProviderModelByModelId(m.provider, m.id);
    if (record) providerModelsDb.updateCustomProviderModel(m.provider, record.recordId, input);
    else providerModelsDb.createCustomProviderModel(m.provider, input);
}
appConfigDb.set(MANAGED, JSON.stringify(plan.models.map((m) => [m.provider, m.id])));
`;

const freePort = () => new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address();
        probe.close(() => resolve(port));
    });
});

const healthy = (port) => new Promise((resolve) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 1500 }, (response) => {
        response.resume();
        resolve(response.statusCode === 200);
    });
    request.on('error', () => resolve(false));
    request.on('timeout', () => { request.destroy(); resolve(false); });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createInstances({
    baseDir = path.join(os.homedir(), '.cloudcli', 'users'),
    mainUrl = () => `http://127.0.0.1:${process.env.SERVER_PORT || 3001}`,
    maxInstances = Number(process.env.YABCCF_MAX_INSTANCES) || 10,
    startTimeoutMs = 45_000,
} = {}) {
    const running = new Map(); // userId -> { child, port, secret, ready }

    const paths = (userId) => {
        const root = path.join(baseDir, String(userId));
        const home = path.join(root, 'home');
        return { root, home, db: path.join(home, '.cloudcli', 'auth.db'), workspace: path.join(home, 'workspace'), log: path.join(root, 'instance.log'), pid: path.join(root, 'instance.pid') };
    };

    const instanceKey = (userId) => {
        const existing = apiKeysDb.getApiKeys(userId).find((key) => key.key_name === 'instance' && key.is_active);
        return existing ? existing.api_key : apiKeysDb.createApiKey(userId, 'instance').apiKey;
    };

    /** What the user's instance gets: the models of their group, reached through this server's /v1 with the user's own key. */
    function buildPlan(user) {
        const allowance = allowanceFor(user.id) ?? [];
        const url = mainUrl();
        const models = [];
        for (const [provider, suffix] of Object.entries(V1_PROVIDERS)) {
            for (const record of providerModelsDb.listCustomProviderModels(provider)) {
                if (!record.config?.baseUrl || !record.config.apiKey || !modelAllowed(allowance, provider, record.modelId)) continue;
                models.push({ provider, id: record.modelId, name: record.model, effort: record.effort, baseUrl: `${url}${suffix}` });
            }
        }
        return { username: user.username, items: allowance, models, apiKey: instanceKey(user.id), allowedKey: ALLOWED_KEY };
    }

    const instanceEnv = (userId, port, secret) => {
        const p = paths(userId);
        const env = Object.fromEntries(PASS_ENV.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
        return {
            ...env,
            HOME: p.home,
            DATABASE_PATH: p.db,
            WORKSPACES_ROOT: p.workspace,
            HOST: '127.0.0.1',
            SERVER_PORT: String(port),
            VITE_IS_PLATFORM: 'true',
            YABCCF_GATEWAY_SECRET: secret,
        };
    };

    /** Creates or updates the instance's database for the user's current group. Safe to run while the instance is up. */
    async function sync(userId, port = 0, secret = '-') {
        const user = getUser(userId);
        if (!user || !user.active) throw new ProductionError(404, 'No such active user', 'NOT_FOUND');
        const p = paths(userId);
        fs.mkdirSync(path.dirname(p.db), { recursive: true });
        fs.mkdirSync(p.workspace, { recursive: true });
        await run(process.execPath, ['--input-type=module', '-e', SYNC_SCRIPT], {
            env: { ...instanceEnv(userId, port, secret), YABCCF_SYNC: JSON.stringify(buildPlan(user)), YABCCF_DB_INDEX: DB_INDEX },
            timeout: 60_000,
        });
    }

    const killStale = (pidFile) => {
        try {
            const pid = Number(fs.readFileSync(pidFile, 'utf8'));
            // Only a leftover instance of ours: the command line must be the server entry point.
            if (pid > 1 && fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(path.join(SERVER_DIR, 'index.js'))) process.kill(pid, 'SIGTERM');
        }
        catch { /* no pid file, or the process is gone */ }
    };

    async function start(userId, entry) {
        const user = getUser(userId);
        if (!user || !user.active) throw new ProductionError(404, 'No such active user', 'NOT_FOUND');
        if (running.size >= maxInstances) throw new ProductionError(503, 'Too many active users right now. Ask the admin to stop an idle instance.', 'TOO_MANY_INSTANCES');
        const p = paths(userId);
        fs.mkdirSync(p.root, { recursive: true, mode: 0o700 });
        killStale(p.pid);
        const port = await freePort();
        const secret = crypto.randomBytes(24).toString('hex');
        await sync(userId, port, secret);
        const log = fs.openSync(p.log, 'a');
        const child = spawn(process.execPath, [path.join(SERVER_DIR, 'index.js')], { env: instanceEnv(userId, port, secret), stdio: ['ignore', log, log], cwd: p.home });
        fs.closeSync(log);
        fs.writeFileSync(p.pid, String(child.pid));
        Object.assign(entry, { child, port, secret });
        let exited = false;
        child.once('error', () => { exited = true; });
        child.once('exit', () => {
            exited = true;
            if (running.get(userId) === entry) running.delete(userId);
        });
        const deadline = Date.now() + startTimeoutMs;
        while (!(await healthy(port))) {
            if (exited || Date.now() > deadline) {
                child.kill('SIGKILL');
                throw new ProductionError(503, 'Your workspace did not start. Try again in a moment.', 'INSTANCE_START_FAILED');
            }
            await sleep(250);
        }
    }

    return {
        /** {port, secret} of the user's instance, started if needed. Concurrent callers share one start. */
        async ensure(userId) {
            let entry = running.get(userId);
            if (!entry) {
                entry = { ready: undefined };
                running.set(userId, entry);
                entry.ready = start(userId, entry).catch((error) => {
                    if (running.get(userId) === entry) running.delete(userId);
                    throw error;
                });
            }
            await entry.ready;
            return { port: entry.port, secret: entry.secret };
        },
        sync: async (userId) => {
            const entry = running.get(userId);
            await entry?.ready?.catch(() => {});
            // A running instance keeps its secret and port: sync only rewrites its database.
            if (fs.existsSync(paths(userId).db)) await sync(userId, entry?.port, entry?.secret);
        },
        isRunning: (userId) => Boolean(running.get(userId)?.port),
        stop(userId) {
            const entry = running.get(userId);
            running.delete(userId);
            entry?.child?.kill('SIGTERM');
            return Boolean(entry);
        },
        stopAll() {
            for (const userId of [...running.keys()]) this.stop(userId);
        },
        paths,
    };
}

export const instances = createInstances();
process.on('exit', () => instances.stopAll());
