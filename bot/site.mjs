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
.doc li{margin:4px 0}.big{font-size:20px;font-weight:600;margin:4px 0}.small{padding:6px 12px;font-size:14px}.code{margin:4px 0;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg)}code{word-break:break-all}table{width:100%;border-collapse:collapse}td{padding:6px 8px;border-top:1px solid var(--line)}ul.tiers{padding-left:18px}.or{text-align:center;margin:12px 0}`;

const JS = `(()=>{
const $=(id)=>document.getElementById(id);
const el=(tag,attrs,...kids)=>{const e=document.createElement(tag);for(const [k,v] of Object.entries(attrs||{})){if(k==='class')e.className=v;else if(k.startsWith('on'))e[k]=v;else e.setAttribute(k,v)}e.append(...kids.filter((x)=>x!==null&&x!==undefined));return e};
const say=(text,cls)=>{const m=$('msg');m.textContent=text||'';m.className='msg '+(cls||'')};
const call=async(path,body)=>{const r=await fetch(path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||('Ошибка '+r.status));return d};
const fmt=(n)=>new Intl.NumberFormat('ru-RU').format(n);
const date=(ms)=>new Date(ms).toLocaleDateString('ru-RU');
const copy=(text,button)=>navigator.clipboard.writeText(text).then(()=>{const old=button.textContent;button.textContent='Скопировано';setTimeout(()=>{button.textContent=old},1500)});
let key=sessionStorage.getItem('key')||'';
const busy=async(button,job)=>{button.disabled=true;try{await job()}catch(e){say(e.message,'bad')}finally{button.disabled=false}};
const codeBox=(text)=>{const b=el('button',{type:'button','class':'small'},'Копировать');b.onclick=()=>copy(text,b);return el('div',{'class':'row code'},el('code',{},text),b)};

async function pow(){
  const {c,bits}=await call('api/challenge');
  const enc=new TextEncoder();
  for(let nonce=0;;nonce++){
    const h=new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(c+':'+nonce)));
    let z=0;for(const x of h){if(x===0){z+=8;continue}z+=Math.clz32(x)-24;break}
    if(z>=bits)return {c,nonce:String(nonce)};
    if(nonce%2000===0)await new Promise((r)=>setTimeout(r,0));
  }
}
async function signup(){
  say('Создаю аккаунт, это пара секунд…');
  const {c,nonce}=await pow();
  const r=await call('api/signup',{c,nonce});
  key=r.key;sessionStorage.setItem('key',key);
  $('fresh').textContent='';$('fresh').append(el('p',{},'Твой ключ. Он показывается один раз, сохрани его:'),codeBox(key));
  await show(true);
}
async function show(keepFresh){
  say('Проверяю…');
  try{
    const a=await call('api/account',{key});
    sessionStorage.setItem('key',key);say('');
    $('login').hidden=true;$('account').hidden=false;if(!keepFresh)$('fresh').textContent='';
    const acc=$('acc');acc.textContent='';
    acc.append(el('h2',{},'Тир '+a.tier+' · '+a.tierName),
      el('p',{'class':'big'},a.unlimited?('Токены: без лимита'+(a.paidUntil?' до '+date(a.paidUntil):'')):('Баланс: '+fmt(a.balance)+' токенов')),
      el('p',{'class':'dim'},'Сегодня (UTC): потрачено '+fmt(a.tokensToday)+' токенов, запросов '+fmt(a.requestsToday)+(a.slots?' · докуплено запросов: '+a.slots:'')+(a.weeklyNext?' · пополнение '+date(a.weeklyNext):'')));
    if(a.checkin){const b=el('button',{type:'button'},a.checkin.available?'Чекин: +'+fmt(a.checkin.tokens):'Чекин уже получен');b.disabled=!a.checkin.available;b.onclick=()=>busy(b,async()=>{const r=await call('api/checkin',{key});say('+'+fmt(r.tokens)+' токенов','ok');await show(true)});acc.append(b)}
    const con=$('connect');con.textContent='';
    con.append(el('p',{'class':'dim'},'Адрес (OpenAI Responses API, как в Codex CLI):'),codeBox(a.connect.url),el('p',{'class':'dim'},'Модель:'),codeBox(a.connect.model));
    if(a.connect.models.length)con.append(el('p',{'class':'dim'},'Ещё доступно на твоём тире: '+a.connect.models.join(', ')));
    const rot=el('button',{type:'button','class':'small'},'Выпустить новый ключ');
    rot.onclick=()=>{if(!confirm('Старый ключ перестанет работать. Выпустить новый?'))return;busy(rot,async()=>{const r=await call('api/rotate',{key});key=r.key;sessionStorage.setItem('key',key);$('fresh').textContent='';$('fresh').append(el('p',{},'Новый ключ (один раз, сохрани):'),codeBox(key));say('')})};
    con.append(rot);
    const box=$('products');box.textContent='';
    if(!a.products.length)box.append(el('p',{'class':'dim'},'Оплата в рублях скоро появится. Пока можно оплатить ⭐ Telegram Stars в боте.'));
    for(const item of a.products){
      const b=el('button',{type:'button'},'Оплатить');b.onclick=()=>busy(b,async()=>{say('Создаю счёт…');const o=await call('api/order',{key,product:item.id});location.href=o.url});
      box.append(el('div',{'class':'card row'},el('div',{},el('h2',{},item.title+' · '+a.days+' дн.'),el('div',{'class':'dim'},item.note)),el('div',{'class':'row'},el('span',{'class':'price'},fmt(item.rub)+' ₽'),b)))}
  }catch(e){say(e.message,'bad');sessionStorage.removeItem('key');key=''}
}
$('form').onsubmit=(e)=>{e.preventDefault();key=$('key').value.trim();busy($('go'),()=>show(false))};
$('new').onclick=()=>busy($('new'),signup);
$('out').onclick=()=>{sessionStorage.removeItem('key');key='';$('key').value='';$('fresh').textContent='';$('account').hidden=true;$('login').hidden=false;say('')};

