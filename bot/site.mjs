// The website of the keys bot: pay in roubles (cisPay) with the API key as the login, so people can still pay when the bot is gone.
// One small HTTP listener; the host's Caddy forwards a secret path prefix to it, so every link here is relative. No cookies, no
// sessions: a call carries the key (which only finds the account) or, after "Войти через GitHub", the session cookie `sid` (bot.site,
// keys-bot.mjs). The other cookies are the short-lived state of that GitHub trip (OAuth); its result reaches the page as a one-time
// ticket, never as a key in a URL.
import { randomBytes } from 'node:crypto';
import { legacyToRich } from './rich.mjs';

const BODY_LIMIT = 100_000;
const SECURITY = {
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store',
};
const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const CSS = String.raw`:root{color-scheme:dark light;--bg:#09090b;--panel:#111113;--raise:#18181b;--line:#27272a;--line2:#3f3f46;--text:#fafafa;--dim:#a1a1aa;--faint:#71717a;--accent:#f0a259;--btn:#fafafa;--on-btn:#09090b;--ok:#4ade80;--warn:#facc15;--bad:#f87171;--mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace}
@media(prefers-color-scheme:light){:root{--bg:#fafaf9;--panel:#fff;--raise:#f4f4f5;--line:#e4e4e7;--line2:#d4d4d8;--text:#09090b;--dim:#52525b;--faint:#71717a;--accent:#b45309;--btn:#09090b;--on-btn:#fafafa;--ok:#15803d;--warn:#a16207;--bad:#b91c1c}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%;scroll-behavior:smooth;scroll-padding-top:76px}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums}
.wrap{max-width:1180px;margin:0 auto;padding:0 24px}a{color:inherit}[hidden]{display:none!important}
a:focus-visible,button:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
header.top{position:sticky;top:0;z-index:10;background:var(--bg);border-bottom:1px solid var(--line)}header.top .wrap{display:flex;align-items:center;gap:28px;height:60px}
.brand{display:flex;align-items:center;gap:10px;font-weight:650;font-size:16px;letter-spacing:-.015em;text-decoration:none}.mark{width:24px;height:24px;flex:none}.mark .ring{fill:var(--accent)}.mark .cut{fill:var(--bg)}
.nav{display:flex;gap:4px;flex:1}.nav a{padding:6px 12px;border-radius:7px;color:var(--dim);font-size:14px;text-decoration:none}.nav a:hover{color:var(--text);background:var(--raise)}
.actions{display:flex;gap:8px;align-items:center}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:38px;padding:0 16px;border:1px solid var(--btn);border-radius:8px;background:var(--btn);color:var(--on-btn);font:inherit;font-size:14px;font-weight:600;cursor:pointer;text-decoration:none;white-space:nowrap}
.btn:hover:not(:disabled){opacity:.88}.btn:disabled{opacity:.4;cursor:default}.btn.ghost{background:transparent;color:var(--text);border-color:var(--line2)}.btn.ghost:hover:not(:disabled){background:var(--raise);opacity:1}.btn.lg{height:46px;padding:0 24px;font-size:15px}.btn.sm{height:30px;padding:0 10px;font-size:13px;border-radius:6px}.btn.wide{width:100%}
.hero{position:relative;padding:84px 0 8px;text-align:center}.hero::before{content:"";position:absolute;inset:0;z-index:-1;background-image:radial-gradient(var(--line) 1px,transparent 1px);background-size:24px 24px;-webkit-mask-image:linear-gradient(#000 35%,transparent);mask-image:linear-gradient(#000 35%,transparent)}
.hero-in{padding-bottom:8px}.pill{display:inline-flex;align-items:center;gap:9px;padding:5px 14px;border:1px solid var(--line2);border-radius:999px;background:var(--bg);color:var(--dim);font-size:13px;text-decoration:none}.pill:hover{color:var(--text)}
.hero h1{margin:22px auto 18px;max-width:15em;font-size:clamp(34px,6.2vw,64px);line-height:1.04;letter-spacing:-.04em;font-weight:650}.hero p.lead{margin:0 auto;max-width:34em;color:var(--dim);font-size:18px}
.cta{display:flex;gap:12px;justify-content:center;flex-wrap:wrap;margin:32px 0 18px}.endpoint{display:inline-flex;align-items:center;gap:12px;padding:6px 6px 6px 14px;border:1px solid var(--line);border-radius:9px;background:var(--panel);font:13px var(--mono);color:var(--dim);max-width:100%}.endpoint code{overflow-wrap:anywhere;color:var(--text);text-align:left}
.facts{display:grid;grid-template-columns:repeat(4,1fr);margin-top:56px;border:1px solid var(--line);border-radius:12px;background:var(--panel);text-align:left}.fact{padding:20px 24px;min-width:0}.fact+.fact{border-left:1px solid var(--line)}.fact b{display:block;font-size:28px;line-height:1.15;letter-spacing:-.03em;font-weight:650}.fact span{color:var(--dim);font-size:13px}
.sh{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap;margin:80px 0 20px}.sh h2{margin:0;font-size:28px;letter-spacing:-.03em;font-weight:650;line-height:1.15}.sh p{margin:6px 0 0;color:var(--dim)}
.tools{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.search{position:relative;width:320px;max-width:100%}.search svg{position:absolute;left:12px;top:50%;width:16px;height:16px;transform:translateY(-50%);stroke:var(--faint);fill:none;stroke-width:2}.search kbd{position:absolute;right:10px;top:50%;transform:translateY(-50%);padding:0 6px;border:1px solid var(--line2);border-radius:5px;font:12px/18px var(--mono);color:var(--faint)}
input{width:100%;height:40px;padding:0 12px;border:1px solid var(--line2);border-radius:8px;background:var(--bg);color:var(--text);font:15px var(--mono)}.search input{padding-left:36px;padding-right:34px;font:14px system-ui,sans-serif}input::placeholder{color:var(--faint)}
.seg{display:inline-flex;border:1px solid var(--line2);border-radius:8px;overflow:hidden}.seg button{height:38px;padding:0 14px;border:0;background:transparent;color:var(--dim);font:inherit;font-size:14px;cursor:pointer}.seg button+button{border-left:1px solid var(--line2)}.seg button[aria-pressed=true]{background:var(--raise);color:var(--text)}
.tw{border:1px solid var(--line);border-radius:12px;background:var(--panel);overflow-x:auto}table{width:100%;border-collapse:collapse;min-width:520px}th{padding:12px 18px;border-bottom:1px solid var(--line);text-align:left;font:500 12px/1 var(--mono);letter-spacing:.07em;text-transform:uppercase;color:var(--faint);white-space:nowrap}th button{all:unset;cursor:pointer}th button:hover{color:var(--text)}th button:focus-visible{outline:2px solid var(--accent);outline-offset:3px}th[aria-sort=ascending] button::after{content:" ↑"}th[aria-sort=descending] button::after{content:" ↓"}
td{padding:13px 18px;border-top:1px solid var(--line);font-size:14px;white-space:nowrap}tbody tr:first-child td{border-top:0}tbody tr:hover td{background:var(--raise)}td code{font:14px var(--mono);white-space:normal;overflow-wrap:anywhere}td.n,th.n{text-align:right}td.n{font-family:var(--mono);color:var(--dim)}td.empty{padding:28px;text-align:center;color:var(--dim)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--ok);display:inline-block;flex:none}.dot.mid{background:var(--warn)}.dot.off{background:var(--bad)}.st{display:inline-flex;align-items:center;gap:8px;color:var(--dim)}
.badge{display:inline-block;padding:1px 9px;border:1px solid var(--line2);border-radius:999px;font:12px/1.7 var(--mono);color:var(--dim)}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 12px}.plan input{margin:0 0 14px}.plans{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px}.plan{display:flex;flex-direction:column;padding:26px;border:1px solid var(--line);border-radius:12px;background:var(--panel)}.plan.hot{border-color:var(--accent)}.plan h3{margin:0 0 4px;font-size:16px;font-weight:650}.plan .note{margin:0 0 18px;color:var(--dim);font-size:14px}
.price{margin:0 0 20px;font-size:38px;line-height:1;letter-spacing:-.04em;font-weight:650}.price small{font-size:14px;font-weight:400;letter-spacing:0;color:var(--dim)}.ticks{margin:0 0 24px;padding:0;list-style:none;flex:1;font-size:14px;color:var(--dim)}.ticks li{padding:5px 0 5px 24px;position:relative}.ticks li::before{content:"";position:absolute;left:4px;top:9px;width:5px;height:10px;border:solid var(--accent);border-width:0 2px 2px 0;transform:rotate(45deg)}
.qs{display:grid;grid-template-columns:5fr 7fr;gap:40px;align-items:start}.steps{margin:0;padding:0;list-style:none;counter-reset:s}.steps li{counter-increment:s;position:relative;padding:0 0 26px 48px}.steps li::before{content:counter(s);position:absolute;left:0;top:0;width:30px;height:30px;border:1px solid var(--line2);border-radius:50%;display:grid;place-items:center;font:13px var(--mono);color:var(--dim)}.steps b{display:block;font-weight:600}.steps span{color:var(--dim);font-size:14px}
.code{border:1px solid var(--line);border-radius:12px;background:var(--panel);overflow:hidden}.tabs{display:flex;align-items:center;gap:4px;padding:8px 8px 8px 12px;border-bottom:1px solid var(--line)}.tabs .sp{flex:1}.tabs button.t{height:30px;padding:0 12px;border:0;border-radius:6px;background:transparent;color:var(--dim);font:inherit;font-size:13px;cursor:pointer}.tabs button.t[aria-pressed=true]{background:var(--raise);color:var(--text)}
pre{margin:0;padding:18px 20px;overflow-x:auto;font:13px/1.7 var(--mono);color:var(--text)}
.panel{padding:24px;border:1px solid var(--line);border-radius:12px;background:var(--panel)}.panel>:last-child{margin-bottom:0}.panel h2{margin:0 0 6px;font-size:16px;font-weight:650}.panel p{margin:0 0 14px}.dim{color:var(--dim)}
.msg{margin:16px 0 0;padding:11px 16px;border:1px solid var(--line2);border-radius:8px;background:var(--panel);font-size:14px}.msg:empty{display:none}.msg.bad{border-color:var(--bad);color:var(--bad)}.msg.ok{border-color:var(--ok);color:var(--ok)}
.acc-head{display:flex;align-items:center;gap:12px;margin:48px 0 20px}.acc-head h1{margin:0;font-size:32px;letter-spacing:-.035em;font-weight:650}
.stats{display:grid;grid-template-columns:repeat(3,1fr);border:1px solid var(--line);border-radius:12px;background:var(--panel)}.stat{padding:20px 24px;min-width:0}.stat+.stat{border-left:1px solid var(--line)}.stat .k{margin-bottom:10px;font:12px/1 var(--mono);letter-spacing:.07em;text-transform:uppercase;color:var(--faint)}.stat .v{font-size:26px;line-height:1.15;letter-spacing:-.03em;font-weight:650}.stat .s{margin-top:6px;color:var(--dim);font-size:13px}
.bar{display:flex;gap:10px;align-items:center;margin-top:14px}.copyrow{margin:0 0 14px}.copyrow .l{margin-bottom:6px;color:var(--dim);font-size:13px}.copy{display:flex;align-items:center;gap:8px;padding:5px 5px 5px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg)}.copy code{flex:1;min-width:0;font:13px/1.5 var(--mono);overflow-wrap:anywhere}
.fresh{margin-top:20px;border-left:3px solid var(--accent)}
.chips{display:flex;flex-wrap:wrap;gap:6px}.chip{padding:1px 9px;border:1px solid var(--line);border-radius:999px;font:12px/1.7 var(--mono);color:var(--dim)}
.skel{height:14px;margin:14px 18px;border-radius:4px;background:var(--raise);animation:pulse 1.4s ease-in-out infinite}.skel.s{width:55%}@keyframes pulse{50%{opacity:.45}}
.in .guest-only,body:not(.in) .user-only{display:none!important}
.app{display:block}body.in .app{display:grid;grid-template-columns:216px minmax(0,1fr);gap:36px;align-items:start;padding-top:28px}
.side{position:sticky;top:76px;display:flex;flex-direction:column;gap:2px}.side .grp{margin:20px 10px 6px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--faint)}.side .grp:first-child{margin-top:0}
.side button{display:flex;align-items:center;gap:10px;width:100%;padding:9px 10px;border:0;border-radius:8px;background:none;color:var(--dim);font:inherit;font-size:14px;text-align:left;cursor:pointer}.side button:hover{background:var(--raise);color:var(--text)}.side button[aria-current=page]{background:var(--raise);color:var(--text);box-shadow:inset 2px 0 0 var(--accent)}
.side svg{width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
body.in [data-tab]:not(.on){display:none}body.in .main .sh{margin-top:36px}body.in .main .sh:first-child,body.in .main .acc-head{margin-top:0}body.in .qs{grid-template-columns:1fr}.quick{margin-top:20px}.quick .bar{margin-top:6px}
.plans{display:block}.endpoint{display:flex;width:max-content;margin:0 auto}.works{margin-top:26px!important}
.free{display:flex;align-items:center;justify-content:space-between;gap:20px;flex-wrap:wrap;margin:0 0 16px;padding:20px 24px;border:1px solid var(--line);border-radius:12px;background:var(--panel)}.free h3{margin:0 0 8px;font-size:16px;font-weight:650}.inl{display:flex;flex-wrap:wrap;gap:6px 18px;margin:0;padding:0;list-style:none;color:var(--dim);font-size:14px}.inl li::before{content:"";display:inline-block;width:6px;height:6px;margin-right:8px;border-radius:50%;background:var(--accent);vertical-align:middle}
.cfg{display:grid;grid-template-columns:1fr 360px;border:1px solid var(--line);border-radius:14px;background:var(--panel);overflow:hidden}.cfg-l{padding:28px 30px;min-width:0}.cfg-h{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:26px}.cfg-h h3{margin:0;font-size:19px;letter-spacing:-.02em;font-weight:650}
.seg.big button{height:42px;padding:0 20px;font-weight:600;position:relative}.seg.big .tag{margin-left:8px;padding:2px 7px;border-radius:999px;background:var(--accent);color:var(--bg);font:600 11px/1.4 var(--mono);font-style:normal;text-transform:uppercase;letter-spacing:.04em}
.cfg-main .big{margin:0 0 4px;font-size:clamp(34px,5vw,52px);line-height:1.05;letter-spacing:-.04em;font-weight:650}.cfg-main p{margin:0 0 18px}.cfg-main .dim{color:var(--dim)}.cfg-main .note{margin-top:18px;color:var(--faint);font-size:13px}
.cfg-main input[type=range]{width:100%;height:28px;margin:10px 0 0;accent-color:var(--accent);cursor:pointer;background:transparent}.scale{display:flex;justify-content:space-between;margin:0 0 18px;color:var(--faint);font:12px var(--mono)}
.stepper{display:flex;align-items:center;gap:16px;margin-bottom:6px}.stepper .btn{width:40px;height:40px;font-size:20px;padding:0}.stepper .big{min-width:2.4em;text-align:center;margin:0}
.ticks.big{font-size:16px;color:var(--text);margin:0 0 18px}.ticks.big li{padding:7px 0 7px 28px}.ticks.big li::before{top:12px}
.cfg-sum{display:flex;flex-direction:column;padding:28px 26px;border-left:1px solid var(--line);background:var(--raise)}.cfg-sum h3{margin:0 0 14px;font:500 12px/1 var(--mono);letter-spacing:.07em;text-transform:uppercase;color:var(--faint)}.cfg-sum .ticks{flex:0 0 auto;margin:0 0 20px;color:var(--text);font-size:15px}
.total{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:16px 0;border-top:1px solid var(--line2)}.total b{font-size:34px;letter-spacing:-.03em;font-weight:650}.cfg-sum .note{margin:0 0 16px;color:var(--dim);font-size:13px}.cfg-sum .btn{margin-top:auto}.fine{margin:12px 0 0;color:var(--faint);font-size:12px;text-align:center}
.hero::after{content:"";position:absolute;left:50%;top:-120px;width:760px;height:420px;transform:translateX(-50%);z-index:-1;background:radial-gradient(closest-side,color-mix(in srgb,var(--accent) 22%,transparent),transparent);pointer-events:none}
.works{display:flex;flex-wrap:wrap;justify-content:center;gap:8px 20px;margin:0 auto 34px;color:var(--faint);font-size:13px}.works span::before{content:"";display:inline-block;width:5px;height:5px;margin-right:8px;border-radius:50%;background:var(--accent);vertical-align:middle}
@media(max-width:520px){.seg.big{display:flex;width:100%}.seg.big button{flex:1;padding:0 6px}.seg.big .tag{display:none}}
@media(max-width:860px){.cfg{grid-template-columns:1fr}.cfg-sum{border-left:0;border-top:1px solid var(--line)}.cfg-l{padding:22px 18px}}
.foot{margin-top:96px;border-top:1px solid var(--line);padding:44px 0 56px}.fgrid{display:grid;grid-template-columns:2fr 1fr 1fr 1fr;gap:32px}.fgrid p{margin:10px 0 0;max-width:26em;color:var(--dim);font-size:14px}.fgrid h4{margin:0 0 12px;font:500 12px/1 var(--mono);letter-spacing:.07em;text-transform:uppercase;color:var(--faint)}.fgrid ul{margin:0;padding:0;list-style:none}.fgrid li{margin:0 0 8px;font-size:14px}.fgrid li a{color:var(--dim);text-decoration:none}.fgrid li a:hover{color:var(--text)}
.copyr{margin-top:36px;padding-top:20px;border-top:1px solid var(--line);color:var(--faint);font-size:13px}
dialog{width:min(440px,calc(100vw - 32px));padding:0;border:1px solid var(--line2);border-radius:14px;background:var(--panel);color:var(--text)}dialog::backdrop{background:rgba(0,0,0,.62)}.dlg{padding:26px}.dlg h2{margin:0 0 4px;font-size:20px;letter-spacing:-.02em}.dlg label{display:block;margin:18px 0 8px;font-size:14px;font-weight:600}.dlg .or{display:flex;align-items:center;gap:12px;margin:20px 0;color:var(--faint);font-size:13px}.dlg .or::before,.dlg .or::after{content:"";flex:1;border-top:1px solid var(--line)}.dlg{position:relative}.dlg .s{margin:12px 0 0;font-size:13px}.dlg form .btn{margin-top:14px}.dlg .x{position:absolute;top:14px;right:14px}
.page .panel+p{margin-top:16px}.doc{max-width:74ch}.doc h2,.doc h3,.doc h4{margin:24px 0 8px}.doc li{margin:4px 0}.doc p{margin:0 0 12px}.page{padding:56px 0 8px}.page h1{margin:0 0 24px;font-size:clamp(28px,4.4vw,40px);letter-spacing:-.035em;font-weight:650}
.state{display:flex;gap:18px;align-items:center}.state .icon{flex:none;width:44px;height:44px;border-radius:50%;border:3px solid var(--line);border-top-color:var(--accent);animation:spin 1s linear infinite}.state.ok .icon,.state.bad .icon{animation:none;display:grid;place-items:center;font-size:22px;font-weight:700}.state.ok .icon{border-color:var(--ok);color:var(--ok)}.state.ok .icon::before{content:"✓"}.state.bad .icon{border-color:var(--bad);color:var(--bad)}.state.bad .icon::before{content:"✕"}.state.wait .icon{animation:none;border-color:var(--warn)}@keyframes spin{to{transform:rotate(360deg)}}
@media(max-width:860px){body.in .app{grid-template-columns:1fr;gap:16px;padding-top:16px}.side{position:static;flex-direction:row;gap:4px;overflow-x:auto;padding-bottom:8px;border-bottom:1px solid var(--line)}.side .grp{display:none}.side button{width:auto;white-space:nowrap}.nav{display:none}header.top .wrap{justify-content:space-between}.facts,.stats{grid-template-columns:repeat(2,1fr)}.fact:nth-child(3),.stat:nth-child(3){border-left:0}.fact:nth-child(n+3){border-top:1px solid var(--line)}.stat:nth-child(3){border-top:1px solid var(--line)}.qs{grid-template-columns:1fr;gap:28px}.fgrid{grid-template-columns:1fr 1fr}.col-tier,.col-tps{display:none}table{min-width:0}td,th{padding-left:12px;padding-right:12px}td{white-space:normal}}
@media(max-width:520px){.wrap{padding:0 16px}.hero{padding-top:52px}.fact{padding:16px}.fact b{font-size:24px}.stats{grid-template-columns:1fr}.stat+.stat{border-left:0;border-top:1px solid var(--line)}.actions .btn.ghost{display:none}.sh{margin-top:56px}.fgrid{grid-template-columns:1fr}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}.skel,.state .icon{animation:none}}`;

