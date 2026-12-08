// Measures what the yabtsp pack really saves in a Claude Code session, with a REAL model, and whether answers stay right.
// Each task runs three ways, rotating the order, N times: A = no plugin, M = yabtsp "Save Money", T = yabtsp "Save Tokens"
// (the pack goes through the CloudCLI host, with the compaction cap of that preset). It ends with a markdown table:
// turns, input and output in tokens and in $ (list price of the model, see yabtsp-usage.service.js), reply time, % saved against A.
//   BENCH_API_KEY=... BENCH_BASE_URL=https://host BENCH_MODEL=name [BENCH_N=3] [BENCH_TASKS=a,b] [BENCH_ARMS=A,M,T]
//   CLOUDCLI_APP=<@cloudcli-ai/cloudcli dir with the CloudCLI overlay> YABTSP_DIR=<yabtsp/plugins> node tools/savings-bench.mjs
// The key goes only to the child process environment; the CLI gets a throwaway config dir and HOME, so neither your Claude login
// nor the real plugin settings/stats are touched.
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const need = (k) => process.env[k] || (console.error(`${k} is required`), process.exit(2));
const KEY = need('BENCH_API_KEY'), BASE = need('BENCH_BASE_URL'), MODEL = need('BENCH_MODEL'), PLUGINS = need('YABTSP_DIR');
const N = Number(process.env.BENCH_N || 3);
const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
const only = process.env.BENCH_TASKS?.split(',');
const OUT = process.env.BENCH_OUT || path.join(os.tmpdir(), 'savings-bench.jsonl');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'savings-bench-'));
const HOME = path.join(root, 'home');
fs.mkdirSync(path.join(HOME, '.config', 'opencode'), { recursive: true });
// The worker is forked from this process, so it sees this HOME: pack settings, stats and raw-output files stay in the sandbox.
process.env.HOME = HOME;
process.env.CLOUDCLI_AGENT_PLUGINS_DIR = PLUGINS;
process.env.YABTSP_RAW_DIR = path.join(root, 'raw');
process.env.DATABASE_PATH = path.join(root, 'bench.db'); // the host service reads app settings; keep the real database out of it

const { query } = await import(createRequire(APP + '/package.json').resolve('@anthropic-ai/claude-agent-sdk'));
const { agentPluginsService } = await import(`${APP}/dist-server/server/modules/providers/services/agent-plugins.service.js`);
const { costOf } = await import(`${APP}/dist-server/server/modules/providers/services/yabtsp-usage.service.js`);
const PRESET = { M: 'save-money', T: 'save-tokens' };

