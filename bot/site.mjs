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

const CSS = `:root{color-scheme:dark light;--bg:#0d0e10;--panel:#15171a;--raise:#1c1f23;--line:#272b31;--text:#ecebe6;--dim:#8f959c;--accent:#f0a259;--on-accent:#1a1208;--ok:#7fcf8e;--warn:#e6c35c;--bad:#f0746a;--mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;--r:10px}
@media(prefers-color-scheme:light){:root{--bg:#f4f2ec;--panel:#fffdf9;--raise:#efece4;--line:#dcd7ca;--text:#1b1c1e;--dim:#62666b;--accent:#a84e08;--on-accent:#fff;--ok:#19713a;--warn:#7d5f00;--bad:#b3261e}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:960px;margin:0 auto;padding:0 20px}a{color:var(--accent);text-underline-offset:3px}a:hover{text-decoration-thickness:2px}
a:focus-visible,button:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}[hidden]{display:none!important}
.top{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:20px 0}.brand{display:flex;align-items:center;gap:10px;font-weight:650;letter-spacing:-.01em;color:var(--text);text-decoration:none}
.mark{width:26px;height:26px;flex:none}.mark .ring{fill:var(--accent)}.mark .cut{fill:var(--bg)}
.nav{display:flex;gap:20px;font-size:14px}.nav a{color:var(--dim);text-decoration:none}.nav a:hover{color:var(--text)}
.hero{padding:44px 0 28px}.hero h1{margin:0 0 14px;font-size:clamp(30px,5.6vw,50px);line-height:1.06;letter-spacing:-.03em;font-weight:680;max-width:17ch}.hero h1.page{max-width:none;font-size:clamp(26px,4.4vw,38px)}.hero p{margin:0;color:var(--dim);font-size:18px;max-width:54ch}
h2{font-size:16px;font-weight:650;margin:0 0 6px;letter-spacing:-.005em}.dim{color:var(--dim)}.eyebrow{margin:0 0 10px;font:12px/1 var(--mono);letter-spacing:.09em;text-transform:uppercase;color:var(--dim)}
section{margin:0 0 40px}.grid2{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:var(--r);padding:22px}.panel>:last-child{margin-bottom:0}.panel p{margin:0 0 14px}.panel .mt{margin-top:12px}
.fresh{border-left:3px solid var(--accent);margin-bottom:16px}
label{display:block;font-size:14px;font-weight:600;margin-bottom:8px}
input{width:100%;height:46px;padding:0 14px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text);font:15px var(--mono)}input::placeholder{color:var(--dim)}
.btn{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:0 20px;border:1px solid var(--accent);border-radius:8px;background:var(--accent);color:var(--on-accent);font:inherit;font-weight:650;cursor:pointer;text-decoration:none}
.btn:hover:not(:disabled){filter:brightness(1.08)}.btn:disabled{opacity:.45;cursor:default}.btn.ghost{background:transparent;color:var(--text);border-color:var(--line)}.btn.ghost:hover:not(:disabled){border-color:var(--dim);filter:none}.btn.sm{min-height:36px;padding:0 12px;font-size:14px}.btn.wide{width:100%}
.steps{margin:0;padding:0;list-style:none;display:grid;grid-template-columns:repeat(3,1fr);gap:16px}.steps li{padding-top:14px;border-top:1px solid var(--line);color:var(--dim);font-size:15px}.steps b{display:block;margin-bottom:2px;color:var(--text);font-weight:650}
.msg{margin:0 0 16px;padding:11px 16px;border:1px solid var(--line);border-radius:8px;background:var(--panel);font-size:15px}.msg:empty{display:none}.msg.bad{border-color:var(--bad);color:var(--bad)}.msg.ok{border-color:var(--ok);color:var(--ok)}
.stats{display:grid;grid-template-columns:repeat(3,1fr);border:1px solid var(--line);border-radius:var(--r);overflow:hidden;background:var(--panel)}.stat{padding:18px 20px;min-width:0}.stat+.stat{border-left:1px solid var(--line)}
.stat .k{font:12px/1 var(--mono);letter-spacing:.09em;text-transform:uppercase;color:var(--dim);margin-bottom:10px}.stat .v{font:600 24px/1.15 var(--mono);letter-spacing:-.02em}.stat .s{margin-top:6px;font-size:14px;color:var(--dim)}
.bar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin-top:14px}.bar .dim{font-size:14px}
.copyrow{margin:0 0 14px}.copyrow .l{font-size:13px;color:var(--dim);margin-bottom:6px}.copy{display:flex;align-items:center;gap:8px;padding:5px 5px 5px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg)}.copy code{flex:1;min-width:0;font:14px/1.4 var(--mono);overflow-wrap:anywhere}
.plans{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}.plan{display:flex;flex-direction:column;gap:6px}.plan .note{color:var(--dim);font-size:15px;flex:1}.price{margin:10px 0 12px;font:600 32px/1 var(--mono);letter-spacing:-.03em}.price small{font:14px system-ui,sans-serif;color:var(--dim);letter-spacing:0}
.summary{display:flex;align-items:center;gap:10px;font-weight:600;margin-bottom:6px}.models{list-style:none;margin:0;padding:0}.models li{display:grid;grid-template-columns:10px 1fr auto;gap:12px;align-items:center;padding:11px 0;border-top:1px solid var(--line)}.models li:first-child{border-top:0}.models code{font:14px var(--mono);overflow-wrap:anywhere}.models .t{font:13px var(--mono);color:var(--dim);white-space:nowrap}
.dot{width:9px;height:9px;border-radius:50%;background:var(--ok);display:inline-block}.dot.mid{background:var(--warn)}.dot.off{background:var(--bad)}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.legend{display:flex;flex-wrap:wrap;gap:6px 18px;margin-top:14px;font-size:13px;color:var(--dim)}.legend span{display:inline-flex;align-items:center;gap:7px}
.tiers{list-style:none;margin:0;padding:0}.tiers li{display:grid;grid-template-columns:150px 1fr;gap:6px 16px;padding:13px 0;border-top:1px solid var(--line)}.tiers li:first-child{border-top:0}.tiers b{font-weight:650}.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{padding:2px 9px;border:1px solid var(--line);border-radius:999px;font:12px/1.6 var(--mono);color:var(--dim)}
.skel{height:14px;border-radius:4px;background:var(--raise);margin:14px 0;animation:pulse 1.4s ease-in-out infinite}.skel.s{width:60%}@keyframes pulse{50%{opacity:.45}}
footer{margin-top:56px;padding:22px 0 48px;border-top:1px solid var(--line);display:flex;flex-wrap:wrap;gap:8px 28px;font-size:14px;color:var(--dim)}footer a{color:var(--dim)}footer a:hover{color:var(--text)}
.doc{max-width:72ch}.doc h2,.doc h3,.doc h4{margin:22px 0 8px}.doc li{margin:4px 0}.doc p{margin:0 0 12px}
.state{display:flex;gap:18px;align-items:center}.state .icon{flex:none;width:44px;height:44px;border-radius:50%;border:3px solid var(--line);border-top-color:var(--accent);animation:spin 1s linear infinite}
.state.ok .icon,.state.bad .icon{animation:none;display:grid;place-items:center;font-size:22px;font-weight:700}.state.ok .icon{border-color:var(--ok);color:var(--ok)}.state.ok .icon::before{content:"✓"}.state.bad .icon{border-color:var(--bad);color:var(--bad)}.state.bad .icon::before{content:"✕"}.state.wait .icon{animation:none;border-color:var(--warn)}
@keyframes spin{to{transform:rotate(360deg)}}
@media(max-width:720px){.grid2,.steps,.stats{grid-template-columns:1fr}.stat+.stat{border-left:0;border-top:1px solid var(--line)}.hero{padding-top:28px}.tiers li{grid-template-columns:1fr}.nav{gap:14px}}
@media(prefers-reduced-motion:reduce){.skel,.state .icon{animation:none}}`;