const JS = String.raw`(()=>{
const $=(id)=>document.getElementById(id);
const el=(tag,attrs,...kids)=>{const e=document.createElement(tag);for(const [k,v] of Object.entries(attrs||{})){if(k==='class')e.className=v;else if(k.startsWith('on'))e[k]=v;else e.setAttribute(k,v)}e.append(...kids.filter((x)=>x!==null&&x!==undefined));return e};
const say=(text,cls)=>{for(const id of ['msg','dmsg','gmsg']){$(id).textContent='';$(id).className='msg'}const m=$($('gh').open?'gmsg':$('auth').open?'dmsg':'msg');m.textContent=text||'';m.className='msg '+(cls||'');m.setAttribute('role',cls==='bad'?'alert':'status')};
const call=async(path,body)=>{const r=await fetch(path,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||('Ошибка '+r.status));return d};
const fmt=(n)=>new Intl.NumberFormat('ru-RU').format(n);
const date=(ms)=>new Date(ms).toLocaleDateString('ru-RU');
const copy=(text,button)=>navigator.clipboard.writeText(text).then(()=>{const old=button.textContent;button.textContent='Скопировано';setTimeout(()=>{button.textContent=old},1500)},()=>{button.textContent='Выдели вручную'});
let key=sessionStorage.getItem('key')||'';
{const r=new URLSearchParams(location.search).get('ref');if(/^-?\d{1,15}$/.test(r||''))localStorage.setItem('ref',r)}
const busy=async(button,job)=>{button.disabled=true;try{await job()}catch(e){say(e.message,'bad')}finally{button.disabled=false}};
const copyBtn=(text)=>{const b=el('button',{type:'button','class':'btn ghost sm'},'Копировать');b.onclick=()=>copy(text,b);return b};
const copyRow=(label,text)=>el('div',{'class':'copyrow'},el('div',{'class':'l'},label),el('div',{'class':'copy'},el('code',{},text),copyBtn(text)));
const stat=(k,v,s)=>el('div',{'class':'stat'},el('div',{'class':'k'},k),el('div',{'class':'v'},v),s?el('div',{'class':'s'},s):null);
const showFresh=(title)=>{const f=$('fresh');f.textContent='';f.append(el('div',{'class':'panel fresh'},el('h2',{},title),el('p',{'class':'dim'},'Ключ показывается один раз: сохрани его в менеджере паролей.'),copyRow('API-ключ',key)))};
const openAuth=()=>{say('');$('auth').showModal();$('key').focus()};
let info=null,rows=[];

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
const hex=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),(b)=>b.toString(16).padStart(2,'0')).join('');
let sess=localStorage.getItem('ghs');if(!sess){sess=hex();localStorage.setItem('ghs',sess)}
const openGh=()=>{if(info&&info.github){const r=localStorage.getItem('ref');location.href='auth/github'+(r?'?ref='+r:'');return}if($('auth').open)$('auth').close();say('');$('glogin').value=localStorage.getItem('ghl')||'';$('gh').showModal();$('glogin').focus()};
async function signup(){
  const login=$('glogin').value.trim();localStorage.setItem('ghl',login);
  say('Проверяю GitHub…');
  const {c,nonce}=await pow();
  const r=await call('api/signup',{c,nonce,login,s:sess});
  if(!r.key){const g=$('gcodev');g.textContent='';g.append(el('code',{},r.code),copyBtn(r.code));$('gcode').hidden=false;say('В Bio аккаунта '+r.login+' пока нет кода. Впиши и нажми ещё раз.');return}
  key=r.key;sessionStorage.setItem('key',key);
  $('gh').close();
  showFresh('Твой ключ готов');
  await show(true);
}
const TABS=['overview','models','key','pay','profile','invite','tiers'];
function go(name){if(!TABS.includes(name))name='overview';for(const x of document.querySelectorAll('[data-tab]'))x.classList.toggle('on',x.dataset.tab===name);for(const b of document.querySelectorAll('#side button'))b.setAttribute('aria-current',b.dataset.go===name?'page':'false');return name}
const goBtn=(text,name)=>{const b=el('button',{type:'button','class':'btn ghost sm'},text);b.onclick=()=>{go(name);history.replaceState(null,'','#'+name);scrollTo(0,0)};return b};
function logout(){call('api/logout',{}).catch(()=>{});sessionStorage.removeItem('key');key='';$('key').value='';$('fresh').textContent='';document.body.classList.remove('in');say('');scrollTo(0,0)}
async function show(keepFresh,quiet){
  if(!quiet)say('Проверяю…');
  try{
    const a=await call('api/account',{key});
    if(key)sessionStorage.setItem('key',key);say('');
    if($('auth').open)$('auth').close();
    document.body.classList.add('in');if(!keepFresh)$('fresh').textContent='';
    go(location.hash.slice(1)||document.querySelector('#side [aria-current=page]')?.dataset.go);
    $('tierbadge').textContent='Тир '+a.tier+' · '+a.tierName;
    const acc=$('acc');acc.textContent='';
    acc.append(el('div',{'class':'stats'},
      stat('Токены',a.unlimited?'без лимита':fmt(a.balance),a.unlimited?(a.paidUntil?'до '+date(a.paidUntil):''):(a.weeklyNext?'пополнение '+date(a.weeklyNext):'')),
      stat('Сегодня (UTC)',fmt(a.tokensToday),'токенов потрачено'),
      stat('Запросы',fmt(a.requestsToday),a.slots?'докуплено одновременных: '+a.slots:'сегодня')));
    if(a.checkin){const bar=el('div',{'class':'bar'});const b=el('button',{type:'button','class':'btn'},a.checkin.available?'Чекин: +'+fmt(a.checkin.tokens)+' токенов':'Чекин сегодня получен');b.disabled=!a.checkin.available;b.onclick=()=>busy(b,async()=>{const r=await call('api/checkin',{key});say('+'+fmt(r.tokens)+' токенов','ok');await show(true)});bar.append(b);acc.append(bar)}
    const quick=$('quick');quick.textContent='';quick.append(el('h2',{},'Подключение'),copyRow('API base URL',a.connect.url),el('div',{'class':'bar'},goBtn('Ключ и пример','key'),goBtn('Модели','models'),goBtn('Оплата','pay')));
    const con=$('connect');con.textContent='';
    con.append(copyRow('Адрес (OpenAI Responses API, как в Codex CLI)',a.connect.url),copyRow('Модель',a.connect.model));
    if(a.connect.models.length)con.append(el('p',{'class':'dim'},'Ещё на твоём тире: '+a.connect.models.join(', ')));
    if(a.premium.models.length)con.append(el('p',{'class':'dim'},a.premium.open?'Премиум-модели: '+a.premium.models.join(', '):'Премиум-модели откроются с платной подпиской: '+a.premium.models.join(', ')));
    const rot=el('button',{type:'button','class':'btn ghost sm'},'Выпустить новый ключ');
    rot.onclick=()=>{if(!confirm('Старый ключ перестанет работать. Выпустить новый?'))return;busy(rot,async()=>{const r=await call('api/rotate',{key});key=r.key;sessionStorage.setItem('key',key);showFresh('Новый ключ');say('')})};
    con.append(rot);
    const box=$('products');box.textContent='';builder(box,a.pricing,a.premium);
    drawLinks(a);
    if(!quiet)scrollTo(0,0);
  }catch(e){if(!quiet)say(e.message,'bad');sessionStorage.removeItem('key');key=''}
}
function builder(host,pr,premium){
  const room=Math.max(0,pr.slotMax-pr.owned),step=Math.round(pr.stepBillions*1000),top=Math.round(pr.unlimitedBillions*1000);
  const list=Array.isArray(premium)?premium:(premium&&premium.models)||[];
  const ultraSlots=Math.min(pr.ultraSlots,room);
  const st={mode:'ultra',m:top,n:Math.min(1,room),rub:0,sep:0};
  const pay=(btn,order)=>{btn.onclick=()=>{if(!key)return openAuth();if(!pr.pay){say('Оплата в рублях скоро появится.','bad');return}busy(btn,async()=>{say('Создаю счёт…');const o=await call('api/order',Object.assign({key},order()));location.href=o.url})}};
  const pl=(n)=>n%10===1&&n%100!==11?'запрос':(n%10>=2&&n%10<=4&&(n%100<10||n%100>=20))?'запроса':'запросов';
  const bil=(m)=>(m/1000).toString().replace('.',',');
  const tabs=[['ultra','Ультра','выгодно'],['tokens','Токены',''],['slot','Запросы','']];
  const seg=el('div',{'class':'seg big',role:'group','aria-label':'Что купить'});
  const main=el('div',{'class':'cfg-main'}),sum=el('aside',{'class':'cfg-sum','aria-live':'polite'});
  const buy=el('button',{type:'button','class':'btn lg wide'});
  pay(buy,()=>st.mode==='ultra'?{product:'ultra'}:st.mode==='tokens'?{product:'tokens',qty:st.m}:{product:'slot',qty:st.n});
  let seq=0,timer=0;
  const quote=(n,done)=>{clearTimeout(timer);const mine=++seq;timer=setTimeout(async()=>{try{const r=await call('api/quote?slots='+n+'&owned='+pr.owned);if(mine===seq)done(r.rub||0)}catch{if(mine===seq)done(0)}},150)};
  const tokenRub=(m)=>Math.round(pr.packRub*m/top);
  function summary(lines,total,note,ok){
    sum.textContent='';
    sum.append(el('h3',{},'Ваш заказ'),el('ul',{'class':'ticks'},...lines.map((x)=>el('li',{},x))));
    sum.append(el('div',{'class':'total'},el('span',{'class':'dim'},'К оплате'),el('b',{},ok&&total?fmt(total)+' ₽':'—')));
    if(note)sum.append(el('p',{'class':'note'},note));
    buy.textContent=key?(ok&&total?'Оплатить '+fmt(total)+' ₽':'Оплатить'):'Войти и оплатить';buy.disabled=Boolean(key)&&!(ok&&total);
    sum.append(buy,el('p',{'class':'fine'},pr.pay?'Оплата в рублях, ключ работает сразу после платежа.':'Оплата в рублях скоро появится.'));
  }
  function drawTokens(){
    const full=st.m>=top,rub=tokenRub(st.m);
    const rng=el('input',{type:'range',min:step,max:top,step:step,value:st.m,'aria-label':'Токенов, миллиардов'});
    rng.oninput=()=>{st.m=Number(rng.value);paint()};
    const chips=el('div',{'class':'chips'},...[1,2,3,pr.unlimitedBillions].map((v)=>{const c=el('button',{type:'button','class':'btn ghost sm'},v===pr.unlimitedBillions?'Безлимит':v+' млрд');c.onclick=()=>{st.m=Math.round(v*1000);paint()};return c}));
    main.append(el('div',{'class':'big'},full?'Безлимит':bil(st.m)+' млрд'),el('p',{'class':'dim'},full?'Без лимита токенов на '+pr.days+' дней и до 5 запросов одновременно.':'Токены на баланс, без срока действия.'),rng,el('div',{'class':'scale'},el('span',{},bil(step)+' млрд'),el('span',{},'безлимит')),chips,
      el('p',{'class':'note'},'Цена растёт линейно: '+fmt(Math.round(pr.packRub/pr.unlimitedBillions))+' ₽ за млрд, а '+pr.unlimitedBillions+' млрд — это уже безлимит.'));
    summary(full?['Безлимит токенов на '+pr.days+' дн.','До 5 запросов одновременно']:[bil(st.m)+' млрд токенов на баланс','Без срока действия'],rub,full?'Безлимит — самый выгодный вариант.':'',true);
  }
  function drawSlots(){
    if(room<1){main.append(el('div',{'class':'big'},'Максимум'),el('p',{'class':'dim'},'Запросов одновременно уже '+pr.slotMax+': больше добавить нельзя.'));summary(['Запросов уже максимум'],0,'',false);return}
    const rng=el('input',{type:'range',min:1,max:room,step:1,value:st.n,'aria-label':'Сколько запросов добавить'});
    const out=el('div',{'class':'big'},'+'+st.n),avg=el('p',{'class':'dim'},'');
    const set=(n)=>{st.n=Math.min(room,Math.max(1,n));rng.value=st.n;out.textContent='+'+st.n;ask()};
    const minus=el('button',{type:'button','class':'btn ghost sm','aria-label':'Меньше'},'−'),plus=el('button',{type:'button','class':'btn ghost sm','aria-label':'Больше'},'+');
    minus.onclick=()=>set(st.n-1);plus.onclick=()=>set(st.n+1);rng.oninput=()=>set(Number(rng.value));
    const ask=()=>{summary(['+'+st.n+' '+pl(st.n)+' одновременно','На '+pr.days+' дн.'],0,'Считаю цену…',false);quote(st.n,(rub)=>{avg.textContent=rub?'В среднем '+fmt(Math.round(rub/st.n))+' ₽ за один запрос.':'';summary(['+'+st.n+' '+pl(st.n)+' одновременно','На '+pr.days+' дн.'],rub,'Чем больше берёшь, тем дешевле каждый следующий'+(pr.owned?'. Уже добавлено: '+pr.owned+' из '+pr.slotMax+'.':'. Первый — '+fmt(pr.firstSlot)+' ₽.'),true)})};
    main.append(el('div',{'class':'stepper'},minus,out,plus),avg,rng,el('div',{'class':'scale'},el('span',{},'1'),el('span',{},String(room))),el('p',{'class':'note'},'Для суб-агентов и параллельных задач: столько запросов твой ключ может выполнять одновременно.'));
    ask();
  }
  function drawUltra(){
    const feats=['Безлимит токенов на '+pr.days+' дн.','+'+ultraSlots+' '+pl(ultraSlots)+' одновременно','Премиум-модели'+(pr.premiumDaily?' до '+fmt(Math.round(pr.premiumDaily/1e6))+' млн токенов в день на модель':'')];
    main.append(el('div',{'class':'big'},fmt(pr.ultraRub)+' ₽'),el('p',{'class':'dim'},'Всё сразу на '+pr.days+' дней: дешевле, чем по отдельности.'),el('ul',{'class':'ticks big'},...feats.map((x)=>el('li',{},x))),
      list.length?el('div',{'class':'chips'},...list.map((x)=>el('span',{'class':'chip'},x))):'');
    const note=el('p',{'class':'note'},'');main.append(note);
    const draw=()=>{summary(feats,pr.ultraRub,ultraSlots<1?'Запросов уже максимум ('+pr.slotMax+'): Ультра не докупить.':'',ultraSlots>=1)};
    draw();
    if(ultraSlots>=1)quote(ultraSlots,(rub)=>{const sep=tokenRub(top)+rub;if(sep>pr.ultraRub)note.textContent='Отдельно безлимит и '+ultraSlots+' '+pl(ultraSlots)+' стоили бы '+fmt(sep)+' ₽: экономия '+fmt(sep-pr.ultraRub)+' ₽.'});
  }
  function paint(){main.textContent='';for(const b of seg.children)b.setAttribute('aria-pressed',String(b.dataset.m===st.mode));({ultra:drawUltra,tokens:drawTokens,slot:drawSlots})[st.mode]()}
  for(const [m,t,tag] of tabs){const b=el('button',{type:'button','data-m':m,'aria-pressed':'false'},t,tag?el('i',{'class':'tag'},tag):'');b.onclick=()=>{st.mode=m;paint()};seg.append(b)}
  host.append(el('div',{'class':'cfg'},el('div',{'class':'cfg-l'},el('div',{'class':'cfg-h'},el('h3',{},'Собери свой тариф'),seg),main),sum));
  paint();
}
function drawLinks(a){
  const box=$('links');box.textContent='';
  const row=(label,body)=>el('div',{'class':'copyrow'},el('div',{'class':'l'},label),body);
  box.append(row('GitHub',a.github?el('span',{},'✓ '+a.github):a.githubLink?(()=>{const b=el('button',{type:'button','class':'btn ghost sm'},'Привязать GitHub');b.onclick=()=>busy(b,async()=>{const r=await call('api/link-github',{key});location.href='auth/github?link='+r.token});return b})():el('span',{'class':'dim'},'не привязан')));
  if(a.web){
    const b=el('button',{type:'button','class':'btn ghost sm'},'Привязать Telegram');const out=el('div',{});
    b.onclick=()=>busy(b,async()=>{const r=await call('api/link-telegram',{key});out.textContent='';
      out.append(el('p',{'class':'dim'},'Открой ссылку в Telegram и нажми Start (код живёт 10 минут). Бот объединит аккаунты: баланс сложится, ключ останется ключом бота.'));
      if(r.url){const go=el('a',{'class':'btn sm',href:r.url,target:'_blank',rel:'noopener'},'Открыть в Telegram');out.append(go)}
      out.append(copyRow('Или отправь боту команду','/link '+r.code))});
    box.append(row('Telegram',el('div',{},b,out)));
  }else box.append(row('Telegram',el('span',{},'✓ привязан')));
  const sec=$('refsec');sec.textContent='';
  const r=a.ref;if(!r)return;
  sec.append(el('div',{'class':'sh'},el('div',{},el('h2',{},'Пригласи друга'),el('p',{},'Когда друг получит ключ, сделает запрос к модели и пробудет '+r.hours+' ч: тебе +'+fmt(r.inviter)+' токенов, ему +'+fmt(r.friend)+' (до '+r.max+' друзей).'+(r.tiers&&r.tiers.length?' Друзья ещё и поднимают тир досрочно: '+r.tiers.map((x)=>x.friends+' → тир '+x.tier).join(', ')+'; выше тира '+r.tierMax+' только токены.':'')))));
  const p=el('div',{'class':'panel'});
  if(r.site)p.append(copyRow('Ссылка для друга (сайт)',r.site));
  if(r.telegram)p.append(copyRow('Ссылка в Telegram',r.telegram));
  p.append(el('p',{'class':'dim'},'Приглашено: '+r.invited+' · засчитано: '+r.counted+' · ждут условий: '+r.pending));
  const c=r.contest;
  if(c){p.append(el('h3',{},'Рефконкурс до '+date(c.to)),el('p',{'class':'dim'},'Призы: '+c.prizes.join(' · ')+(c.place?'. Ты на '+c.place+' месте.':'')));
    if(c.top.length){const ol=el('ol',{'class':'steps'});for(const t of c.top)ol.append(el('li',{},el('b',{},t.name),el('span',{},' — '+t.n)));p.append(ol)}}
  sec.append(p);
}

// ---- the model table ----------------------------------------------------------------------------------------------
const sort={key:'model',dir:1};let q='',f='up';
const kind=(r)=>r.ok?(r.alive>0&&r.alive===r.unsure?'mid':''):'off';
const label={'':'работает',mid:'только кодинг-клиенты',off:'не отвечает'};
const val=(r,k)=>k==='model'?r.model:k==='tier'?(r.tier||99):k==='ms'?(r.ok?r.ms:1e9):k==='tps'?(r.tps||-1):k==='up'?(r.uptime??-1):(r.ok?0:1);
function drawModels(){
  const list=rows.filter((r)=>(!q||r.model.toLowerCase().includes(q))&&(f==='all'||(f==='up'?(r.ok||!rows.some((x)=>x.ok)):!r.ok)));
  list.sort((a,b)=>{const x=val(a,sort.key),y=val(b,sort.key);return (x<y?-1:x>y?1:0)*sort.dir});
  const body=$('mbody');body.textContent='';
  if(!list.length)body.append(el('tr',{},el('td',{'class':'empty',colspan:'6'},rows.length?'Ничего не найдено':'Данных пока нет.')));
  for(const r of list){const k=kind(r);body.append(el('tr',{},
    el('td',{},el('code',{},r.model)),
    el('td',{'class':'col-tier'},r.tier?el('span',{'class':'badge'},'тир '+r.tier+'+'):'—'),
    el('td',{'class':'n'},r.ok?r.ms+' мс':'—'),
    el('td',{'class':'n col-tps'},r.ok&&r.tps?r.tps+' tps':'—'),
    el('td',{'class':'n col-up'},r.uptime==null?'—':r.uptime+'%'),
    el('td',{},el('span',{'class':'st'},el('span',{'class':'dot '+k}),label[k]))))}
  for(const th of document.querySelectorAll('th[data-k]'))th.setAttribute('aria-sort',th.dataset.k===sort.key?(sort.dir>0?'ascending':'descending'):'none');
}
function drawFacts(st){
  const up=rows.filter((r)=>r.ok),ms=up.filter((r)=>r.ms>0).map((r)=>r.ms);
  const sm=[...ms].sort((a,b)=>a-b),avg=sm.length?sm[Math.floor(sm.length/2)]:0;
  $('f-models').textContent=rows.length||'—';$('f-up').textContent=rows.length?up.length:'—';$('f-ms').textContent=avg?(avg<1000?avg+' мс':(avg/1000).toFixed(1).replace('.',',')+' с'):'—';
  $('f-ago').textContent=st&&st.at?'проверено '+Math.max(0,Math.round((Date.now()-st.at)/60000))+' мин назад':'';
  const pill=$('pill');pill.textContent='';
  if(rows.length)pill.append(el('span',{'class':'dot '+(up.length===rows.length?'':up.length?'mid':'off')}),'Работает '+up.length+' из '+rows.length+' моделей');
  else pill.append('Статус моделей');
}
const recheck=$('recheck');
recheck.onclick=async()=>{
  const idle='Проверить сейчас',ago=$('f-ago'),was=rows.length?await call('api/status').then((s)=>s.at,()=>0):0;
  recheck.disabled=true;recheck.textContent='Проверяю…';ago.textContent='идёт проверка, до пары минут';
  let answer=await call('api/status/check',{}).catch((e)=>({error:e.message}));
  if(answer.error||answer.wait){ago.textContent=answer.error||'проверено только что, ещё раз можно через '+answer.wait+' с';recheck.disabled=false;recheck.textContent=idle;return}
  let done=false;
  for(let i=0;i<120&&!done;i++){
    await new Promise((r)=>setTimeout(r,3000));
    const st=await call('api/status').catch(()=>null);
    if(st&&(st.at>was||st.scanning===false)){rows=st.rows||[];drawFacts(st);drawModels();done=true;if(st.at<=was)ago.textContent='проверка не удалась, попробуй позже'}
  }
  if(!done)ago.textContent='проверка идёт дольше обычного, обнови страницу чуть позже';
  recheck.disabled=false;recheck.textContent=idle;
};
$('q').oninput=(e)=>{q=e.target.value.trim().toLowerCase();drawModels()};
document.addEventListener('keydown',(e)=>{if(e.key==='/'&&!/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)&&!$('auth').open){e.preventDefault();$('q').focus()}});
for(const b of document.querySelectorAll('#models .seg button'))b.onclick=()=>{f=b.dataset.f;for(const x of document.querySelectorAll('#models .seg button'))x.setAttribute('aria-pressed',String(x===b));drawModels()};
for(const th of document.querySelectorAll('th[data-k]'))th.querySelector('button').onclick=()=>{const k=th.dataset.k;if(sort.key===k)sort.dir=-sort.dir;else{sort.key=k;sort.dir=1}drawModels()};

// ---- the public part: plans, tiers, quick start ---------------------------------------------------------------------
function drawInfo(){
  const tiers=info.tiers||[],first=tiers[0];
  const plans=$('plans');plans.textContent='';
  const start=['Вход через GitHub, без Telegram и карты'];
  if(first){if(first.grant)start.push(fmt(first.grant)+' токенов сразу');if(first.checkin)start.push(fmt(first.checkin)+' токенов в день за чекин');start.push('запросов одновременно: '+first.concurrent)}
  const go=el('button',{type:'button','class':'btn'},info.github?'Войти через GitHub':'Получить ключ');go.onclick=openGh;
  plans.append(el('div',{'class':'free'},el('div',{},el('h3',{},'Начать бесплатно'),el('ul',{'class':'inl'},...start.map((x)=>el('li',{},x)))),go));
  builder(plans,info.pricing,info.premium);
  const t=$('tl');t.textContent='';
  for(const x of tiers){const parts=[];if(x.grant)parts.push(fmt(x.grant)+' сразу');if(x.checkin)parts.push(fmt(x.checkin)+' в день за чекин');if(x.weekly)parts.push(fmt(x.weekly)+' в неделю');if(x.unlimited)parts.push('без лимита токенов');
    t.append(el('tr',{},el('td',{},el('b',{},x.tier+' · '+x.name)),el('td',{},el('div',{'class':'chips'},...parts.map((p)=>el('span',{'class':'chip'},p)))),el('td',{'class':'n col-tps'},String(x.concurrent))))}
  $('f-tiers').textContent=tiers.length;
  const url=info.url||'',model=info.model||'model';
  $('endpoint').textContent='';$('endpoint').append(el('code',{},url),copyBtn(url));
  const curl=['curl '+url+'/responses \\','  -H "Authorization: Bearer ck_…" \\','  -H "Content-Type: application/json" \\',"  -d '{\"model\":\""+model+"\",\"input\":\"Привет\"}'"].join('\n');
  const py=['from openai import OpenAI','','client = OpenAI(base_url="'+url+'", api_key="ck_…")','r = client.responses.create(model="'+model+'", input="Привет")','print(r.output_text)'].join('\n');
  const samples={curl,py};let cur='curl';const pre=$('sample');const cp=$('copysample');
  const draw=()=>{pre.textContent=samples[cur];for(const b of document.querySelectorAll('.tabs .t'))b.setAttribute('aria-pressed',String(b.dataset.s===cur))};
  for(const b of document.querySelectorAll('.tabs .t'))b.onclick=()=>{cur=b.dataset.s;draw()};
  cp.onclick=()=>copy(samples[cur],cp);draw();
}

$('form').onsubmit=(e)=>{e.preventDefault();key=$('key').value.trim();busy($('go'),()=>show(false))};
$('dnew').onclick=openGh;
$('gform').onsubmit=(e)=>{e.preventDefault();busy($('gsend'),signup)};
$('gh').onclick=(e)=>{if(e.target===$('gh'))$('gh').close()};
$('gclose').onclick=()=>$('gh').close();
$('auth').onclick=(e)=>{if(e.target===$('auth'))$('auth').close()};
$('xclose').onclick=()=>$('auth').close();
for(const id of ['b-login','h-login'])$(id).onclick=openAuth;
for(const id of ['b-new','h-new'])$(id).onclick=openGh;
$('b-out').onclick=logout;
for(const b of document.querySelectorAll('#side button'))b.onclick=()=>{go(b.dataset.go);history.replaceState(null,'','#'+b.dataset.go);scrollTo(0,0)};
addEventListener('hashchange',()=>{const h=location.hash.slice(1);if(document.body.classList.contains('in')&&TABS.includes(h)){go(h);scrollTo(0,0)}});
go(TABS.includes(location.hash.slice(1))?location.hash.slice(1):'overview');

const ticket=/^#gh=([0-9a-f]{32})$/.exec(location.hash);
if(ticket){
  history.replaceState(null,'',location.pathname+location.search);
  say('Проверяю вход через GitHub…');
  call('api/github-ticket',{t:ticket[1]}).then(async(r)=>{key=r.key||'';if(key){sessionStorage.setItem('key',key);showFresh('Твой ключ готов')}await show(true);if(r.notice)say(r.notice,'ok')}).catch((e)=>say(e.message,'bad'));
}
(async()=>{
  info=await call('api/info').catch(()=>null);
  if(info&&info.github)for(const id of ['b-new','h-new','dnew'])$(id).textContent='Войти через GitHub';
  if(info)drawInfo();
  const st=await call('api/status').catch(()=>null);
  rows=st&&st.rows?st.rows:[];
  drawFacts(st);drawModels();
  if(key&&!ticket){$('key').value=key;show(false)}else if(!ticket)show(false,true)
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
const SEARCH = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';

const shell = (bot, { title, body, script, home = false }) => {
    const name = esc(bot.title());
    const bots = [bot.names.main, bot.names.reserve].filter(Boolean).map((u) => `<li><a href="https://t.me/${esc(u)}">@${esc(u)}</a></li>`).join('');
    const nav = '<nav class="nav" aria-label="Разделы"><a href="./#models">Модели</a><a class="guest-only" href="./#pricing">Цены</a><a class="guest-only" href="./#start">Подключение</a></nav>';
    const actions = home
        ? '<div class="actions guest-only"><button class="btn ghost" id="b-login" type="button">Войти</button><button class="btn" id="b-new" type="button">Получить ключ</button></div><div class="actions user-only"><span class="badge" id="tierbadge"></span><button class="btn ghost" id="b-out" type="button">Выйти</button></div>'
        : '<div class="actions"><a class="btn ghost" href="./">На главную</a></div>';
    const dialog = home ? `<dialog id="auth"><div class="dlg"><button class="btn ghost sm x" id="xclose" type="button" aria-label="Закрыть"><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" fill="none"/></svg></button><h2>Вход по ключу</h2><p class="dim">Ключ нужен только чтобы найти твой аккаунт.</p><form id="form"><label for="key">API-ключ</label><input id="key" autocomplete="off" spellcheck="false" placeholder="ck_…" required><p id="dmsg" class="msg" role="status"></p><button class="btn wide" id="go" type="submit">Войти</button></form><div class="or">или</div><button class="btn ghost wide" id="dnew" type="button">Получить пробный ключ</button><p class="dim s">Нужен аккаунт GitHub старше года: так ключи не плодятся без конца. Telegram не нужен.</p></div></dialog>
