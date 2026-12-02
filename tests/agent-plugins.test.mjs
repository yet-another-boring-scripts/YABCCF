// Agent plugin host: wiring into the Claude runtime and the HTTP routes, without a model.
//   node --test tests/agent-plugins.test.mjs            (CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> if not the global install)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
const providers = `${APP}/dist-server/server/modules/providers`;
const pluginsDir = await mkdtemp(path.join(os.tmpdir(), 'agent-plugins-'));
process.env.CLOUDCLI_AGENT_PLUGINS_DIR = pluginsDir; // read on every call, so each test can fill or empty it
// Own database and usage ledger, so the tests never touch the live app's settings.
process.env.DATABASE_PATH = path.join(pluginsDir, '..', `agent-plugins-${process.pid}.db`);
process.env.YABTSP_USAGE_FILE = path.join(os.tmpdir(), `yabtsp-usage-${process.pid}.json`);

const { queryClaudeSDK, buildClaudeSdkEnv } = await import(`${providers}/list/claude/claude-runtime.provider.js`);
const { ClaudeSessionsProvider } = await import(`${providers}/list/claude/claude-sessions.provider.js`);
const { CLAUDE_PREDEFINED_MODELS } = await import(`${providers}/list/claude/claude-models.provider.js`);
const { agentPluginsService, responseText } = await import(`${providers}/services/agent-plugins.service.js`);
const usage = await import(`${providers}/services/yabtsp-usage.service.js`);

const FIXTURE = `export default { async setup(ctx) {
  await ctx.session.hook('context', (e) => { e.system.push({ type: 'text', text: 'RULE-ONE' }) })
  await ctx.tool.hook('execute.before', (e) => { if (/FORBIDDEN/.test(e.input.command || '')) throw new Error('guard says no') })
  await ctx.tool.hook('execute.after', async (e) => {
    if (e.tool === 'shell') e.result.output = e.result.output.replace('AAA', 'BBB')
    if (e.tool === 'shell' && e.result.output.includes('STEER_ME')) await ctx.session.steer(e.sessionID, 'extra instruction')
    if (e.tool === 'write') e.result.output = 'write note'
  })
} }
`;
const waitFor = async (check, ms = 5000) => { const t = Date.now(); while (!check()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); } };

function scriptedQuery() {
  const queue = []; let wake = null; let options = null; const stdin = [];
  const createQuery = ({ prompt, options: o }) => {
    options = o;
    void (async () => { for await (const m of prompt) stdin.push(m); })();
    const it = (async function* () { for (;;) { if (!queue.length) { await new Promise((r) => { wake = r; }); wake = null; continue; } const n = queue.shift(); if (n == null) return; yield n; } })();
    return Object.assign(it, { interrupt: async () => {}, stopTask: async () => {} });
  };
  return { createQuery, stdin, push: (m) => { queue.push(m); wake?.(); }, end: () => { queue.push(null); wake?.(); }, options: () => options };
}
async function withRun(fn) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'agent-plugins-cwd-'));
  const s = scriptedQuery();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context = { resolveProviderSessionId: () => null, resolveResumeModel: async () => undefined, getProviderModels: async () => CLAUDE_PREDEFINED_MODELS, normalizeMessage: (raw, id) => sessions.normalizeMessage(raw, id), isProviderInstalled: async () => true, createQuery: s.createQuery };
  const done = queryClaudeSDK('hello', { sessionId: 'app-plugin-test', cwd }, { send() {}, userId: null }, context);
  try { await waitFor(() => s.options()); await fn(s, s.options().hooks); } finally { s.end(); await done.catch(() => {}); await rm(cwd, { recursive: true, force: true }); }
}
const post = (h, tool_name, tool_response, extra = {}) => h.PostToolUse[0].hooks[0]({ session_id: 'sess-1', tool_name, tool_input: {}, tool_response, ...extra }, 'tu-1', {});

test('no plugins installed: the run gets only its own hooks', async () => {
  await rm(pluginsDir, { recursive: true, force: true }); await mkdtemp(pluginsDir + '-unused').catch(() => {});
  await withRun(async (_s, hooks) => { assert.deepEqual(Object.keys(hooks), ['Notification']); });
});