// ---- fixture: one repo per run, deterministic ----
function sh(cwd, cmd) { return execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } }).toString(); }
const AUTHORS = ['Mira Ostrov', 'Dev Patel', 'Lena Fischer', 'Tomas Rey'];
function fixture(dir) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true }); fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true }); fs.mkdirSync(path.join(dir, 'assets', 'img'), { recursive: true });
  sh(dir, 'git init -q && git config commit.gpgsign false');
  let mira = [];
  for (let i = 1; i <= 70; i++) {
    const a = AUTHORS[i % 4];
    fs.appendFileSync(path.join(dir, 'src', `mod${i % 9}.js`), `export const v${i} = ${i}; // change ${i}\n`);
    sh(dir, `git add -A && git -c user.name="${a}" -c user.email=x@example.com commit -q -m "Change ${i}: adjust module ${i % 9} (${a.split(' ')[0]})"`);
    if (a === 'Mira Ostrov') mira.push(`Change ${i}: adjust module ${i % 9} (Mira)`);
  }
  // 120 passing tests (+2 failing in the "fail" variant), a noisy build, a big asset folder
  for (let f = 0; f < 12; f++) {
    let t = "import test from 'node:test';\nimport assert from 'node:assert';\n";
    for (let k = 0; k < 10; k++) t += `test('case ${f}-${k} adds numbers', () => { assert.equal(${k} + ${f}, ${k + f}); });\n`;
    if (process.env.__FAIL && f === 3) t += "test('case broken-a rounds', () => { assert.equal(1.5 + 1.5, 4); });\ntest('case broken-b parses', () => { assert.equal(Number('x'), 1); });\n";
    fs.writeFileSync(path.join(dir, 'test', `suite${f}.test.js`), t);
  }
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fx","type":"module","scripts":{"test":"node --test test/"}}\n');
  fs.writeFileSync(path.join(dir, 'scripts', 'build.mjs'), `let slow=['',0];
for (let i = 1; i <= 260; i++) { const ms = 5 + (i * 37) % 90; if (ms > slow[1]) slow = ['module-' + i, ms]; console.log('[build] compiling module-' + i + ' ... ok (' + ms + 'ms)'); if (i % 90 === 0) console.log('[build] warning: module-' + i + ' uses a deprecated API'); }
console.log('[build] done: 260 modules, 2 warnings, slowest ' + slow[0] + ' (' + slow[1] + 'ms)');\n`);
  let png = 0;
  for (let i = 0; i < 240; i++) { const ext = ['png', 'svg', 'txt'][i % 3]; if (ext === 'png') png++; fs.writeFileSync(path.join(dir, 'assets', 'img', `icon-${String(i).padStart(3, '0')}.${ext}`), 'x'); }
  if (process.env.__BIG) { // ~16K tokens per file of incompressible text, to grow the context fast
    fs.mkdirSync(path.join(dir, 'big'));
    for (let f = 0; f < 10; f++) fs.writeFileSync(path.join(dir, 'big', `p${f}.txt`), Array.from({ length: 1000 }, (_, i) => (((f * 1000 + i + 1) * 2654435761) >>> 0).toString(16).padStart(8, '0').repeat(4)).join('\n') + '\n');
  }
  sh(dir, 'git add -A && git -c user.name=x -c user.email=x@example.com commit -q -m "tests, build, assets"');
  return { mira, png };
}
const TASKS = {
  tests: { fail: false, prompt: 'Run `npm test` in this repo with the Bash tool. Then answer with one line: "PASSED=<number of passing tests>".', ok: (r) => /PASSED=\D*120\b/.test(r) },
  testsfail: { fail: true, prompt: 'Run `npm test` in this repo with the Bash tool. Then answer with one line: "FAILED=<names of the failing tests, comma separated>".', ok: (r) => /broken-a/.test(r) && /broken-b/.test(r) },
  git: { prompt: 'Run `git log` in this repo with the Bash tool. Then answer with one line: "COUNT=<number of commits by Mira Ostrov>; NEWEST=<subject of the newest commit by Mira Ostrov>".', ok: (r, fx) => new RegExp(`COUNT\\D*${fx.mira.length}\\b`).test(r) && r.includes(fx.mira.at(-1)) },
  build: { prompt: 'Run `node scripts/build.mjs` with the Bash tool. Then answer with one line: "WARNINGS=<number>; SLOWEST=<module name>".', ok: (r) => /WARNINGS\D*2\b/.test(r) && /SLOWEST\D*module-/.test(r) },
  long: { prompt: 'Using the Bash tool, run these one at a time and in this order: `git log`, `npm test`, `node scripts/build.mjs`, `find assets -type f`, `git log --stat`, `npm test`. Then answer with one line: "DONE".', ok: (r) => /DONE/.test(r) },
  bigread: { big: true, prompt: 'Read the files big/p0.txt, big/p1.txt, ... big/p9.txt with the Read tool, strictly one file per tool call and one call at a time, in order. After the last one answer with one line: "DONE".', ok: (r) => /DONE/.test(r) },
  files: { prompt: 'Run `find assets -type f` with the Bash tool. Then answer with one line: "PNG=<number of .png files>".', ok: (r, fx) => new RegExp(`PNG\\D*${fx.png}\\b`).test(r) },
};

function held(first) {
  const pending = []; let released = false; let wake = null;
  return { push: (m) => { if (released) return false; pending.push(m); wake?.(); return true; }, release: () => { released = true; wake?.(); },
    stream: (async function* () { yield first; for (;;) { while (pending.length && !released) yield pending.shift(); if (released) return; await new Promise((r) => { wake = r; }); wake = null; } })() };
}

