// Mounts the real provider routes on :3999 (no auth) and exercises the changed endpoints. Cleans up after itself.
import { createRequire } from 'node:module';
const APP = '/opt/fnm/node-versions/v26.13.1/installation/lib/node_modules/@cloudcli-ai/cloudcli';
const require = createRequire(APP + '/package.json');
const express = require('express');
const routes = (await import(APP + '/dist-server/server/modules/providers/provider.routes.js')).default;
process.env.CLOUDCLI_AGENT_PLUGINS_DIR ??= '/tmp/agent-plugins-route-test-empty';
const app = express();
app.use(express.json());
app.use('/api/providers', routes);
app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ success: false, error: { code: err.code, message: err.message } }));
const srv = app.listen(3999);
const call = async (method, path, body) => {
  const r = await fetch(`http://127.0.0.1:3999/api/providers${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};
const ok = (cond, label, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${label} ${extra}`); if (!cond) process.exitCode = 1; };
const made = [];
try {
  const st = await call('GET', '/claude/auth/status');
  ok(st.json.data?.email && st.json.data.email !== 'Authenticated', 'auth status shows a real email', st.json.data?.email);
  const a = await call('POST', '/claude/models', { model: 'QA one', id: 'qa-one', baseUrl: 'https://api.deepseek.com/anthropic', apiKey: 'sk-qa-fake', authType: 'auth_token' });
  ok(a.status === 201, 'create with key', a.status); if (a.json.data?.model) made.push(['claude', a.json.data.model.recordId]);
  const b = await call('POST', '/claude/models', { model: 'QA two', id: 'qa-two', baseUrl: 'https://api.deepseek.com/anthropic/' });
  ok(b.status === 201 && b.json.data?.model?.hasApiKey === true, 'create on same endpoint reuses saved key', `${b.status} hasApiKey=${b.json.data?.model?.hasApiKey}`); if (b.json.data?.model) made.push(['claude', b.json.data.model.recordId]);
  const c = await call('POST', '/claude/models', { model: 'QA three', id: 'qa-three', baseUrl: 'https://other.example.com' });
  ok(c.status === 400 && c.json.error?.code === 'API_KEY_REQUIRED', 'create on new endpoint without key refused', `${c.status} ${c.json.error?.code}`); if (c.json.data?.model) made.push(['claude', c.json.data.model.recordId]);
  const d = await call('POST', '/codex/models/discover', { baseUrl: 'https://openrouter.ai/api/v1' });
  ok(d.status === 200 && d.json.data?.models?.length > 50, 'discover lists models server-side', `${d.status} n=${d.json.data?.models?.length}`);
  const e = await call('POST', '/claude/models/discover', { baseUrl: 'https://api.deepseek.com/anthropic' });
  ok(e.status === 502 && /401/.test(e.json.error?.message || ''), 'discover uses saved key (fake -> 401)', `${e.status} ${e.json.error?.message?.slice(0, 80)}`);
  const f = await call('POST', '/cursor/models/discover', { baseUrl: 'https://x.example.com' });
  ok(f.status === 400, 'discover refused for cursor', f.status);
  const t = await call('POST', '/claude/models/test', { modelId: 'qa-two', baseUrl: 'https://api.deepseek.com/anthropic' });
  ok(t.status === 200 && t.json.data?.status === 401, 'test uses saved key', `${t.status} upstream=${t.json.data?.status}`);
  // agent plugins: list, toggle, reload and input validation (the plugin folder is a throwaway one)
  const ap = await call('GET', '/agent-plugins');
  ok(ap.status === 200 && Array.isArray(ap.json.data?.plugins) && typeof ap.json.data?.dir === 'string', 'agent-plugins lists plugins', ap.status);
  const apBad = await call('PUT', '/agent-plugins/anything', { enabled: 'yes' });
  ok(apBad.status === 400, 'agent-plugins toggle rejects a non-boolean', apBad.status);
  const apMissing = await call('PUT', '/agent-plugins/not-installed', { enabled: false });
  ok(apMissing.status === 404, 'agent-plugins toggle of an unknown plugin is 404', apMissing.status);
  const apPack = await call('GET', '/agent-plugins/pack');
  ok(apPack.status === 200 && apPack.json.data?.available === false, 'agent-plugins pack reports it is not installed', JSON.stringify(apPack.json.data));
  const apPreset = await call('PUT', '/agent-plugins/pack/preset', { name: 'free-lunch' });
  ok(apPreset.status === 400, 'agent-plugins pack preset rejects an unknown name', apPreset.status);
  const apReload = await call('POST', '/agent-plugins/reload');
  ok(apReload.status === 200, 'agent-plugins reload', apReload.status);
  const ev = await call('DELETE', '/combos/events');
  ok(ev.status === 200, 'clear combo events', ev.status);
} finally {
  for (const [p, id] of made) console.log('cleanup', p, id, (await call('DELETE', `/${p}/models/${id}`)).status);
  srv.close();
}