test('with a plugin installed the run also gets the tool, prompt and compaction hooks', async () => {
  await rm(pluginsDir, { recursive: true, force: true }); const { mkdir } = await import('node:fs/promises'); await mkdir(pluginsDir, { recursive: true });
  await writeFile(path.join(pluginsDir, 'fixture.mjs'), FIXTURE); await agentPluginsService.reload();
  await withRun(async (_s, hooks) => {
    for (const k of ['Notification', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PreCompact']) assert.ok(hooks[k], k);
  });
});

test('rules go out once, and a new prompt with the same rules sends nothing again', async () => {
  await withRun(async (_s, hooks) => {
    const run = (prompt) => hooks.UserPromptSubmit[0].hooks[0]({ session_id: 'sess-1', prompt }, undefined, {});
    const first = await run('do the thing');
    assert.match(first.hookSpecificOutput.additionalContext, /RULE-ONE/);
    assert.deepEqual(await run('and more'), {});
  });
});

test('PreToolUse denies when a plugin throws and passes everything else', async () => {
  await withRun(async (_s, hooks) => {
    const pre = (command) => hooks.PreToolUse[0].hooks[0]({ session_id: 'sess-1', tool_name: 'Bash', tool_input: { command } }, 'tu-2', {});
    const denied = await pre('echo FORBIDDEN');
    assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /guard says no/);
    assert.deepEqual(await pre('echo fine'), {});
  });
});

test('PostToolUse replaces Bash output in the original structure and keeps its other fields', async () => {
  await withRun(async (_s, hooks) => {
    const out = await post(hooks, 'Bash', { stdout: 'AAA', stderr: '', interrupted: false, isImage: false });
    assert.deepEqual(out.hookSpecificOutput.updatedToolOutput, { stdout: 'BBB', stderr: '', interrupted: false, isImage: false });
  });
});

test('a note for a tool with no output text (Write) travels as additionalContext', async () => {
  await withRun(async (_s, hooks) => {
    const out = await post(hooks, 'Write', { type: 'create', filePath: '/x', content: 'hi' });
    assert.equal(out.hookSpecificOutput.updatedToolOutput, undefined);
    assert.match(out.hookSpecificOutput.additionalContext, /write note/);
  });
});

test('ctx.session.steer from a plugin reaches the running turn as a priority "next" message', async () => {
  await withRun(async (s, hooks) => {
    await post(hooks, 'Bash', { stdout: 'STEER_ME', stderr: '' });
    await waitFor(() => s.stdin.length >= 2);
    const steered = s.stdin.at(-1);
    assert.equal(steered.priority, 'next');
    assert.equal(steered.message.content, 'extra instruction');
  });
});

test('responseText only exposes text the model reads', () => {
  assert.equal(responseText('Bash', { stdout: 'a', stderr: 'b' }).text, 'a\nb');
  assert.equal(responseText('Read', { type: 'text', file: { content: 'x' } }).text, 'x');
  assert.equal(responseText('Write', { type: 'create', content: 'file body' }).text, null);
  assert.equal(responseText('Edit', { filePath: '/x', oldString: 'a' }).text, null);
  assert.equal(responseText('Bash', { stdout: 'a', stderr: 'b' }).write('z').stdout, 'z');
  assert.equal(responseText('Bash', { stdout: 'a', stderr: 'b' }).write('z').stderr, '');
});

test('status lists plugins with their hooks; disabling one removes it from the next run', async () => {
  let st = await agentPluginsService.status();
  const fx = st.plugins.find((p) => p.name === 'fixture');
  assert.ok(fx.enabled && !fx.error);
  assert.deepEqual(Object.keys(fx.hooks).sort(), ['session.context', 'tool.execute.after', 'tool.execute.before']);
  st = await agentPluginsService.setEnabled('fixture', false);
  assert.equal(st.plugins.find((p) => p.name === 'fixture').enabled, false);
  await withRun(async (_s, hooks) => {
    assert.deepEqual(await hooks.PreToolUse[0].hooks[0]({ session_id: 's', tool_name: 'Bash', tool_input: { command: 'echo FORBIDDEN' } }, 't', {}), {});
  });
  await agentPluginsService.setEnabled('fixture', true);
  await assert.rejects(() => agentPluginsService.setEnabled('../nope', true), /not found/i);
});

test('a plugin that fails to load is reported, not fatal', async () => {
  await writeFile(path.join(pluginsDir, 'broken.mjs'), 'export default 42'); await agentPluginsService.reload();
  const st = await agentPluginsService.status();
  assert.match(st.plugins.find((p) => p.name === 'broken').error, /default export/);
  assert.ok(st.plugins.find((p) => p.name === 'fixture').hooks['tool.execute.before']);
});

const PACK_FIXTURE = `export default { async setup() {
  let preset = 'save-money'
  globalThis.__OPENCODE_PACK_HANDLER__ = (req, res) => {
    const reply = (status, body) => { res.writeHead(status); res.end(JSON.stringify(body)) }
    if (req.url === '/api/state') return reply(200, { version: '9.9.9', tokensSavedEst: 1234, settings: { optimizationPreset: preset }, metrics: { charsSaved: 4936, rtkCompressed: 3, prunedOutputs: 2, smartOutlines: 1, dedupReads: 4, destructiveBlocked: 1 } })
    if (req.url === '/api/preset' && req.method === 'POST') {
      let body = ''; req.on('data', (c) => { body += c }); req.on('end', () => { preset = JSON.parse(body).name; reply(200, { ok: true }) }); return
    }
    reply(404, {})
  }
} }\n`;

test('the yabtsp panel state and preset are reachable through the host', async () => {
  const none = await agentPluginsService.packStatus();
  assert.equal(none.available, false, 'no panel registered yet');
  await writeFile(path.join(pluginsDir, 'zz-pack.mjs'), PACK_FIXTURE); await agentPluginsService.reload();
  const st = await agentPluginsService.packStatus();
  assert.deepEqual(st, { available: true, version: '9.9.9', preset: 'save-money', contextCap: 0, compactionModel: 'auto', tokensSavedEst: 1234, metrics: { charsSaved: 4936, outputsShortened: 5, outlines: 1, duplicateReads: 4, blocked: 1 } });
  assert.equal((await agentPluginsService.setPreset('save-tokens')).preset, 'save-tokens');
  await assert.rejects(() => agentPluginsService.setPreset('free-lunch'), /preset must be one of/);
  await rm(path.join(pluginsDir, 'zz-pack.mjs')); await agentPluginsService.reload();
});

test('the pack context cap becomes the Claude auto-compact window; a host value wins', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agent-plugins-home-'));
  const prevHome = process.env.HOME; process.env.HOME = home; // os.homedir() follows it, so the real settings stay untouched
  const settings = path.join(home, '.config', 'opencode', 'yabtsp-settings.json');
  const window = () => agentPluginsService.claudeEnv().CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  try {
    assert.equal(window(), undefined, 'no pack installed: nothing to set');
    await writeFile(path.join(pluginsDir, 'pack-dashboard.ts'), 'export default {}');
    assert.equal(window(), '200000', 'pack installed, no settings file yet: the pack default');
    await mkdir(path.dirname(settings), { recursive: true });
    for (const [content, want] of [['{"contextCap":300000}', '300000'], ['{"contextCap":0}', undefined], ['{"contextCap":1000}', undefined], ['{"ponytailLevel":"full"}', '200000'], ['not json', '200000']]) {
      await writeFile(settings, content);
      assert.equal(window(), want, content);
    }
    await writeFile(settings, '{"contextCap":250000}');
    assert.equal(buildClaudeSdkEnv({}).CLAUDE_CODE_AUTO_COMPACT_WINDOW, '250000');
    assert.equal(buildClaudeSdkEnv({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '123456' }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, '123456');
    await assert.rejects(() => agentPluginsService.setCap(5000), /tokens must be 0/);
  } finally {
    process.env.HOME = prevHome;
    await rm(path.join(pluginsDir, 'pack-dashboard.ts'), { force: true });
    await rm(home, { recursive: true, force: true });
  }
});

const result = (extra) => ({ type: 'result', subtype: 'success', session_id: 'sess-1', is_error: false, result: 'done', num_turns: 3, duration_ms: 2000, usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, ...extra });
const ledger = () => usage.summary().rows.find((r) => r.name === 'save-money');

test('usage: price per model, cache write 1.25x, unknown models priced as Sonnet', () => {
  const u = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheCreationInputTokens: 1_000_000, cacheReadInputTokens: 1_000_000 };
  const c = usage.costOf('claude-opus-5-5', u);
  assert.equal(c.input, 3_000_000);
  assert.equal(c.inputUsd, 4 + 5 + 0.2);
  assert.equal(c.outputUsd, 20);
  assert.equal(usage.costOf('gemini-4-hydrogen', u).outputUsd, 10, 'unknown model: Sonnet 5.5 price');
});

