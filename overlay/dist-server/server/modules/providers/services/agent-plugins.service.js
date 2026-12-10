// OpenCode-style plugin host for Claude Code sessions.
//
// Plugins (`~/.cloudcli/agent-plugins/*.ts|js|mjs`, `export default { setup(ctx) }`) run in agent-plugin-worker.js.
// This file turns Claude Agent SDK hooks into the OpenCode hooks they know and applies what they answer:
//
//   UserPromptSubmit      -> session.prompt, then session.context (rules and notes go back as additionalContext)
//   PreToolUse            -> tool.execute.before   (a throw denies the tool call; edited input becomes updatedInput)
//   PostToolUse           -> tool.execute.after    (edited output replaces the tool output; notes go back as additionalContext)
//   PostToolUseFailure    -> tool.execute.after with status "error"
//   PreCompact            -> session.compaction
//
// additionalContext is read by the model at the next step of the same turn, which is the steering the plugins need.
// ctx.session.steer(sessionID, text) steers a message into the running turn from a plugin directly.
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appConfigDb } from '../../../modules/database/index.js';
import { AppError } from '../../../shared/utils.js';
import { COMPACTION_MODELS, customCompactionTarget } from './compaction.service.js';

const DISABLED_KEY = 'agent_plugins:disabled:v1';
const OFF_KEY = 'agent_plugins:off:v1'; // '1' = every chat runs without plugins (the "no plugin" baseline of the savings table)
const WORKER = fileURLToPath(new URL('./agent-plugin-worker.js', import.meta.url));
const EXT = /\.(?:ts|mts|js|mjs)$/;
const MAX_HISTORY = 60;
const TIMEOUT = { before: 5000, after: 15000, context: 5000, compaction: 5000, status: 15000 };

export const pluginsDir = () => process.env.CLOUDCLI_AGENT_PLUGINS_DIR || path.join(os.homedir(), '.cloudcli', 'agent-plugins');
const listFiles = () => {
    try { return fs.readdirSync(pluginsDir()).filter((n) => EXT.test(n) && !n.endsWith('.d.ts') && !n.startsWith('.')).sort(); }
    catch { return []; }
};
const isOff = () => appConfigDb.get(OFF_KEY) === '1';
const readDisabled = () => {
    try {
        const v = JSON.parse(appConfigDb.get(DISABLED_KEY) || '[]');
        return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
    }
    catch { return []; }
};

// ---------- worker process ----------
let worker = null;
let seq = 0;
let timeouts = 0;
const pending = new Map();
const steerTargets = new Map(); // sessionID -> (text) => Promise<boolean>

function stopWorker() {
    const w = worker;
    worker = null;
    w?.kill();
}
function startWorker() {
    const child = fork(WORKER, [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], serialization: 'advanced' });
    child.on('message', (msg) => {
        if (msg.type === 'steer') {
            void steerTargets.get(msg.sessionID)?.(msg.text);
            return;
        }
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        timeouts = 0;
        p.resolve(msg);
    });
    child.on('exit', () => {
        if (worker === child) worker = null;
        for (const [id, p] of pending) {
            clearTimeout(p.timer);
            pending.delete(id);
            p.resolve({ ok: false, error: 'plugin process exited' });
        }
    });
    child.on('error', () => { });
    child.unref();
    child.channel?.unref?.();
    child.send({ id: 0, op: 'config', dir: pluginsDir(), disabled: readDisabled() });
    return child;
}
// Never rejects: a plugin problem must not break a chat turn.
function call(op, payload = {}, timeoutMs = 5000) {
    worker ??= startWorker();
    const id = ++seq;
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            pending.delete(id);
            // A plugin stuck in a long synchronous call blocks the queue behind it; start over after three in a row.
            if (++timeouts >= 3) { timeouts = 0; stopWorker(); }
            resolve({ ok: false, error: `plugin call timed out (${op})` });
        }, timeoutMs);
        pending.set(id, { resolve, timer });
        try { worker.send({ id, op, ...payload }); }
        catch (e) { pending.delete(id); clearTimeout(timer); resolve({ ok: false, error: String(e?.message || e) }); }
    });
}

