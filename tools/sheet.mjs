// Combine screenshots into 2x2 contact sheets: node sheet.mjs out.png a.png b.png c.png d.png
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire('/opt/fnm/node-versions/v26.13.1/installation/lib/node_modules/@cloudcli-ai/cloudcli/package.json');
const { chromium } = require('playwright-core');
const [out, ...imgs] = process.argv.slice(2);
const cells = imgs.map(f => `<figure><img src="data:image/png;base64,${fs.readFileSync(f).toString('base64')}"><figcaption>${f.split('/').pop()}</figcaption></figure>`).join('');
const b = await chromium.launch({ args: ['--no-sandbox'] });
const p = await b.newPage({ viewport: { width: 1400, height: 920 } });
await p.setContent(`<style>body{margin:0;display:grid;grid-template-columns:1fr 1fr;gap:4px;background:#888;font:12px sans-serif}figure{margin:0}img{width:100%;display:block}figcaption{background:#000;color:#fff;padding:1px 4px}</style>${cells}`);
await p.screenshot({ path: out, fullPage: true });
await b.close();
