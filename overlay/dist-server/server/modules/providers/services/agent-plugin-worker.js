// Runs OpenCode-style plugins (`export default { setup(ctx) }`) in a child process of the CloudCLI server, so a slow
// or crashing plugin (auto-typecheck runs tsc synchronously) cannot stall the server. The parent talks to it through
// agent-plugins.service.js; nothing here knows about Claude Code, it only speaks the OpenCode hook names.
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const EXT = /\.(?:ts|mts|js|mjs)$/;
const HOOKS = ['session.prompt', 'session.context', 'session.compaction', 'session.retry', 'tool.execute.before', 'tool.execute.after'];
const state = { dir: '', disabled: new Set(), modules: null, instances: new Map() };

const message = (e) => String(e?.message || e).slice(0, 400);
// The parent may close the channel while a reply is on its way (reload, shutdown); that is not an error here.
const send = (m) => process.send(m, undefined, undefined, () => { });
process.on('error', () => process.exit(0));

async function loadModules() {
    let files = [];
    try {
        files = fs.readdirSync(state.dir).filter((n) => EXT.test(n) && !n.endsWith('.d.ts') && !n.startsWith('.')).sort();
    }
    catch { }
    const out = [];
    for (const file of files) {
        const name = file.replace(EXT, '');
        if (state.disabled.has(name)) {
            out.push({ name, file, disabled: true });
            continue;
        }
        try {
            const full = path.join(state.dir, file);
            // The query makes a reload pick up an edited file instead of the cached module.
            const mod = await import(`${pathToFileURL(full).href}?v=${fs.statSync(full).mtimeMs}`);
            const plugin = mod.default;
            if (typeof plugin !== 'function' && typeof plugin?.setup !== 'function') {
                throw new Error('the default export must be a function or { setup(ctx) }');
            }
            out.push({ name, file, setup: (ctx) => (typeof plugin === 'function' ? plugin(ctx) : plugin.setup(ctx)) });
        }
        catch (e) {
            out.push({ name, file, error: message(e) });
        }
    }
    return out;
}

// One set of hooks per project folder, like OpenCode runs each plugin once per project.
function instanceFor(cwd) {
    if (!state.instances.has(cwd)) {
        state.instances.set(cwd, (async () => {
            const modules = await (state.modules ??= loadModules());
            const inst = { hooks: Object.fromEntries(HOOKS.map((h) => [h, []])), plugins: [], commands: [] };
            for (const m of modules) {
                const entry = { name: m.name, file: m.file, disabled: Boolean(m.disabled), error: m.error || null, hooks: {} };
                inst.plugins.push(entry);
                if (!m.setup) continue;
                const add = (key, cb) => {
                    if (!HOOKS.includes(key) || typeof cb !== 'function') return;
                    inst.hooks[key].push({ plugin: m.name, cb });
                    entry.hooks[key] = (entry.hooks[key] || 0) + 1;
                };
                const ctx = {
                    location: { directory: cwd },
                    options: {},
                    session: {
                        hook: async (name, cb) => add(`session.${name}`, cb),
                        get: async () => ({}),
                        // Delivered into the running turn by the parent (read at the next tool call).
                        steer: async (sessionID, text) => { send({ type: 'steer', sessionID, text: String(text) }); return true; },
                    },
                    tool: { hook: async (name, cb) => add(`tool.${name}`, cb) },
                    command: { transform: async (cb) => { await cb({ add: (c) => inst.commands.push({ plugin: m.name, ...c }) }); } },
                };
                try {
                    await m.setup(ctx);
                }
                catch (e) {
                    entry.error = message(e);
                }
            }
            return inst;
        })());
    }
    return state.instances.get(cwd);
}

async function runHook({ cwd, hook, event }) {
    const inst = await instanceFor(cwd);
    const errors = [];
    let blocked = null;
    for (const h of inst.hooks[hook] || []) {
        try {
            await h.cb(event);
        }
        catch (e) {
            // A throw in execute.before stops the tool call, as in OpenCode (the safety guard relies on it).
            if (hook === 'tool.execute.before') {
                blocked = message(e);
                break;
            }
            errors.push({ plugin: h.plugin, message: message(e) });
        }
    }
    return { event, blocked, errors };
}

const handlers = {
    config: (msg) => {
        state.dir = msg.dir;
        state.disabled = new Set(msg.disabled || []);
        state.modules = null;
        state.instances.clear();
        return {};
    },
    run: runHook,
    // The pack's own web panel API (yabtsp), called in-process the way its HTTP server would: state and preset.
    pack: async ({ cwd, method, path: urlPath, body }) => {
        await instanceFor(cwd); // the panel registers its handler while its plugin sets up
        const handler = globalThis.__OPENCODE_PACK_HANDLER__;
        if (typeof handler !== 'function') return { available: false };
        return new Promise((resolve) => {
            const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
            req.url = urlPath;
            req.method = method;
            let status = 0;
            handler(req, {
                writeHead: (s) => { status = s; },
                end: (chunk) => {
                    let json = null;
                    try { json = JSON.parse(String(chunk || 'null')); } catch { }
                    resolve({ available: true, status, json });
                },
            });
        });
    },
    status: async ({ cwd }) => {
        const inst = await instanceFor(cwd);
        // Commands carry functions, which cannot cross the process boundary: names and descriptions only.
        return { plugins: inst.plugins, commands: inst.commands.map((c) => ({ plugin: c.plugin, name: String(c.name ?? ''), description: String(c.description ?? '') })) };
    },
};

// The parent is gone: leave, even though a plugin may still hold a server port open.
process.on('disconnect', () => process.exit(0));

process.on('message', async (msg) => {
    try {
        const result = await handlers[msg.op](msg);
        send({ id: msg.id, ok: true, ...result });
    }
    catch (e) {
        send({ id: msg.id, ok: false, error: message(e) });
    }
});