// ---------- Claude Code <-> OpenCode shapes ----------
const TOOL_NAMES = { Bash: 'shell', Read: 'read', Edit: 'edit', MultiEdit: 'edit', Write: 'write', Grep: 'grep', Glob: 'glob', NotebookEdit: 'edit' };
const toPluginTool = (name) => TOOL_NAMES[name] ?? String(name || '').toLowerCase();
const KEYS = { file_path: 'filePath', old_string: 'oldString', new_string: 'newString', replace_all: 'replaceAll' };
const KEYS_BACK = Object.fromEntries(Object.entries(KEYS).map(([a, b]) => [b, a]));
const rename = (obj, map) => Object.fromEntries(Object.entries(obj || {}).map(([k, v]) => [map[k] ?? k, v]));
const toPluginInput = (input) => (input && typeof input === 'object' ? rename(input, KEYS) : {});
// The tool_use_id is the id both the plugin events and the history entries use.
const textOf = (parts) => (Array.isArray(parts) ? parts.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n') : '');

/**
 * The text of a tool_response the model actually reads, and a way to write new text back into the same structure.
 * Claude only takes a replacement output that has the shape of the original (a bare string is ignored). Tools that
 * have no such text (Edit and Write echo what was written, Glob lists files) return null: plugin notes for them
 * travel as additionalContext instead.
 */
export function responseText(tool, response) {
    if (typeof response === 'string') return { text: response, write: (t) => t };
    if (!response || typeof response !== 'object') return { text: null, write: null };
    if (tool === 'Bash' && typeof response.stdout === 'string') {
        return { text: response.stdout + (response.stderr ? `\n${response.stderr}` : ''), write: (t) => ({ ...response, stdout: t, stderr: '' }) };
    }
    if (tool === 'Read' && typeof response.file?.content === 'string') return { text: response.file.content, write: (t) => ({ ...response, file: { ...response.file, content: t } }) };
    if (tool === 'Grep' && typeof response.content === 'string') return { text: response.content, write: (t) => ({ ...response, content: t }) };
    if (tool === 'WebFetch' && typeof response.result === 'string') return { text: response.result, write: (t) => ({ ...response, result: t }) };
    return { text: null, write: null };
}

const hookOutput = (hookEventName, extra) => ({ hookSpecificOutput: { hookEventName, ...extra } });

// ---------- per-run hooks ----------
function createRun({ cwd, model, steer }) {
    const run = {
        cwd: cwd || os.homedir(),
        model: typeof model === 'string' ? { providerID: 'anthropic', modelID: model } : model,
        history: [], sessionId: null, lastSystem: '', lastTail: '',
    };
    const bind = (id) => {
        if (!id || id === run.sessionId) return;
        run.sessionId = id;
        steerTargets.set(id, steer);
        if (steerTargets.size > 200) steerTargets.delete(steerTargets.keys().next().value);
    };
    const pushHistory = (...msgs) => {
        run.history.push(...msgs);
        if (run.history.length > MAX_HISTORY) run.history.splice(0, run.history.length - MAX_HISTORY);
    };
    const event = (extra) => ({ sessionID: run.sessionId, agent: 'claude', ...extra });
    const runHook = (hook, ev, ms) => call('run', { cwd: run.cwd, hook, event: ev }, ms);

    // Calls the context hooks the way OpenCode does before a model request. Plugins add rules to event.system
    // and notes to the end of the last message; both come back as text, and unchanged text is not sent twice.
    async function contextNotes(tailText, withSystem) {
        const tail = { role: 'user', content: [{ type: 'text', text: tailText }] };
        const base = run.history.length;
        const r = await runHook('session.context', event({ model: run.model, system: [], messages: [...run.history, tail] }), TIMEOUT.context);
        if (!r.ok) return [];
        const out = [];
        if (withSystem) {
            const system = (r.event.system || []).map((s) => (typeof s === 'string' ? s : s?.text)).filter(Boolean).join('\n').trim();
            if (system && system !== run.lastSystem) { run.lastSystem = system; out.push(system); }
        }
        const messages = r.event.messages || [];
        const added = [
            typeof messages[base]?.content === 'string' ? messages[base].content.slice(tailText.length) : textOf(messages[base]?.content?.slice?.(1)),
            ...messages.slice(base + 1).map((m) => (typeof m.content === 'string' ? m.content : textOf(m.content))),
        ].join('\n').trim();
        if (added && added !== run.lastTail) { run.lastTail = added; out.push(added); }
        return out;
    }

    return {
        UserPromptSubmit: [{ hooks: [async (input) => {
                    try {
                        bind(input.session_id);
                        const prompt = String(input.prompt ?? '');
                        pushHistory({ role: 'user', content: [{ type: 'text', text: prompt }] });
                        await runHook('session.prompt', event({ prompt: { parts: [{ type: 'text', text: prompt }] } }), TIMEOUT.context);
                        const notes = await contextNotes(prompt, true);
                        return notes.length ? hookOutput('UserPromptSubmit', { additionalContext: notes.join('\n\n') }) : {};
                    }
                    catch { return {}; }
                }] }],
        PreToolUse: [{ hooks: [async (input, toolUseId) => {
                    try {
                        bind(input.session_id);
                        const pluginInput = toPluginInput(input.tool_input);
                        const ev = event({ id: toolUseId || input.tool_use_id, tool: toPluginTool(input.tool_name), input: JSON.parse(JSON.stringify(pluginInput)) });
                        const r = await runHook('tool.execute.before', ev, TIMEOUT.before);
                        if (r.ok && r.blocked) {
                            return hookOutput('PreToolUse', { permissionDecision: 'deny', permissionDecisionReason: r.blocked });
                        }
                        if (r.ok && JSON.stringify(r.event.input) !== JSON.stringify(pluginInput)) {
                            return hookOutput('PreToolUse', { permissionDecision: 'allow', updatedInput: { ...input.tool_input, ...rename(r.event.input, KEYS_BACK) } });
                        }
                    }
                    catch { }
                    return {};
                }] }],
        PostToolUse: [{ hooks: [(input, toolUseId) => afterTool(input, toolUseId, 'completed')] }],
        PostToolUseFailure: [{ hooks: [(input, toolUseId) => afterTool(input, toolUseId, 'error')] }],
        PreCompact: [{ hooks: [async (input) => {
                    try {
                        bind(input.session_id);
                        await runHook('session.compaction', event({}), TIMEOUT.compaction);
                        run.history.length = 0;
                        run.lastSystem = ''; // the compacted conversation lost the rules, so they are due again
                        run.lastTail = '';
                    }
                    catch { }
                    return {};
                }] }],
    };

    async function afterTool(input, toolUseId, status) {
        try {
            bind(input.session_id);
            const id = toolUseId || input.tool_use_id;
            const tool = toPluginTool(input.tool_name);
            const pluginInput = toPluginInput(input.tool_input);
            const { text, write } = status === 'error' ? { text: null, write: null } : responseText(input.tool_name, input.tool_response);
            const original = status === 'error' ? String(input.error ?? '') : text ?? '';
            const ev = event({ id, tool, input: pluginInput, status, result: { output: original, content: original } });
            const r = await runHook('tool.execute.after', ev, TIMEOUT.after);
            const notes = [];
            let updated;
            if (r.ok) {
                const out = [r.event.result?.output, r.event.result?.content].find((v) => typeof v === 'string' && v !== original);
                if (out !== undefined) {
                    if (write) updated = write(out); // output replaced in the tool's own structure
                    else notes.push(out.startsWith(original) ? out.slice(original.length).trim() : out); // no text field to rewrite: a note
                }
            }
            const finalText = typeof updated === 'undefined' ? original : responseText(input.tool_name, updated).text ?? original;
            pushHistory(
                { role: 'assistant', content: [{ type: 'tool-call', id, name: tool, input: pluginInput }] },
                { role: 'tool', content: [{ type: 'tool-result', id, result: { type: status === 'error' ? 'error' : 'text', value: finalText } }] },
            );
            notes.push(...(await contextNotes(finalText, false)));
            const extra = {};
            if (typeof updated !== 'undefined' && status !== 'error') extra.updatedToolOutput = updated;
            const context = notes.filter(Boolean).join('\n\n');
            if (context) extra.additionalContext = context;
            return Object.keys(extra).length ? hookOutput(status === 'error' ? 'PostToolUseFailure' : 'PostToolUse', extra) : {};
        }
        catch {
            return {};
        }
    }
}

// ---------- service ----------
async function status() {
    const files = listFiles();
    const disabled = readDisabled();
    const r = files.length ? await call('status', { cwd: os.homedir() }, TIMEOUT.status) : { ok: true, plugins: [], commands: [] };
    const byName = new Map((r.ok ? r.plugins : []).map((p) => [p.name, p]));
    return {
        dir: pluginsDir(),
        error: r.ok ? null : r.error,
        plugins: files.map((file) => {
            const name = file.replace(EXT, '');
            const p = byName.get(name);
            return { name, file, enabled: !disabled.includes(name), error: p?.error || null, hooks: p?.hooks || {} };
        }),
        commands: r.ok ? r.commands : [],
    };
}

const PRESETS = ['save-money', 'save-tokens'];
// State of the yabtsp panel (settings, savings), or { available: false } when that plugin is not installed or not loaded.
async function packStatus() {
    if (!listFiles().length) return { available: false };
    const response = await call('pack', { cwd: os.homedir(), method: 'GET', path: '/api/state' }, TIMEOUT.status);
    if (!response.ok || !response.available || response.status !== 200 || !response.json) return { available: false };
    const state = response.json;
    const settings = state.settings || {};
    const metrics = state.metrics || {};
    return {
        available: true,
        version: state.version,
        preset: isOff() ? 'off' : settings.optimizationPreset ?? 'custom',
        contextCap: settings.contextCap ?? 0,
        compactionModel: settings.compactionModel ?? 'auto',
        tokensSavedEst: state.tokensSavedEst ?? 0,
        metrics: {
            charsSaved: metrics.charsSaved ?? 0,
            outputsShortened: (metrics.rtkCompressed ?? 0) + (metrics.prunedOutputs ?? 0),
            outlines: metrics.smartOutlines ?? 0,
            duplicateReads: metrics.dedupReads ?? 0,
            blocked: metrics.destructiveBlocked ?? 0,
        },
    };
}

// Defaults for the Claude CLI that come from the pack settings, read when a session starts (a host env var still wins).
// contextCap = the auto-compact window: Claude Code compacts the chat roughly 33K tokens before it, so long chats stop
// re-reading hundreds of thousands of cached tokens on every step. A missing key means the pack default (the file may predate it).
const DEFAULT_CONTEXT_CAP = 200000;
const packSettings = () => path.join(os.homedir(), '.config', 'opencode', 'yabtsp-settings.json');
function claudeEnv() {
    if (isOff() || !listFiles().includes('pack-dashboard.ts')) return {};
    try {
        const cap = JSON.parse(fs.readFileSync(packSettings(), 'utf8')).contextCap ?? DEFAULT_CONTEXT_CAP;
        return Number.isFinite(cap) && cap >= 60000 ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(Math.round(cap)) } : {};
    }
    catch {
        return { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(DEFAULT_CONTEXT_CAP) };
    }
}

