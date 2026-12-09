// Harsh stress test of the gateway as a user sees it: a temporary non-admin key in an unlimited group, then bursts, big contexts,
// long growing "vibe-coding" sessions and chat/completions mixes against one model. The temporary user is deleted at the end.
//   node tools/stress-gateway.mjs [model=gpt-6.1-sol] [scenario=all|burst|big|session|chat]
import { readFileSync } from 'node:fs';

const env = Object.fromEntries(readFileSync('/home/dev/yabccf-bot/env', 'utf8').split('\n').map((l) => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2]]));
const base = (env.YABCCF_URL || 'http://127.0.0.1:3001').replace(/\/+$/, '');
const model = process.argv[2] || 'gpt-6.1-sol';
const only = process.argv[3] || 'all';
const PROVIDER_ERROR = 'Ошибка на стороне провайдера';

const login = await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: env.YABCCF_ADMIN_USER, password: env.YABCCF_ADMIN_PASS }) })).json();
const admin = async (method, route, body) => {
    const res = await fetch(`${base}/api/admin${route}`, { method, headers: { authorization: `Bearer ${login.token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return res.json().catch(() => ({}));
};
const group = (await admin('GET', '/groups')).groups.find((item) => item.name === 'Tier 6 Elite');
const name = `stress-${Date.now().toString(36)}`;
const user = (await admin('POST', '/users', { username: name, password: `pw-${name}-xxxxxxxx`, role: 'api', groupId: group.id })).user;
const key = (await admin('POST', `/users/${user.id}/api-keys`, { name: 'stress' })).key.key;

const word = 'function render(state, props) { return state.items.map((item) => item.id + props.suffix); } ';
const filler = (kb) => word.repeat(Math.ceil((kb * 1000) / word.length));
const pct = (list, p) => (list.length ? [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * p))] : null);

/** One request. Done when the stream closes; ok = real content and no failure event or provider message. */
async function turn({ path = '/responses', stream = true, kb = 1, history = [], prompt = 'Reply with the single word: ok' }) {
    const started = Date.now();
    const text = `${filler(kb)}\n\n${prompt}`;
    const body = path === '/responses'
        ? { model, stream, input: [...history, { role: 'user', content: [{ type: 'input_text', text }] }] }
        : { model, stream, messages: [...history, { role: 'user', content: text }] };
    let status = 0, first = null, raw = '';
    try {
        const res = await fetch(base + `/v1${path}`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'user-agent': 'codex_cli_rs/0.80.0 (stress)', originator: 'codex_cli_rs' }, body: JSON.stringify(body), signal: AbortSignal.timeout(300_000) });
        status = res.status;
        for await (const chunk of res.body) { first ??= Date.now() - started; raw += Buffer.from(chunk).toString(); }
    } catch (error) { return { ok: false, status: `err:${error.name}`, ms: Date.now() - started, why: error.message }; }
    const hasContent = /"delta":"[^"]|"content":"[^"]|output_text|"text":"[^"]/.test(raw) && !/response\.failed/.test(raw);
    const ok = status === 200 && hasContent && !raw.includes(PROVIDER_ERROR);
    const answer = (/"delta":"([^"]*)"/g.exec(raw)?.[1]) ?? '';
    return { ok, status, ttfc: first, ms: Date.now() - started, why: ok ? '' : raw.replace(/\s+/g, ' ').slice(0, 160), answer };
}

const report = (title, results, started) => {
    const ok = results.filter((r) => r.ok);
    const fails = {};
    for (const r of results.filter((x) => !x.ok)) { const k = `${r.status} ${r.why.slice(0, 90)}`; fails[k] = (fails[k] ?? 0) + 1; }
    console.log(`\n== ${title}: ${ok.length}/${results.length} ok (${Math.round((ok.length / results.length) * 100)}%), ${Math.round((Date.now() - started) / 1000)} s; first byte p50 ${pct(ok.map((r) => r.ttfc ?? r.ms), 0.5)} ms, p95 ${pct(ok.map((r) => r.ttfc ?? r.ms), 0.95)} ms; whole answer p95 ${pct(ok.map((r) => r.ms), 0.95)} ms`);
    for (const [k, n] of Object.entries(fails)) console.log(`   ${n}× ${k}`);
};
const all = (count, make) => Promise.all(Array.from({ length: count }, (_, i) => make(i)));
const run = async (title, make) => { const started = Date.now(); report(title, await make(), started); };

try {
    if (only === 'all' || only === 'burst') {
        await run('burst: 3 waves of 10 parallel small /responses streams', async () => { const out = []; for (let wave = 0; wave < 3; wave++) out.push(...(await all(10, () => turn({ kb: 2 })))); return out; });
    }
    if (only === 'all' || only === 'big') {
        await run('big context: 6 parallel × 150 KB, then 3 parallel × 600 KB', async () => [...(await all(6, () => turn({ kb: 150 }))), ...(await all(3, () => turn({ kb: 600 })))]);
    }
    if (only === 'all' || only === 'session') {
        await run('vibe-coding sessions: 3 parallel sessions × 15 turns, the context grows ~12 KB per turn', async () => {
            const out = [];
            await all(3, async (n) => {
                const history = [];
                for (let t = 0; t < 15; t++) {
                    const prompt = `Session ${n}, turn ${t}: reply with the single word ok`;
                    const result = await turn({ kb: 12, history, prompt });
                    out.push(result);
                    history.push({ role: 'user', content: [{ type: 'input_text', text: `${filler(12)}\n\n${prompt}` }] }, { role: 'assistant', content: [{ type: 'output_text', text: result.answer || 'ok' }] });
                }
            });
            return out;
        });
    }
    if (only === 'all' || only === 'chat') {
        await run('chat/completions mix: 8 parallel streams + 4 non-stream', async () => [...(await all(8, () => turn({ path: '/chat/completions', kb: 20 }))), ...(await all(4, () => turn({ path: '/chat/completions', stream: false, kb: 20 })))]);
    }
}
finally {
    await admin('DELETE', `/users/${user.id}`);
    console.log('\n(the temporary user is deleted)');
}