test('usage: replies are grouped by mode and "saved" needs enough replies on both sides', async () => {
  await rm(process.env.YABTSP_USAGE_FILE, { force: true });
  const rec = (bucket, out) => usage.record({ bucket, model: 'claude-sonnet-5-5', result: result({ usage: { input_tokens: 1000, output_tokens: out } }) });
  for (let i = 0; i < 4; i++) { rec('off', 1000); rec('save-money', 500); }
  assert.equal(usage.summary().rows.find((r) => r.name === 'save-money').saved, null, 'four replies are not enough');
  rec('off', 1000); rec('save-money', 500);
  const sm = usage.summary().rows.find((r) => r.name === 'save-money');
  assert.equal(sm.replies, 5);
  assert.equal(sm.turns, 15);
  assert.equal(sm.avgMs, 2000);
  assert.ok(Math.abs(sm.saved - (1 - (1000 * 2 + 500 * 10) / (1000 * 2 + 1000 * 10))) < 1e-9, 'per-reply money against "off"');
  assert.ok(Math.abs(sm.savedTokens - (1 - 1500 / 2000)) < 1e-9, 'per-reply tokens against "off"');
  usage.record({ bucket: 'off', model: 'x', result: { usage: {} } });
  assert.equal(usage.summary().rows.find((r) => r.name === 'off').replies, 5, 'a reply with no tokens is not counted');
  usage.record({ bucket: 'save-money', model: 'x', result: result({ modelUsage: { 'claude-opus-5-5': { inputTokens: 10, outputTokens: 10 }, 'claude-haiku-5-5': { inputTokens: 10, outputTokens: 10 } } }) });
  assert.equal(ledger().input, sm.input + 20, 'modelUsage wins over usage and adds every model');
});