const JS = `(()=>{
const $=(id)=>document.getElementById(id);
const el=(tag,attrs,...kids)=>{const e=document.createElement(tag);for(const [k,v] of Object.entries(attrs||{})){if(k==='class')e.className=v;else if(k.startsWith('on'))e[k]=v;else e.setAttribute(k,v)}e.append(...kids.filter((x)=>x!==null&&x!==undefined));return e};
const say=(text,cls)=>{const m=$('msg');m.textContent=text||'';m.className='msg '+(cls||'');m.setAttribute('role',cls==='bad'?'alert':'status')};
const call=async(path,body)=>{const r=await fetch(path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||('Ошибка '+r.status));return d};
const fmt=(n)=>new Intl.NumberFormat('ru-RU').format(n);
const date=(ms)=>new Date(ms).toLocaleDateString('ru-RU');
const copy=(text,button)=>navigator.clipboard.writeText(text).then(()=>{const old=button.textContent;button.textContent='Скопировано';setTimeout(()=>{button.textContent=old},1500)},()=>{button.textContent='Выдели вручную'});
let key=sessionStorage.getItem('key')||'';
const busy=async(button,job)=>{button.disabled=true;try{await job()}catch(e){say(e.message,'bad')}finally{button.disabled=false}};
const copyRow=(label,text)=>{const b=el('button',{type:'button','class':'btn ghost sm'},'Копировать');b.onclick=()=>copy(text,b);return el('div',{'class':'copyrow'},el('div',{'class':'l'},label),el('div',{'class':'copy'},el('code',{},text),b))};
const stat=(k,v,s)=>el('div',{'class':'stat'},el('div',{'class':'k'},k),el('div',{'class':'v'},v),s?el('div',{'class':'s'},s):null);
const showFresh=(title)=>{const f=$('fresh');f.textContent='';f.append(el('div',{'class':'panel fresh'},el('h2',{},title),el('p',{'class':'dim'},'Ключ показывается один раз: сохрани его в менеджере паролей.'),copyRow('API-ключ',key)))};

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
  showFresh('Твой ключ готов');
  await show(true);
}
async function show(keepFresh){
  say('Проверяю…');
  try{
    const a=await call('api/account',{key});
    sessionStorage.setItem('key',key);say('');
    $('login').hidden=true;$('account').hidden=false;if(!keepFresh)$('fresh').textContent='';
    const acc=$('acc');acc.textContent='';
    acc.append(el('div',{'class':'stats'},
      stat('Тир',String(a.tier),a.tierName),
      stat('Токены',a.unlimited?'без лимита':fmt(a.balance),a.unlimited?(a.paidUntil?'до '+date(a.paidUntil):''):(a.weeklyNext?'пополнение '+date(a.weeklyNext):'')),
      stat('Сегодня (UTC)',fmt(a.tokensToday),'запросов: '+fmt(a.requestsToday)+(a.slots?' · докуплено: '+a.slots:''))));
    const bar=el('div',{'class':'bar'});
    if(a.checkin){const b=el('button',{type:'button','class':'btn'},a.checkin.available?'Чекин: +'+fmt(a.checkin.tokens)+' токенов':'Чекин сегодня получен');b.disabled=!a.checkin.available;b.onclick=()=>busy(b,async()=>{const r=await call('api/checkin',{key});say('+'+fmt(r.tokens)+' токенов','ok');await show(true)});bar.append(b)}
    const out=el('button',{type:'button','class':'btn ghost sm'},'Выйти');
    out.onclick=()=>{sessionStorage.removeItem('key');key='';$('key').value='';$('fresh').textContent='';$('account').hidden=true;$('login').hidden=false;say('')};
    bar.append(out);acc.append(bar);
    const con=$('connect');con.textContent='';
    con.append(copyRow('Адрес (OpenAI Responses API, как в Codex CLI)',a.connect.url),copyRow('Модель',a.connect.model));
    if(a.connect.models.length)con.append(el('p',{'class':'dim'},'Ещё на твоём тире: '+a.connect.models.join(', ')));
    const rot=el('button',{type:'button','class':'btn ghost sm'},'Выпустить новый ключ');
    rot.onclick=()=>{if(!confirm('Старый ключ перестанет работать. Выпустить новый?'))return;busy(rot,async()=>{const r=await call('api/rotate',{key});key=r.key;sessionStorage.setItem('key',key);showFresh('Новый ключ');say('')})};
    con.append(rot);
    const box=$('products');box.textContent='';
    if(!a.products.length)box.append(el('div',{'class':'panel'},el('h2',{},'Оплата в рублях'),el('p',{'class':'dim'},'Скоро появится. Пока можно оплатить ⭐ Telegram Stars в боте.')));
    for(const item of a.products){
      const b=el('button',{type:'button','class':'btn wide'},'Оплатить');b.onclick=()=>busy(b,async()=>{say('Создаю счёт…');const o=await call('api/order',{key,product:item.id});location.href=o.url});
      box.append(el('div',{'class':'panel plan'},el('h2',{},item.title),el('div',{'class':'note'},item.note),el('div',{'class':'price'},fmt(item.rub)+' ₽',el('small',{},' / '+a.days+' дн.')),b))}
  }catch(e){say(e.message,'bad');sessionStorage.removeItem('key');key=''}
}
$('form').onsubmit=(e)=>{e.preventDefault();key=$('key').value.trim();busy($('go'),()=>show(false))};
$('new').onclick=()=>busy($('new'),signup);

(async()=>{
  const info=await call('api/info').catch(()=>null);
  const t=$('tl');t.textContent='';
  if(info){
    const f=$('bots');for(const u of Object.values(info.bots)){if(!u)continue;f.append(el('a',{href:'https://t.me/'+u},'@'+u),' ')}
    for(const x of info.tiers){const parts=[];if(x.grant)parts.push(fmt(x.grant)+' токенов сразу');if(x.checkin)parts.push(fmt(x.checkin)+' в день за чекин');if(x.weekly)parts.push(fmt(x.weekly)+' в неделю');if(x.unlimited)parts.push('без лимита токенов');parts.push('запросов одновременно: '+x.concurrent);t.append(el('li',{},el('b',{},x.tier+' · '+x.name),el('div',{'class':'chips'},...parts.map((p)=>el('span',{'class':'chip'},p)))))}
  }else t.append(el('li',{'class':'dim'},'Не удалось загрузить, обнови страницу.'));
  const st=await call('api/status').catch(()=>null);const s=$('s');s.textContent='';
  if(st&&st.rows.length){
    const up=st.rows.filter((r)=>r.ok).length;
    const kind=(r)=>r.ok?(r.alive>0&&r.alive===r.unsure?'mid':''):'off';
    const label={'':'работает',mid:'только кодинг-клиенты',off:'не отвечает'};
    const ul=el('ul',{'class':'models'});
    for(const r of st.rows){const k=kind(r);ul.append(el('li',{},el('span',{'class':'dot '+k},el('span',{'class':'sr'},label[k])),el('code',{},r.model),el('span',{'class':'t'},r.ok?(r.ms+' мс'+(r.tps?' · '+r.tps+' tps':'')):'—')))}
    s.append(el('div',{'class':'summary'},el('span',{'class':'dot '+(up===st.rows.length?'':up?'mid':'off')}),'Работает '+up+' из '+st.rows.length),ul,
      el('div',{'class':'legend'},el('span',{},el('span',{'class':'dot'}),'работает'),el('span',{},el('span',{'class':'dot mid'}),'только кодинг-клиенты'),el('span',{},el('span',{'class':'dot off'}),'не отвечает'),el('span',{},'проверено '+Math.max(0,Math.round((Date.now()-st.at)/60000))+' мин назад')))
  }else s.append(el('p',{'class':'dim'},'Данных пока нет.'));
  if(key){$('key').value=key;show(false)}
})();
})();`;