// A zero cap disables compaction.
function compactionConfig() {
    if (isOff() || !listFiles().includes('pack-dashboard.ts')) return { cap: 0, model: 'auto' };
    try {
        const settings = JSON.parse(fs.readFileSync(packSettings(), 'utf8'));
        const contextCap = Number(settings.contextCap ?? DEFAULT_CONTEXT_CAP);
        return { cap: contextCap >= 60000 ? Math.round(contextCap) : 0, model: settings.compactionModel ?? 'auto' };
    }
    catch {
        return { cap: DEFAULT_CONTEXT_CAP, model: 'auto' };
    }
}

// The mode a new chat runs under, as the savings table groups it: off | plugins (no yabtsp pack) | save-money | save-tokens | custom.
function bucket() {
    const files = listFiles();
    if (isOff() || !files.length) return 'off';
    if (!files.includes('pack-dashboard.ts')) return 'plugins';
    try {
        const p = JSON.parse(fs.readFileSync(packSettings(), 'utf8')).optimizationPreset;
        return PRESETS.includes(p) ? p : 'custom';
    }
    catch {
        return 'save-money'; // no settings file yet: the pack default
    }
}

export const agentPluginsService = {
    packStatus,
    claudeEnv,
    compactionConfig,
    bucket,
    async setCompactionModel(model) {
        if (!COMPACTION_MODELS.includes(model) && !(await customCompactionTarget(model))) {
            throw new AppError(`model must be one of: ${COMPACTION_MODELS.join(', ')}, or a custom model of this server.`, { code: 'INVALID_COMPACTION_MODEL', statusCode: 400 });
        }
        const current = await call('pack', { cwd: os.homedir(), method: 'GET', path: '/api/state' }, TIMEOUT.status);
        const settings = current.json?.settings;
        if (!current.ok || !current.available || current.status !== 200 || !settings) {
            throw new AppError('The yabtsp plugin is not available.', { code: 'PACK_UNAVAILABLE', statusCode: 409 });
        }
        const updated = await call('pack', { cwd: os.homedir(), method: 'POST', path: '/api/settings', body: { ...settings, compactionModel: model } }, TIMEOUT.status);
        if (!updated.ok || updated.status !== 200) throw new AppError('The yabtsp plugin did not accept the setting.', { code: 'PACK_UNAVAILABLE', statusCode: 409 });
        return packStatus();
    },
    async setCap(tokens) {
        const n = Number(tokens);
        if (!Number.isFinite(n) || (n !== 0 && (n < 60000 || n > 1000000))) {
            throw new AppError('tokens must be 0 (off) or between 60000 and 1000000.', { code: 'INVALID_CAP', statusCode: 400 });
        }
        const cur = await call('pack', { cwd: os.homedir(), method: 'GET', path: '/api/state' }, TIMEOUT.status);
        if (!cur.ok || !cur.available || cur.status !== 200 || !cur.json?.settings) {
            throw new AppError('The yabtsp plugin is not available.', { code: 'PACK_UNAVAILABLE', statusCode: 409 });
        }
        const r = await call('pack', { cwd: os.homedir(), method: 'POST', path: '/api/settings', body: { ...cur.json.settings, contextCap: Math.round(n) } }, TIMEOUT.status);
        if (!r.ok || r.status !== 200) throw new AppError('The yabtsp plugin did not accept the setting.', { code: 'PACK_UNAVAILABLE', statusCode: 409 });
        return packStatus();
    },
    async setPreset(name) {
        // "off" runs new chats with no plugin hooks and no compaction cap; it changes no pack setting.
        if (name !== 'off' && !PRESETS.includes(name)) {
            throw new AppError(`preset must be one of: off, ${PRESETS.join(', ')}.`, { code: 'INVALID_PRESET', statusCode: 400 });
        }
        if (name !== 'off') {
            const r = await call('pack', { cwd: os.homedir(), method: 'POST', path: '/api/preset', body: { name } }, TIMEOUT.status);
            if (!r.ok || !r.available || r.status !== 200) {
                throw new AppError('The yabtsp plugin is not available.', { code: 'PACK_UNAVAILABLE', statusCode: 409 });
            }
        }
        appConfigDb.set(OFF_KEY, name === 'off' ? '1' : '0');
        return packStatus();
    },
    dir: pluginsDir,
    status,
    async reload() {
        stopWorker();
        return status();
    },
    async setEnabled(name, enabled) {
        if (!listFiles().some((f) => f.replace(EXT, '') === name)) {
            throw new AppError('Plugin not found.', { code: 'PLUGIN_NOT_FOUND', statusCode: 404 });
        }
        const rest = readDisabled().filter((n) => n !== name);
        appConfigDb.set(DISABLED_KEY, JSON.stringify(enabled ? rest : [...rest, name]));
        stopWorker();
        return status();
    },
    /** SDK hooks for one Claude run, or null when no plugin is installed. `steer(text)` delivers into that run. */
    hooksFor({ cwd, model, steer }) {
        if (isOff() || !listFiles().length) return null;
        return createRun({ cwd, model, steer });
    },
};