<dialog id="gh"><div class="dlg"><button class="btn ghost sm x" id="gclose" type="button" aria-label="Закрыть"><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" fill="none"/></svg></button><h2>Ключ по GitHub</h2><p class="dim">Нужен личный аккаунт GitHub старше года. Один аккаунт — один ключ.</p><form id="gform"><label for="glogin">Логин GitHub</label><input id="glogin" autocomplete="off" spellcheck="false" placeholder="octocat" required><div id="gcode" class="gcode" hidden><p class="dim">В GitHub открой Settings → Public profile и впиши этот код в Bio (потом его можно убрать), затем нажми кнопку ещё раз.</p><div class="copy" id="gcodev"></div></div><p id="gmsg" class="msg" role="status"></p><button class="btn wide" id="gsend" type="submit">Получить ключ</button></form></div></dialog>` : '';
    return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><meta name="theme-color" content="#09090b"><meta name="description" content="Единый API для языковых моделей: один ключ, один адрес, OpenAI-совместимый протокол."><title>${esc(title)}</title><link rel="icon" href="${ICON}"><link rel="stylesheet" href="style.css"></head><body>
<header class="top"><div class="wrap"><a class="brand" href="./">${MARK}${name}</a>${nav}${actions}</div></header>
<div class="wrap"><p id="msg" class="msg" role="status" aria-live="polite"></p></div>
${body}
<footer class="foot"><div class="wrap"><div class="fgrid"><div><a class="brand" href="./">${MARK}${name}</a><p>Единый API к языковым моделям: один ключ и один адрес.</p></div><div><h4>Сервис</h4><ul><li><a href="./#models">Модели</a></li><li><a href="./#pricing">Цены</a></li><li><a href="./#start">Подключение</a></li></ul></div><div><h4>Документы</h4><ul><li><a href="terms.html">Условия</a></li><li><a href="privacy.html">Конфиденциальность и данные</a></li></ul></div><div><h4>Telegram</h4><ul>${bots || '<li class="dim">скоро</li>'}</ul></div></div><div class="copyr">© ${new Date().getFullYear()} ${name}</div></div></footer>
${dialog}${script ? `<script src="${script}"></script>` : ''}</body></html>`;
};

const page = (bot, title, content, script) => shell(bot, { title: `${title} · ${bot.title()}`, script, body: `<div class="wrap"><div class="page"><h1>${esc(title)}</h1>${content}</div></div>` });

export function pages(bot) {
    const home = `<div class="guest-only"><section class="hero"><div class="wrap hero-in">