const PAID_JS = `(()=>{
const o=new URLSearchParams(location.search).get('o')||'';
const box=document.getElementById('state'),head=document.getElementById('h'),t=document.getElementById('t');
const set=(cls,title,text)=>{box.className='panel state '+cls;head.textContent=title;t.textContent=text};
let n=0;const tick=async()=>{
  const d=await fetch('api/order-status?o='+encodeURIComponent(o)).then((r)=>r.json()).catch(()=>({}));
  if(d.status==='paid')return set('ok','Оплата получена','Доступ уже включён. Баланс и срок: на главной странице сайта или в боте, команда /me.');
  if(d.status==='cancelled')return set('bad','Платёж не прошёл','Попробуй ещё раз с главной страницы.');
  if(++n>40)return set('wait','Деньги ещё не пришли','Если ты оплатил, подожди пару минут и открой главную страницу: доступ включится сам. Вопросы: бот, команда /paysupport.');
  setTimeout(tick,3000)};
tick()})();`;

const MARK = '<svg class="mark" viewBox="0 0 24 24" aria-hidden="true"><circle class="ring" cx="12" cy="12" r="9.5"/><circle class="cut" cx="15.2" cy="9.2" r="7.6"/></svg>';
const ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect width='24' height='24' rx='6' fill='%230d0e10'/%3E%3Ccircle cx='12' cy='12' r='8' fill='%23f0a259'/%3E%3Ccircle cx='14.6' cy='9.6' r='6.4' fill='%230d0e10'/%3E%3C/svg%3E";

