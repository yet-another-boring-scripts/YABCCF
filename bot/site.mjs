// The website of the keys bot: pay in roubles (cisPay) with the API key as the login, so people can still pay when the bot is gone.
// One small HTTP listener; the host's Caddy forwards a secret path prefix to it, so every link here is relative. No cookies, no
// sessions: each call carries the key, which is only used to find the account (bot.site, keys-bot.mjs).
import { legacyToRich } from './rich.mjs';

const BODY_LIMIT = 100_000;
const SECURITY = {
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store',
};
const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const CSS = `:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--text:#14181f;--dim:#5b6573;--line:#dde1e7;--accent:#1f6feb;--ok:#1a7f37;--bad:#c62828}
@media(prefers-color-scheme:dark){:root{--bg:#0f1318;--card:#171c23;--text:#e8ecf1;--dim:#9aa5b3;--line:#2a323d;--accent:#58a6ff;--ok:#3fb950;--bad:#f85149}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:640px;margin:0 auto;padding:32px 16px 64px}h1{font-size:26px;margin:0 0 4px}h2{font-size:18px;margin:0 0 8px}.dim{color:var(--dim)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin:16px 0}
label{display:block;font-weight:600;margin-bottom:6px}input{width:100%;padding:12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text);font:inherit;font-family:ui-monospace,Consolas,monospace}
button{padding:12px 20px;border:0;border-radius:8px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}button:disabled{opacity:.5;cursor:default}
button:focus-visible,input:focus-visible,a:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.row{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap}.price{font-size:22px;font-weight:700}
.msg{margin:12px 0 0;min-height:1.5em}.bad{color:var(--bad)}.ok{color:var(--ok)}a{color:var(--accent)}footer{margin-top:32px;font-size:14px}[hidden]{display:none!important}
.doc li{margin:4px 0}`;

const JS = `(()=>{
const $=(id)=>document.getElementById(id);
const say=(text,cls)=>{const m=$('msg');m.textContent=text||'';m.className='msg '+(cls||'')};
const post=async(path,body)=>{const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||('Ошибка '+r.status));return d};
const fmt=(n)=>new Intl.NumberFormat('ru-RU').format(n);
const date=(ms)=>new Date(ms).toLocaleDateString('ru-RU');
let key=sessionStorage.getItem('key')||'';
async function show(){
  say('Проверяю…');$('go').disabled=true;
  try{
    const a=await post('api/account',{key});
    sessionStorage.setItem('key',key);say('');
    $('who').textContent='Тир '+a.tier+' · '+a.tierName;
    $('bal').textContent=a.unlimited?('Токены: без лимита'+(a.paidUntil?' до '+date(a.paidUntil):'')):('Баланс: '+fmt(a.balance)+' токенов');
    const box=$('products');box.textContent='';
    if(!a.products.length){const p=document.createElement('p');p.className='dim';p.textContent='Оплата в рублях скоро появится. Пока можно оплатить ⭐ Telegram Stars в боте.';box.append(p)}
    for(const item of a.products){
      const card=document.createElement('div');card.className='card row';
      const left=document.createElement('div');const h=document.createElement('h2');h.textContent=item.title+' · '+a.days+' дн.';const n=document.createElement('div');n.className='dim';n.textContent=item.note;left.append(h,n);
      const right=document.createElement('div');right.className='row';const pr=document.createElement('span');pr.className='price';pr.textContent=fmt(item.rub)+' ₽';
      const b=document.createElement('button');b.textContent='Оплатить';
      b.onclick=async()=>{b.disabled=true;say('Создаю счёт…');try{const o=await post('api/order',{key,product:item.id});location.href=o.url}catch(e){say(e.message,'bad');b.disabled=false}};
      right.append(pr,b);card.append(left,right);box.append(card)}
    $('login').hidden=true;$('account').hidden=false;
  }catch(e){say(e.message,'bad');sessionStorage.removeItem('key')}finally{$('go').disabled=false}
}
$('form').onsubmit=(e)=>{e.preventDefault();key=$('key').value.trim();show()};
$('out').onclick=()=>{sessionStorage.removeItem('key');key='';$('key').value='';$('account').hidden=true;$('login').hidden=false};
fetch('api/info').then((r)=>r.json()).then((i)=>{
  const f=$('bots');for(const [name,u] of Object.entries(i.bots)){if(!u)continue;const a=document.createElement('a');a.href='https://t.me/'+u;a.textContent='@'+u;f.append(a,' ')}
  if(key){$('key').value=key;show()}
});
})();`;

const PAID_JS = `(()=>{
const o=new URLSearchParams(location.search).get('o')||'';const t=$=document.getElementById('t');
let n=0;const tick=async()=>{
  const d=await fetch('api/order-status?o='+encodeURIComponent(o)).then((r)=>r.json()).catch(()=>({}));
  if(d.status==='paid'){t.textContent='Оплата получена, доступ уже включён. Баланс и срок: в боте /me или на главной странице сайта.';t.className='ok';return}
  if(d.status==='cancelled'){t.textContent='Платёж не прошёл. Попробуй ещё раз с главной страницы.';t.className='bad';return}
  if(++n>40){t.textContent='Деньги ещё не пришли. Если ты оплатил, подожди пару минут и открой главную страницу: доступ включится сам. Вопросы: бот, команда /paysupport.';return}
  setTimeout(tick,3000)};
tick()})();`;

