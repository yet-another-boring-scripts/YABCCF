import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { projectsDb } from '../database/repositories/projects.db.js';
import { claudeBinary, PLATFORMS, serverClaudeVersion } from './claude-binary.js';
import { runnerService } from './runner.service.js';

/** For the signed-in user (mounted behind authenticateToken): computers, tokens, project bindings. */
export const runnerApiRoutes = express.Router();
runnerApiRoutes.get('/', async (_req, res) => {
    let claude = null;
    try { claude = await serverClaudeVersion(); } catch { /* shown as unknown */ }
    res.json({ runners: runnerService.list(), claude, platforms: Object.keys(PLATFORMS) });
});
runnerApiRoutes.post('/', (req, res) => res.json(runnerService.create(req.body?.name)));
runnerApiRoutes.delete('/:id', (req, res) => { runnerService.remove(req.params.id); res.json({ ok: true }); });
runnerApiRoutes.post('/:id/projects', (req, res) => {
    const dir = String(req.body?.path || '').trim();
    if (!dir) return res.status(400).json({ error: 'path is required' });
    const projects = runnerService.bind(req.params.id, dir);
    if (!projects) return res.status(404).json({ error: 'no such computer' });
    const name = path.win32.basename(dir.replace(/[\\/]+$/, '')) || dir;
    const created = projectsDb.createProjectPath(dir, req.body?.name || name);
    res.json({ projects, project: created.project });
});
runnerApiRoutes.delete('/:id/projects', (req, res) => {
    const projects = runnerService.unbind(req.params.id, String(req.body?.path || ''));
    if (!projects) return res.status(404).json({ error: 'no such computer' });
    res.json({ projects });
});

/** For the runner itself (mounted at /runner, a runner token is the credential). */
export const runnerPublicRoutes = express.Router();
const bearer = (req) => /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
runnerPublicRoutes.get('/claude/:platform', async (req, res) => {
    const token = bearer(req);
    if (!token || !runnerService.verify(token)) return res.status(401).json({ error: 'runner token required' });
    try {
        const { file, version } = await claudeBinary(req.params.platform);
        res.set({ 'content-type': 'application/gzip', 'x-claude-version': version, 'content-length': String(fs.statSync(file).size) });
        fs.createReadStream(file).pipe(res);
    } catch (e) {
        res.status(e.status || 502).json({ error: e.message });
    }
});
