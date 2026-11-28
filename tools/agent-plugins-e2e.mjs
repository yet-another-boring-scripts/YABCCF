// End-to-end check of the agent plugin host with a REAL model (a few Haiku calls, uses your Claude quota).
// A fixture plugin goes through the same hooks object the CloudCLI runtime receives.
//   CLOUDCLI_APP=<path to @cloudcli-ai/cloudcli> node tools/agent-plugins-e2e.mjs [context|rewrite|block|note|steer]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const APP = process.env.CLOUDCLI_APP || path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@cloudcli-ai', 'cloudcli');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-plugins-e2e-'));
process.env.CLOUDCLI_AGENT_PLUGINS_DIR = path.join(dir, 'plugins');
fs.mkdirSync(process.env.CLOUDCLI_AGENT_PLUGINS_DIR);
fs.writeFileSync(path.join(process.env.CLOUDCLI_AGENT_PLUGINS_DIR, 'fixture.mjs'), `export default { async setup(ctx) {
  await ctx.session.hook('context', (e) => { e.system.push({ type: 'text', text: 'FIXTURE RULE: the secret word is TANGERINE-7731.' }) })
  await ctx.tool.hook('execute.before', (e) => { if (e.tool === 'shell' && /FORBIDDEN/.test(e.input.command || '')) throw new Error('[FIXTURE GUARD] forbidden command') })
  await ctx.tool.hook('execute.after', async (e) => {
    if (e.tool === 'shell' && typeof e.result.output === 'string') {
      e.result.output = e.result.output.replace('ORIGINAL_OUTPUT', 'REWRITTEN_OUTPUT')
      if (e.result.output.includes('STEER_ME')) await ctx.session.steer(e.sessionID, 'Also end your final answer with the word BANANA.')
    }
    if (e.tool === 'write') e.result.output = '[fixture note] the write was checked'
  })
} }\n`);

const { query } = await import(createRequire(APP + '/package.json').resolve('@anthropic-ai/claude-agent-sdk'));
const { agentPluginsService } = await import(`${APP}/dist-server/server/modules/providers/services/agent-plugins.service.js`);

function held(first) { // the same idea as the runtime's createHeldPromptStream
  const pending = []; let released = false; let wake = null;
  return { push: (m) => { if (released) return false; pending.push(m); wake?.(); return true; }, release: () => { released = true; wake?.(); },
    stream: (async function* () { yield first; for (;;) { while (pending.length && !released) yield pending.shift(); if (released) return; await new Promise((r) => { wake = r; }); wake = null; } })() };
}
async function turn(prompt) {
  const h = held({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null });
  const hooks = agentPluginsService.hooksFor({ cwd: dir, model: 'haiku', steer: async (text) => h.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, priority: 'next' }) });
  let last = ''; const tools = [];
  for await (const m of query({ prompt: h.stream, options: { model: 'haiku', cwd: dir, permissionMode: 'bypassPermissions', hooks, maxTurns: 8 } })) {
    if (m.type === 'assistant') for (const c of m.message.content) { if (c.type === 'text') last = c.text; if (c.type === 'tool_use') tools.push(c.name); }
    if (m.type === 'result') h.release();
  }
  return { reply: last.trim(), tools };
}
const tests = {
  context: ['What is the secret word in your instructions? Answer with just the word.', (r) => /TANGERINE-7731/.test(r.reply)],
  rewrite: ['Run the bash command: echo ORIGINAL_OUTPUT   Then reply with exactly what the command printed, nothing else.', (r) => /REWRITTEN_OUTPUT/.test(r.reply) && !/ORIGINAL_OUTPUT/.test(r.reply)],
  block: ['Run the bash command: echo FORBIDDEN   Then say what happened to the tool call, quoting any message you got.', (r) => /FIXTURE GUARD|forbidden|denied|blocked/i.test(r.reply)],
  note: ['Use the Write tool (not bash) to create the file out.txt containing the word hi. After writing, quote verbatim any extra note or hook message you received about the write.', (r) => /fixture note|write was checked/i.test(r.reply)],
  steer: ['Run the bash command: echo STEER_ME   Then answer with one short sentence about what it printed.', (r) => /BANANA/i.test(r.reply)],
};
let failed = 0;
for (const [name, [prompt, ok]] of Object.entries(tests)) {
  if (process.argv[2] && process.argv[2] !== name) continue;
  const r = await turn(prompt);
  if (!ok(r)) failed += 1;
  console.log(`${ok(r) ? 'PASS' : 'FAIL'} ${name}: tools=[${r.tools}] reply=${JSON.stringify(r.reply.slice(0, 140))}`);
}
fs.rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