const shell = (title, body, script) => `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><link rel="stylesheet" href="style.css"></head><body><main>${body}${script ? `<script src="${script}"></script>` : ''}</main></body></html>`;

export function pages(bot) {
    const title = esc(bot.title());
    const links = '<a href="terms.html">Условия</a> · <a href="privacy.html">Конфиденциальность и данные</a>';
    return {
        '/': shell(bot.title(), `<h1>${title}</h1><p class="dim">API-ключи к языковым моделям. Оплата рублями: карта или СБП.</p>
<section id="login" class="card"><form id="form"><label for="key">Твой API-ключ (<code>ck_…</code>)</label><input id="key" autocomplete="off" spellcheck="false" placeholder="ck_…" required><p class="dim">Ключ нужен только чтобы найти твой аккаунт. Его выдаёт бот командой /key.</p><button id="go" type="submit">Войти</button></form></section>
<section id="account" hidden><div class="card"><div class="row"><div><h2 id="who"></h2><div id="bal" class="dim"></div></div><button id="out" type="button">Выйти</button></div></div><div id="products"></div></section>
<p id="msg" class="msg" role="status" aria-live="polite"></p>
<footer class="dim"><div>Бот: <span id="bots"></span></div><div>${links}</div></footer>`, 'app.js'),
        '/paid.html': shell(bot.title(), `<h1>Оплата</h1><div class="card"><p id="t">Проверяю платёж…</p></div><p><a href="./">На главную</a></p><footer class="dim">${links}</footer>`, 'paid.js'),
        '/terms.html': shell('Условия использования', `<h1>Условия использования</h1><div class="card doc">${legacyToRich(bot.documents().terms)}</div><p><a href="./">На главную</a> · <a href="privacy.html">Конфиденциальность и данные</a></p>`),
        '/privacy.html': shell('Конфиденциальность и данные', `<h1>Конфиденциальность и данные</h1><div class="card doc">${legacyToRich(bot.documents().privacy)}</div><p><a href="./">На главную</a> · <a href="terms.html">Условия</a></p>`),
    };
}

/** An http request listener for the site; `bot` is bot.site from createBot. */
export function siteListener(bot, { now = Date.now } = {}) {
    const hits = new Map(); // ip -> times of the last minute (a call that carries a key)
    const limited = (ip, max) => {
        const list = (hits.get(ip) ?? []).filter((at) => at > now() - 60_000);
        list.push(now());
        hits.set(ip, list);
        if (hits.size > 5000) for (const [key, value] of hits) if (!value.some((at) => at > now() - 60_000)) hits.delete(key);
        return list.length > max;
    };
    const send = (res, code, type, body, extra = {}) => res.writeHead(code, { 'content-type': `${type}; charset=utf-8`, ...SECURITY, ...extra }).end(body);
    const json = (res, code, data) => send(res, code, 'application/json', JSON.stringify(data));
    const readBody = (req) => new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => { size += chunk.length; if (size > BODY_LIMIT) { reject(Object.assign(new Error('too big'), { status: 413 })); req.destroy(); } else chunks.push(chunk); });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
    return async (req, res) => {
        const path = (req.url ?? '/').split('?')[0];
        const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim();
        try {
            if (req.method === 'GET') {
                if (path === '/style.css') return send(res, 200, 'text/css', CSS);
                if (path === '/app.js') return send(res, 200, 'text/javascript', JS);
                if (path === '/paid.js') return send(res, 200, 'text/javascript', PAID_JS);
                if (path === '/api/info') return json(res, 200, { bots: { main: bot.names.main ?? null, reserve: bot.names.reserve ?? null }, enabled: bot.enabled() });
                if (path === '/api/order-status') { if (limited(ip, 60)) return json(res, 429, { error: 'Слишком часто' }); return json(res, 200, { status: bot.orderStatus(new URL(req.url, 'http://x').searchParams.get('o')) }); }
                const page = pages(bot)[path === '/index.html' ? '/' : path];
                return page ? send(res, 200, 'text/html', page) : send(res, 404, 'text/plain', 'not found');
            }
            if (req.method !== 'POST') return send(res, 405, 'text/plain', 'method not allowed');
            const raw = await readBody(req);
            if (path === '/hook') return bot.webhook(raw.toString('utf8'), req.headers['x-signature']) ? json(res, 200, { ok: true }) : json(res, 403, { error: 'bad signature' });
            if (path !== '/api/account' && path !== '/api/order') return send(res, 404, 'text/plain', 'not found');
            if (limited(ip, path === '/api/order' ? 10 : 20)) return json(res, 429, { error: 'Слишком много попыток, подожди минуту' });
            let body;
            try { body = JSON.parse(raw.toString('utf8')); } catch { return json(res, 400, { error: 'Нужен JSON' }); }
            const key = typeof body?.key === 'string' ? body.key.trim() : '';
            if (path === '/api/account') {
                const account = await bot.account(key);
                return account ? json(res, 200, account) : json(res, 401, { error: 'Ключ не найден. Возьми его у бота командой /key (или выпусти новый: /newkey).' });
            }
            if (typeof body?.product !== 'string') return json(res, 400, { error: 'Не указан товар' });
            return json(res, 200, await bot.order(key, body.product));
        }
        catch (error) {
            return json(res, Number.isInteger(error.status) && error.status < 500 ? error.status : 502, { error: error.status < 500 ? error.message : 'Не получилось создать счёт, попробуй позже' });
        }
    };
}