(async()=>{
  const info=await call('api/info').catch(()=>null);
  if(info){
    const f=$('bots');for(const u of Object.values(info.bots)){if(!u)continue;f.append(el('a',{href:'https://t.me/'+u},'@'+u),' ')}
    const t=$('tiers');t.textContent='';
    for(const x of info.tiers){const parts=[];if(x.grant)parts.push(fmt(x.grant)+' токенов сразу');if(x.checkin)parts.push(fmt(x.checkin)+' в день за чекин');if(x.weekly)parts.push(fmt(x.weekly)+' в неделю');if(x.unlimited)parts.push('без лимита токенов');parts.push('запросов одновременно: '+x.concurrent);t.append(el('li',{},el('b',{},x.tier+' · '+x.name+': '),parts.join(', ')))}
  }
  const st=await call('api/status').catch(()=>null);const s=$('status');
  if(st&&st.rows.length){
    const tb=el('tbody',{});for(const r of st.rows){tb.append(el('tr',{},el('td',{},r.ok?(r.alive>0&&r.alive===r.unsure?'🟡':'🟢'):'🔴'),el('td',{},el('code',{},r.model)),el('td',{},r.ok?(r.ms+' мс'+(r.tps?' · '+r.tps+' tps':'')):'не отвечает')))}
    s.append(el('table',{},tb),el('p',{'class':'dim'},'Проверено '+Math.max(0,Math.round((Date.now()-st.at)/60000))+' мин назад. 🟢 работает · 🟡 только кодинг-клиенты · 🔴 не отвечает'))
  }else s.append(el('p',{'class':'dim'},'Данных пока нет.'));
  if(key){$('key').value=key;show(false)}
})();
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
        '/': shell(bot.title(), `<h1>${title}</h1><p class="dim">API-ключи к языковым моделям. Работает и без Telegram.</p>
<section id="login"><div class="card"><form id="form"><label for="key">Войти по API-ключу (<code>ck_…</code>)</label><input id="key" autocomplete="off" spellcheck="false" placeholder="ck_…" required><p class="dim">Ключ нужен только чтобы найти твой аккаунт.</p><button id="go" type="submit">Войти</button></form></div>
<div class="card"><h2>Нет ключа?</h2><p class="dim">Получи пробный ключ прямо здесь, без Telegram. Перед выдачей браузер решает короткую задачу (несколько секунд): так отсеиваются боты.</p><button id="new" type="button">Получить ключ</button></div></section>
<section id="account" hidden><div id="fresh"></div><div class="card"><div id="acc"></div><p><button id="out" type="button" class="small">Выйти</button></p></div><div class="card"><h2>Подключение</h2><div id="connect"></div></div><div id="products"></div></section>
<p id="msg" class="msg" role="status" aria-live="polite"></p>
<div class="card"><h2>Статус моделей</h2><div id="status"></div></div>
<div class="card"><h2>Тиры</h2><ul id="tiers" class="tiers"></ul><p class="dim">Тиры 3 и 4 выдаются по заявке в боте.</p></div>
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
                if (path === '/api/info') return json(res, 200, { bots: { main: bot.names.main ?? null, reserve: bot.names.reserve ?? null }, enabled: bot.enabled(), tiers: bot.tiers() });
                if (path === '/api/status') return json(res, 200, bot.status() ?? { at: 0, rows: [] });
                if (path === '/api/challenge') { if (limited(ip, 60)) return json(res, 429, { error: 'Слишком часто' }); return json(res, 200, bot.challenge()); }
                if (path === '/api/order-status') { if (limited(ip, 60)) return json(res, 429, { error: 'Слишком часто' }); return json(res, 200, { status: bot.orderStatus(new URL(req.url, 'http://x').searchParams.get('o')) }); }
                const page = pages(bot)[path === '/index.html' ? '/' : path];
                return page ? send(res, 200, 'text/html', page) : send(res, 404, 'text/plain', 'not found');
            }
            if (req.method !== 'POST') return send(res, 405, 'text/plain', 'method not allowed');
            const raw = await readBody(req);
            if (path === '/hook') return bot.webhook(raw.toString('utf8'), req.headers['x-signature']) ? json(res, 200, { ok: true }) : json(res, 403, { error: 'bad signature' });
            if (!['/api/account', '/api/order', '/api/checkin', '/api/rotate', '/api/signup'].includes(path)) return send(res, 404, 'text/plain', 'not found');
            // every visitor reaches us from the proxy's address, so these caps are shared by all visitors
            if (limited(ip, path === '/api/account' ? 120 : 30)) return json(res, 429, { error: 'Слишком много попыток, подожди минуту' });
            let body;
            try { body = JSON.parse(raw.toString('utf8')); } catch { return json(res, 400, { error: 'Нужен JSON' }); }
            if (path === '/api/signup') return json(res, 200, await bot.signup(body?.c, body?.nonce));
            const key = typeof body?.key === 'string' ? body.key.trim() : '';
            if (path === '/api/checkin') return json(res, 200, await bot.checkin(key));
            if (path === '/api/rotate') return json(res, 200, await bot.rotate(key));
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