// BENCH_REPORT=<jsonl of an earlier run> only prints the table again.
const rows = process.env.BENCH_REPORT ? fs.readFileSync(process.env.BENCH_REPORT, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
async function run(name, arm) {
  const dir = path.join(root, `${name}-${arm}-${Math.random().toString(36).slice(2, 7)}`);
  process.env.__FAIL = TASKS[name].fail ? '1' : ''; process.env.__BIG = TASKS[name].big ? '1' : '';
  const fx = fixture(dir); delete process.env.__FAIL; delete process.env.__BIG;
  const h = held({ type: 'user', message: { role: 'user', content: TASKS[name].prompt }, parent_tool_use_id: null });
  if (PRESET[arm]) await agentPluginsService.setPreset(PRESET[arm]);
  const hooks = PRESET[arm] ? agentPluginsService.hooksFor({ cwd: dir, model: MODEL, steer: async (text) => h.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, priority: 'next' }) }) : undefined;
  const env = { PATH: process.env.PATH, HOME, CLAUDE_CONFIG_DIR: path.join(root, 'claude'), ANTHROPIC_BASE_URL: BASE, ANTHROPIC_API_KEY: KEY,
    ANTHROPIC_MODEL: MODEL, ANTHROPIC_DEFAULT_HAIKU_MODEL: MODEL, ANTHROPIC_DEFAULT_SONNET_MODEL: MODEL, ANTHROPIC_DEFAULT_OPUS_MODEL: MODEL, ANTHROPIC_SMALL_FAST_MODEL: MODEL,
    ...(PRESET[arm] ? agentPluginsService.claudeEnv() : {}), // the preset's compaction cap, as a CloudCLI chat gets it
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ...JSON.parse(process.env.BENCH_ENV || '{}') };
  const ctxs = []; let compactions = 0;
  const turns = new Map(); let reply = '', tools = [], cmds = [], err = null, final = null, apiMs = 0, toolChars = 0, sample = ''; const t0 = Date.now();
  try {
    for await (const m of query({ prompt: h.stream, options: { model: MODEL, cwd: dir, env, permissionMode: 'bypassPermissions', settingSources: [], hooks, maxTurns: 12 } })) {
      if (m.type === 'assistant') {
        turns.set(m.message.id, m.message.usage);
        if (!ctxs.length || ctxs.at(-1).id !== m.message.id) ctxs.push({ id: m.message.id, ctx: (m.message.usage.input_tokens || 0) + (m.message.usage.cache_read_input_tokens || 0) + (m.message.usage.cache_creation_input_tokens || 0) }); // one API call can arrive as several messages with the same id
        for (const c of m.message.content) { if (c.type === 'text') reply = c.text; if (c.type === 'tool_use') { tools.push(c.name); cmds.push(String(c.input?.command ?? c.input?.file_path ?? '').slice(0, 120)); } }
      }
      if (m.type === 'system' && m.subtype === 'compact_boundary') compactions++;
      if (m.type === 'user' && Array.isArray(m.message?.content)) {
        for (const c of m.message.content) if (c.type === 'tool_result') { const t = typeof c.content === 'string' ? c.content : (c.content || []).map((x) => x.text || '').join(''); toolChars += t.length; sample = t; }
      }
      if (m.type === 'result') { final = m.usage; apiMs = m.duration_ms || 0; if (m.is_error) err = String(m.result).slice(0, 200); h.release(); }
    }
  } catch (e) { err = String(e.message || e).slice(0, 200); h.release(); }
  // The result message carries the final totals (per-message usage has only the streaming placeholder for output tokens).
  const u = final || {};
  const input = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), output = u.output_tokens || 0;
  const c = costOf(MODEL, { inputTokens: u.input_tokens, outputTokens: u.output_tokens, cacheCreationInputTokens: u.cache_creation_input_tokens, cacheReadInputTokens: u.cache_read_input_tokens });
  const row = { task: name, arm, turns: turns.size, input, inputUsd: c.inputUsd, output, outputUsd: c.outputUsd, total: input + output, ms: apiMs, correct: !err && TASKS[name].ok(reply, fx), compactions, ctxs: ctxs.map((x) => x.ctx).join('>'), tools: tools.join(','), cmds, toolChars, secs: Math.round((Date.now() - t0) / 1000), err, reply: reply.slice(0, 160) };
  if (process.env.BENCH_SAMPLE) row.sample = sample.slice(0, 600);
  fs.appendFileSync(OUT, JSON.stringify(row) + '\n');
  console.log(JSON.stringify(row));
  rows.push(row);
  fs.rmSync(dir, { recursive: true, force: true });
  return row;
}