const shell = (title, body, script, { nav = false } = {}) => `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><meta name="theme-color" content="#0d0e10"><title>${esc(title)}</title><link rel="icon" href="${ICON}"><link rel="stylesheet" href="style.css"></head><body><div class="wrap"><header class="top"><a class="brand" href="./">${MARK}${esc(title)}</a>${nav ? '<nav class="nav"><a href="#status">Статус</a><a href="#tiers">Тиры</a></nav>' : ''}</header>${body}${script ? `<script src="${script}"></script>` : ''}</div></body></html>`;

export function pages(bot) {
    const title = esc(bot.title());
    const links = '<a href="terms.html">Условия</a><a href="privacy.html">Конфиденциальность и данные</a>';
    const foot = `<footer>${links}</footer>`;
    return {
        '/': shell(bot.title(), `<p id="msg" class="msg" role="status" aria-live="polite"></p><div id="login"><div class="hero"><h1>Ключ к языковым моделям за минуту</h1><p>Подключи его к Codex CLI или любому клиенту с OpenAI-совместимым API. Работает и без Telegram.</p></div>
<section><div class="grid2">
<form class="panel" id="form"><p class="eyebrow">Уже есть ключ</p><label for="key">API-ключ</label><input id="key" autocomplete="off" spellcheck="false" placeholder="ck_…" required><p class="dim mt">Ключ нужен только чтобы найти твой аккаунт.</p><button class="btn" id="go" type="submit">Войти</button></form>
<div class="panel"><p class="eyebrow">Ещё нет</p><h2>Получить пробный ключ</h2><p class="dim">Браузер решает короткую задачу, пара секунд: так отсеиваются боты. Telegram не нужен.</p><button class="btn" id="new" type="button">Получить ключ</button></div></div></section>
<section><ol class="steps"><li><b>1. Ключ</b>Войди по ключу или получи новый.</li><li><b>2. Подключение</b>Адрес и модель появятся в аккаунте, вставь их в клиент.</li><li><b>3. Пополнение</b>Чекин каждый день, тиры по заявке, безлимит за рубли.</li></ol></section></div>
<div id="account" hidden><div class="hero"><h1 class="page">Аккаунт</h1></div><div id="fresh"></div><section id="acc"></section><section><h2>Подключение</h2><div class="panel" id="connect"></div></section><section><h2>Оплата</h2><div class="plans" id="products"></div></section></div>
<section id="status"><p class="eyebrow">Статус моделей</p><div class="panel" id="s"><div class="skel"></div><div class="skel s"></div><div class="skel"></div></div></section>
<section id="tiers"><p class="eyebrow">Тиры</p><div class="panel"><ul class="tiers" id="tl"><li><div class="skel"></div><div class="skel s"></div></li></ul><p class="dim mt">Тиры 3 и 4 выдаются по заявке в боте.</p></div></section>
<footer>${links}<span>Бот: <span id="bots"></span></span></footer>`, 'app.js', { nav: true }),
        '/paid.html': shell(bot.title(), `<div class="hero"><h1 class="page">Оплата</h1></div><div class="panel state" id="state"><div class="icon" aria-hidden="true"></div><div><h2 id="h">Проверяю платёж…</h2><p id="t" class="dim" role="status" aria-live="polite"></p></div></div><p style="margin-top:16px"><a href="./">На главную</a></p>${foot}`, 'paid.js'),
        '/terms.html': shell(bot.title(), `<div class="hero"><h1 class="page">Условия использования</h1></div><div class="panel doc">${legacyToRich(bot.documents().terms)}</div>${foot}`),
        '/privacy.html': shell(bot.title(), `<div class="hero"><h1 class="page">Конфиденциальность и данные</h1></div><div class="panel doc">${legacyToRich(bot.documents().privacy)}</div>${foot}`),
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
