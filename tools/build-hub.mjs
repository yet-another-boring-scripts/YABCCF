// Compile hub.jsx → hub.out.js: inline lucide icon nodes, verify Tailwind classes exist in the prebuilt CSS.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const src = fs.readFileSync('/home/dev/cloudcli-hub/hub.jsx', 'utf8');
const nodes = JSON.parse(fs.readFileSync('/home/dev/cloudcli-hub/tools/node_modules/lucide-static/icon-nodes.json', 'utf8'));
const used = [...new Set([...src.matchAll(/(?:name|icon)=\{?(?:[^"}]*\?\s*)?"([a-z0-9-]+)"/g), ...src.matchAll(/"(circle-check|circle-x|clock)"/g)].map(m => m[1]))];
const icons = {};
for (const n of used) { if (!nodes[n]) throw new Error('missing lucide icon ' + n); icons[n] = nodes[n]; }
const classes = new Set(JSON.parse(fs.readFileSync('/home/dev/cloudcli-hub/classes.json', 'utf8')));
const single = new Set(['flex', 'block', 'hidden', 'truncate', 'relative', 'absolute', 'fixed', 'border', 'rounded', 'shadow', 'grid', 'group', 'inline-flex', 'inline-block', 'resize-y', 'modal-backdrop']);
const missing = new Set();
for (const m of src.matchAll(/"([^"\n]*)"|`([^`]*)`/g)) {
  const s = (m[1] ?? m[2]).replace(/\$\{[^}]*\}/g, ' ');
  for (const tok of s.split(/\s+/)) {
    if (!/^[a-z][a-z0-9:\/\[\]\.\-%>]*$/.test(tok) || !(tok.includes('-') || single.has(tok))) continue;
    if (!classes.has(tok) && !nodes[tok]) missing.add(tok);
  }
}
const ignore = new Set(['aria-label', 'refresh-cw', 'arrow-left', 'hub-usage-open', 'errors_only', 'radiogroup', 'aria-expanded']);
const real = [...missing].filter(t => !ignore.has(t) && !t.startsWith('/'));
if (real.length) console.log('classes not in CSS:', real.join(' '));
const out = execFileSync('/home/dev/cloudcli-hub/tools/node_modules/.bin/esbuild', ['--loader=jsx', '--jsx-factory=f.createElement', '--jsx-fragment=f.Fragment', '--target=es2022'], { input: src.replace('__ICONS__', JSON.stringify(icons)) }).toString();
fs.writeFileSync('/home/dev/cloudcli-hub/hub.out.js', out);
console.log('icons:', used.join(' '), '| out', out.length, 'bytes');
