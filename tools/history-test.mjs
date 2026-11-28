// Checks history order of a steered session through the real routes on :3999.
const APP = '/opt/fnm/node-versions/v26.13.1/installation/lib/node_modules/@cloudcli-ai/cloudcli';
const { createRequire } = await import('node:module');
const express = createRequire(APP + '/package.json')('express');
const routes = (await import(APP + '/dist-server/server/modules/providers/provider.routes.js')).default;
const app = express(); app.use(express.json()); app.use('/api/providers', routes);
const srv = app.listen(3999);
const r = await (await fetch(`http://127.0.0.1:3999/api/providers/sessions/${process.argv[2]}/messages`)).json();
const ms = (r.data?.messages || r.data || []).filter((m) => m.kind === 'text' || m.kind === 'tool_use');
for (const m of ms) console.log(m.timestamp?.slice(11, 23), m.kind, m.role || '', String(m.content ?? m.toolName ?? '').replace(/\s+/g, ' ').slice(0, 60));
srv.close();