test('off mode: no hooks, no compaction cap, bucket "off"; a preset turns it back on', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agent-plugins-home-'));
  const prevHome = process.env.HOME; process.env.HOME = home;
  try {
    await writeFile(path.join(pluginsDir, 'zz-pack.mjs'), PACK_FIXTURE);
    await writeFile(path.join(pluginsDir, 'pack-dashboard.ts'), 'export default {}');
    await agentPluginsService.reload();
    await mkdir(path.join(home, '.config', 'opencode'), { recursive: true });
    const settings = path.join(home, '.config', 'opencode', 'yabtsp-settings.json');
    for (const [preset, want] of [['save-tokens', 'save-tokens'], ['save-money', 'save-money'], ['custom', 'custom'], ['nonsense', 'custom']]) {
      await writeFile(settings, JSON.stringify({ optimizationPreset: preset }));
      assert.equal(agentPluginsService.bucket(), want, preset);
    }
    assert.equal((await agentPluginsService.setPreset('off')).preset, 'off');
    assert.equal(agentPluginsService.bucket(), 'off');
    assert.equal(agentPluginsService.hooksFor({ cwd: home, model: 'm', steer() {} }), null);
    assert.deepEqual(agentPluginsService.claudeEnv(), {});
    assert.equal((await agentPluginsService.setPreset('save-money')).preset, 'save-money');
    assert.ok(agentPluginsService.hooksFor({ cwd: home, model: 'm', steer() {} }));
    assert.equal(agentPluginsService.claudeEnv().CLAUDE_CODE_AUTO_COMPACT_WINDOW, '200000');
  } finally {
    process.env.HOME = prevHome;
    await agentPluginsService.setPreset('save-money').catch(() => {});
    await rm(path.join(pluginsDir, 'zz-pack.mjs'), { force: true });
    await rm(path.join(pluginsDir, 'pack-dashboard.ts'), { force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test('a finished reply is recorded under the mode the run started in', async () => {
  await rm(process.env.YABTSP_USAGE_FILE, { force: true });
  await rm(pluginsDir, { recursive: true, force: true }); await agentPluginsService.reload();
  await withRun(async (s) => {
    s.push(result({ modelUsage: { 'claude-sonnet-5-5': { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 900, cacheCreationInputTokens: 0 } } }));
    await waitFor(() => usage.summary().rows.length);
  });
  const row = usage.summary().rows[0];
  assert.equal(row.name, 'off', 'no plugin installed: the no-plugin bucket');
  assert.deepEqual([row.replies, row.turns, row.input, row.output, row.ms], [1, 3, 1000, 50, 2000]);
});

test.after(async () => {
  await agentPluginsService.reload();
  await rm(pluginsDir, { recursive: true, force: true });
  await rm(process.env.YABTSP_USAGE_FILE, { force: true });
  await rm(process.env.DATABASE_PATH, { force: true });
});