for (let i = 0; i < (process.env.BENCH_REPORT ? 0 : N); i++) {
  for (const name of Object.keys(TASKS)) {
    if (only && !only.includes(name)) continue;
    const arms = process.env.BENCH_ARMS ? process.env.BENCH_ARMS.split(',') : ['A', 'M', 'T'];
    for (let k = 0; k < arms.length; k++) await run(name, arms[(i + k) % arms.length]); // rotate the order so drift does not favour one arm
  }
}

// Mean per run for each task and arm; "saved" compares money per run with the no-plugin arm of the same task.
const NAMES = { A: 'no plugin', M: 'Save Money', T: 'Save Tokens' };
const mean = (rs, f) => rs.reduce((a, r) => a + f(r), 0) / (rs.length || 1);
const fmt = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(Math.round(n)));
const pct = (rs, base, f) => `${Math.round((1 - mean(rs, f) / mean(base, f)) * 100)}%`;
const usd = (n) => `$${n.toFixed(4)}`;
const lines = [`| task | mode | runs | turns | input tokens | input $ | output tokens | output $ | reply time | saved tokens | saved $ | correct |`, '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'];
const totals = {};
for (const name of Object.keys(TASKS)) {
  const base = rows.filter((r) => r.task === name && r.arm === 'A');
  for (const arm of ['A', 'M', 'T']) {
    const rs = rows.filter((r) => r.task === name && r.arm === arm);
    if (!rs.length) continue;
    const saved = arm === 'A' || !base.length ? ['', ''] : [pct(rs, base, (r) => r.input + r.output), pct(rs, base, (r) => r.inputUsd + r.outputUsd)];
    lines.push(`| ${name} | ${NAMES[arm]} | ${rs.length} | ${mean(rs, (r) => r.turns).toFixed(1)} | ${fmt(mean(rs, (r) => r.input))} | ${usd(mean(rs, (r) => r.inputUsd))} | ${fmt(mean(rs, (r) => r.output))} | ${usd(mean(rs, (r) => r.outputUsd))} | ${(mean(rs, (r) => r.ms) / 1000).toFixed(1)}s | ${saved[0]} | ${saved[1]} | ${rs.filter((r) => r.correct).length}/${rs.length} |`);
    const t = (totals[arm] ??= { turns: 0, input: 0, inputUsd: 0, output: 0, outputUsd: 0, ms: 0 });
    t.turns += mean(rs, (r) => r.turns); t.input += mean(rs, (r) => r.input); t.inputUsd += mean(rs, (r) => r.inputUsd);
    t.output += mean(rs, (r) => r.output); t.outputUsd += mean(rs, (r) => r.outputUsd); t.ms += mean(rs, (r) => r.ms);
  }
}
for (const arm of ['A', 'M', 'T']) {
  const t = totals[arm]; if (!t) continue;
  const b = totals.A, share = (x, y) => `${Math.round((1 - x / y) * 100)}%`;
  const saved = arm === 'A' || !b ? ['', ''] : [share(t.input + t.output, b.input + b.output), share(t.inputUsd + t.outputUsd, b.inputUsd + b.outputUsd)];
  lines.push(`| **all tasks** | ${NAMES[arm]} | | ${t.turns.toFixed(1)} | ${fmt(t.input)} | ${usd(t.inputUsd)} | ${fmt(t.output)} | ${usd(t.outputUsd)} | ${(t.ms / 1000).toFixed(1)}s | ${saved[0]} | ${saved[1]} | |`);
}
console.log(`\nmodel ${MODEL}, ${N} run(s) per cell, one run of every task per mode\n\n${lines.join('\n')}`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(0);