<a class="pill" id="pill" href="#models">Статус моделей</a>
<h1>Один API для языковых моделей</h1>
<p class="lead">Один ключ и один адрес к GPT, Claude, DeepSeek, Gemini и другим. Бесплатный старт без карты, автоповтор при сбоях апстрима, длинные сессии для вайбкодинга.</p>
<div class="cta"><button class="btn lg" id="h-new" type="button">Получить ключ</button><button class="btn ghost lg" id="h-login" type="button">У меня есть ключ</button></div>
<div class="endpoint" id="endpoint"><code>…</code></div>
<div class="works" style="margin-top:22px"><span>Codex CLI</span><span>opencode</span><span>Claude Code</span><span>Cline</span><span>Cursor</span><span>любой OpenAI-клиент</span></div>
<div class="facts"><div class="fact"><b id="f-models">—</b><span>моделей в списке</span></div><div class="fact"><b id="f-up">—</b><span>работают сейчас</span></div><div class="fact"><b id="f-ms">—</b><span>типичный ответ</span></div><div class="fact"><b id="f-tiers">—</b><span>уровней доступа</span></div></div>
</div></section></div>
<div class="wrap"><div class="app">
<aside class="side user-only" id="side" aria-label="Кабинет"><p class="grp">Рабочая область</p><button type="button" data-go="overview"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>Обзор</button><button type="button" data-go="models"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 8 4v10l-8 4-8-4V7z"/><path d="m4 7 8 4 8-4M12 11v10"/></svg>Модели</button><button type="button" data-go="key"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="m11 12 8-8m-3 3 3 3"/></svg>Подключение</button><p class="grp">Аккаунт</p><button type="button" data-go="pay"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18M16 14h2"/></svg>Оплата</button><button type="button" data-go="profile"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/></svg>Профиль</button><button type="button" data-go="invite"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.5"/><path d="M2 20c0-3.5 3-5.5 7-5.5s7 2 7 5.5M17 5a3.5 3.5 0 0 1 0 7M18 15c2.5.7 4 2.3 4 5"/></svg>Рефералы</button><p class="grp">Инструменты</p><button type="button" data-go="tiers"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5zM3 13l9 5 9-5"/></svg>Тиры</button></aside>
<div class="main">
<div class="user-only"><div id="fresh"></div></div>
<div class="user-only" data-tab="overview"><div class="acc-head"><h1>Обзор</h1></div><section id="acc"></section><div class="panel quick" id="quick"></div></div>
<div class="user-only" data-tab="key"><div class="sh"><div><h2>Подключение</h2><p>Адрес и модель для твоего клиента.</p></div></div><div class="panel" id="connect"></div></div>
<div class="user-only" data-tab="profile"><div class="sh"><div><h2>Сайт и Telegram</h2><p>Один аккаунт на сайте и в боте: общие баланс и чекин.</p></div></div><div class="panel" id="links"></div></div>
<div class="user-only" data-tab="invite" id="refsec"></div>
<div class="user-only" data-tab="pay"><div class="sh"><div><h2>Оплата</h2><p>Токены, безлимит и дополнительные запросы за рубли.</p></div></div><div class="plans" id="products"></div></div>
<section id="models" data-tab="models"><div class="sh"><div><h2>Модели</h2><p>Живой статус, <span id="f-ago">проверяем…</span>. Аптайм — доля успешных проверок за всё время наблюдения.</p></div><div class="tools"><div class="search">${SEARCH}<input id="q" placeholder="Найти модель" aria-label="Найти модель" autocomplete="off" spellcheck="false"><kbd>/</kbd></div><button class="btn ghost sm" id="recheck" type="button">Проверить сейчас</button><div class="seg" role="group" aria-label="Фильтр по статусу"><button type="button" data-f="all" aria-pressed="false">Все</button><button type="button" data-f="up" aria-pressed="true">Работают</button><button type="button" data-f="down" aria-pressed="false">Не отвечают</button></div></div></div>
<div class="tw"><table><thead><tr><th data-k="model" aria-sort="ascending"><button type="button">Модель</button></th><th data-k="tier" class="col-tier" aria-sort="none"><button type="button">Тир</button></th><th data-k="ms" class="n" aria-sort="none"><button type="button">Ответ</button></th><th data-k="tps" class="n col-tps" aria-sort="none"><button type="button">Скорость</button></th><th data-k="up" class="n col-up" aria-sort="none"><button type="button">Аптайм</button></th><th data-k="ok" aria-sort="none"><button type="button">Статус</button></th></tr></thead><tbody id="mbody"><tr><td colspan="6"><div class="skel"></div><div class="skel s"></div><div class="skel"></div></td></tr></tbody></table></div></section>
<section id="pricing" class="guest-only"><div class="sh"><div><h2>Цены</h2><p>Бесплатный старт без карты, токены и безлимит по объёму, дополнительные запросы за рубли.</p></div></div><div class="plans" id="plans"><div class="plan"><div class="skel"></div><div class="skel s"></div></div></div>
</section>
<section id="tiers" data-tab="tiers"><div class="sh"><div><h2>Тиры</h2><p>Что получает аккаунт на каждом уровне. Тиры 3 и 4 выдаются по заявке в боте.</p></div></div>
<div class="tw"><table><thead><tr><th>Тир</th><th>Что даёт</th><th class="n col-tps">Запросов одновременно</th></tr></thead><tbody id="tl"><tr><td colspan="3"><div class="skel"></div></td></tr></tbody></table></div></section>
<section id="start" data-tab="key"><div class="sh guest-only"><div><h2>Подключение за три шага</h2><p>Работает с Codex CLI и любым клиентом, который умеет OpenAI Responses API.</p></div></div>
<div class="sh user-only"><div><h2>Пример запроса</h2><p>Подставь свой ключ вместо заглушки.</p></div></div>
<div class="qs"><ol class="steps guest-only"><li><b>Получи ключ</b><span>Нажми «Получить ключ» или войди с имеющимся.</span></li><li><b>Вставь адрес и ключ</b><span>Базовый адрес API и твой ключ в настройки клиента.</span></li><li><b>Выбери модель</b><span>Любая из списка выше, часть открывается с тиром.</span></li></ol>
<div class="code"><div class="tabs"><button class="t" type="button" data-s="curl" aria-pressed="true">curl</button><button class="t" type="button" data-s="py" aria-pressed="false">Python</button><span class="sp"></span><button class="btn ghost sm" id="copysample" type="button">Копировать</button></div><pre><code id="sample"></code></pre></div></div></section>
</div></div></div>`;
    return {
        '/': shell(bot, { title: `${bot.title()} · единый API для языковых моделей`, body: home, script: 'app.js', home: true }),
        '/paid.html': page(bot, 'Оплата', '<div class="panel state" id="state"><div class="icon" aria-hidden="true"></div><div><h2 id="h">Проверяю платёж…</h2><p id="t" class="dim" role="status" aria-live="polite"></p></div></div><p><a href="./">На главную</a></p>', 'paid.js'),
        '/terms.html': page(bot, 'Условия использования', `<div class="panel doc">${legacyToRich(bot.documents().terms)}</div>`),
        '/privacy.html': page(bot, 'Конфиденциальность и данные', `<div class="panel doc">${legacyToRich(bot.documents().privacy)}</div>`),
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
    const tickets = new Map(); // ticket -> { at, result }: what a GitHub login ended with, taken once by the page
    const cookieOf = (req, name) => new RegExp(`(?:^|;\\s*)${name}=([0-9a-f-]+)`).exec(req.headers.cookie ?? '')?.[1];
    const secure = () => (bot.url().startsWith('https:') ? '; Secure' : '');
    const setCookie = (name, value, seconds) => `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${seconds}${secure()}`;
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
                if (path === '/api/info') return json(res, 200, { bots: { main: bot.names.main ?? null, reserve: bot.names.reserve ?? null }, enabled: bot.enabled(), tiers: bot.tiers(), ...bot.catalog() });
                if (path === '/api/status') return json(res, 200, bot.status() ?? { at: 0, rows: [] });
                if (path === '/api/challenge') { if (limited(ip, 60)) return json(res, 429, { error: 'Слишком часто' }); return json(res, 200, bot.challenge()); }
                if (path === '/api/quote') {
                    if (limited(ip, 120)) return json(res, 429, { error: 'Слишком часто' });
                    const query = new URL(req.url, 'http://x').searchParams;
                    const number = (name) => (query.has(name) && /^\d{1,9}$/.test(query.get(name)) ? Number(query.get(name)) : null);
                    return json(res, 200, bot.quote({ tokens: number('tokens') === null ? null : number('tokens') * 1e6, slots: number('slots'), owned: number('owned') ?? 0 }));
                }
                if (path === '/api/order-status') { if (limited(ip, 60)) return json(res, 429, { error: 'Слишком часто' }); return json(res, 200, { status: bot.orderStatus(new URL(req.url, 'http://x').searchParams.get('o')) }); }
                if (path === '/auth/github' && bot.githubOn()) {
                    if (limited(ip, 30)) return send(res, 429, 'text/plain', 'too many tries');
                    const state = randomBytes(16).toString('hex');
                    const query = new URL(req.url, 'http://x').searchParams;
                    const link = /^[0-9a-f]{32}$/.test(query.get('link') ?? '') ? query.get('link') : null; // a Telegram person attaches this GitHub
                    const ref = /^-?\d{1,15}$/.test(query.get('ref') ?? '') ? query.get('ref') : null; // who invited the visitor
                    const cookies = [setCookie('gh_state', state, 600), ...(link ? [setCookie('gh_link', link, 600)] : []), ...(ref ? [setCookie('gh_ref', ref, 600)] : [])];
                    return res.writeHead(302, { location: bot.githubAuthUrl(state), 'set-cookie': cookies, ...SECURITY }).end();
                }
                if (path === '/auth/github/callback' && bot.githubOn()) {
                    if (limited(ip, 30)) return send(res, 429, 'text/plain', 'too many tries');
                    const query = new URL(req.url, 'http://x').searchParams;
                    const state = cookieOf(req, 'gh_state');
                    let result, sid;
                    if (!state || state !== query.get('state')) result = { error: 'Вход не получился: вернись на сайт и нажми кнопку ещё раз' };
                    else if (!query.get('code')) result = { error: 'GitHub отменил вход' };
                    else {
                        const link = cookieOf(req, 'gh_link'), ref = Number(cookieOf(req, 'gh_ref')) || 0;
                        ({ sid, ...result } = await bot.githubLogin(query.get('code'), { link, ref }).catch((error) => ({ error: error.status < 500 ? error.message : 'GitHub сейчас не отвечает, попробуй чуть позже' })));
                    }
                    for (const [id, ticket] of tickets) if (ticket.at < now() - 300_000) tickets.delete(id);
                    const ticket = randomBytes(16).toString('hex');
                    tickets.set(ticket, { at: now(), result });
                    const cleared = ['gh_state', 'gh_link', 'gh_ref'].map((name) => `${name}=; Max-Age=0; Path=/`);
                    return res.writeHead(302, { location: `../../#gh=${ticket}`, 'set-cookie': [...(sid ? [setCookie('sid', sid, 30 * 86400)] : []), ...cleared], ...SECURITY }).end();
                }
                const page = pages(bot)[path === '/index.html' ? '/' : path];
                return page ? send(res, 200, 'text/html', page) : send(res, 404, 'text/plain', 'not found');
            }
            if (req.method !== 'POST') return send(res, 405, 'text/plain', 'method not allowed');
            const raw = await readBody(req);
            if (path === '/hook') return bot.webhook(raw.toString('utf8'), req.headers['x-signature']) ? json(res, 200, { ok: true }) : json(res, 403, { error: 'bad signature' });
            if (!['/api/account', '/api/order', '/api/checkin', '/api/rotate', '/api/signup', '/api/github-ticket', '/api/logout', '/api/link-telegram', '/api/link-github', '/api/status/check'].includes(path)) return send(res, 404, 'text/plain', 'not found');
            // every visitor reaches us from the proxy's address, so these caps are shared by all visitors
            if (limited(ip, path === '/api/account' ? 120 : 30)) return json(res, 429, { error: 'Слишком много попыток, подожди минуту' });
            let body;
            try { body = JSON.parse(raw.toString('utf8')); } catch { return json(res, 400, { error: 'Нужен JSON' }); }
            if (path === '/api/github-ticket') {
                const ticket = tickets.get(String(body?.t));
                tickets.delete(String(body?.t));
                if (!ticket || ticket.at < now() - 300_000) return json(res, 400, { error: 'Вход устарел, нажми «Войти через GitHub» ещё раз' });
                return ticket.result.error ? json(res, 400, { error: ticket.result.error }) : json(res, 200, ticket.result);
            }
            if (path === '/api/status/check') return json(res, 200, bot.checkStatus()); // public like the table; one real scan per minute for everybody
            if (path === '/api/signup') return json(res, 200, await bot.signup(body?.c, body?.nonce, body?.login, body?.s));
            const sid = cookieOf(req, 'sid');
            if (path === '/api/logout') { bot.logout(sid); return send(res, 200, 'application/json', '{"ok":true}', { 'set-cookie': `sid=; Max-Age=0; Path=/${secure()}` }); }
            const typed = typeof body?.key === 'string' ? body.key.trim() : '';
            const key = typed || { sid }; // a pasted key wins; otherwise the GitHub login
            if (path === '/api/checkin') return json(res, 200, await bot.checkin(key));
            if (path === '/api/rotate') return json(res, 200, await bot.rotate(key));
            if (path === '/api/link-telegram') return json(res, 200, await bot.telegramLink(key));
            if (path === '/api/link-github') return json(res, 200, await bot.githubLinkToken(key));
            if (path === '/api/account') {
                const account = await bot.account(key);
                return account ? json(res, 200, account) : json(res, 401, { error: 'Ключ не найден. Возьми его у бота командой /key (или выпусти новый: /newkey).' });
            }
            if (typeof body?.product !== 'string') return json(res, 400, { error: 'Не указан товар' });
            return json(res, 200, await bot.order(key, body.product, body.qty));
        }
        catch (error) {
            return json(res, Number.isInteger(error.status) && error.status < 500 ? error.status : 502, { error: error.status < 500 ? error.message : 'Не получилось создать счёт, попробуй позже' });
        }
    };
}
