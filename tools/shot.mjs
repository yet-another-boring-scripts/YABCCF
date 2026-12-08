// usage: node shot.mjs out.png [w] [h] [jsToRunAfterLoad]
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire('/opt/fnm/node-versions/v26.13.1/installation/lib/node_modules/@cloudcli-ai/cloudcli/package.json');
const { chromium } = require('playwright-core');
const [out, w = 1440, h = 900, script = ''] = process.argv.slice(2);
const tok = fs.readFileSync('/home/dev/cloudcli-hub/tok', 'utf8').trim();
const b = await chromium.launch({ args: ['--no-sandbox'] });
const ctx = await b.newContext({ viewport: { width: +w, height: +h }, serviceWorkers: 'block', colorScheme: process.env.DARK ? 'dark' : 'light' });
await ctx.addInitScript(t => { localStorage.setItem('auth-token', t); }, tok);
// STAGED_INDEX=/path/index.TAG.html serves a staged build at / without switching the live index.html
// STAGED_BUNDLE=/path/assets/TAG/index-BYQr8OGp.js swaps only the main bundle (keeps WebSockets working)
if (process.env.STAGED_BUNDLE) await ctx.route(/\/assets\/h\d+\/index-BYQr8OGp\.js$/, r => r.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(process.env.STAGED_BUNDLE, 'utf8') }));
if (process.env.STAGED_INDEX) await ctx.route('http://localhost:3001/', r => r.fulfill({ contentType: 'text/html', body: fs.readFileSync(process.env.STAGED_INDEX, 'utf8') }));
const p = await ctx.newPage();
const errs = [];
p.on('pageerror', e => errs.push('pageerror: ' + e.message));
p.on('console', m => m.type() === 'error' && errs.push('console: ' + m.text().slice(0, 200)));
await p.goto('http://localhost:3001/', { waitUntil: 'networkidle', timeout: 90000 }).catch(e => errs.push(String(e)));
if (process.env.THEME) await p.addStyleTag({ path: process.env.THEME });
await p.waitForTimeout(2500);
if (script) { try { await eval(`(async () => { ${script} })()`); } catch (e) { errs.push('script: ' + e.message); } await p.waitForTimeout(1500); }
await p.screenshot({ path: out });
console.log(errs.slice(0, 15).join('\n') || 'no errors');
await b.close();
