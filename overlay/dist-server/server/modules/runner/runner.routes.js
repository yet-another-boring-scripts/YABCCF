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
runnerApiRoutes.get('/browser', (_req, res) => res.json({ engine: runnerService.browser() }));
runnerApiRoutes.put('/browser', (req, res) => {
    if (!runnerService.setBrowser(String(req.body?.engine || ''))) return res.status(400).json({ error: 'unknown browser' });
    res.json({ engine: runnerService.browser() });
});
runnerApiRoutes.put('/:id/control', (req, res) => {
    const on = req.body?.enabled === true;
    if (!runnerService.setControl(req.params.id, on)) return res.status(404).json({ error: 'no such computer' });
    if (!on) runnerService.control(req.params.id, { action: 'release' }).catch((error) => console.warn('[computer] release failed:', error.message));
    res.json({ enabled: on });
});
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

/** The file browser for projects that live on one of the user's computers. Mounted before the stock file-tree routes: any
 *  other project falls through (next) to them, and a remote project is never answered from this server's disk. */
export const runnerFileRoutes = express.Router();
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf', ico: 'image/x-icon' };
const remote = (op, send) => async (req, res, next) => {
    const root = projectsDb.getProjectPathById(req.params.projectId);
    const pending = runnerService.fs(root, { op, ...(op === 'tree' ? {} : { path: req.query.filePath ?? req.query.path ?? req.body?.filePath }), content: req.body?.content });
    if (!pending) return next();
    try { send(res, await pending); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
};
runnerFileRoutes.get('/projects/:projectId/files', remote('tree', (res, tree) => res.json(tree)));
runnerFileRoutes.get('/projects/:projectId/file', remote('read', (res, f) => res.json({ content: Buffer.from(f.d, 'base64').toString('utf8'), path: f.path })));
runnerFileRoutes.get('/projects/:projectId/files/content', remote('read', (res, f) => {
    res.type(MIME[f.path.split('.').pop().toLowerCase()] || 'application/octet-stream').send(Buffer.from(f.d, 'base64'));
}));
runnerFileRoutes.put('/projects/:projectId/file', remote('write', (res, r) => res.json(r)));
// Creating, renaming, deleting and uploading are not offered on a computer yet; say so instead of touching this server's disk.
runnerFileRoutes.all(['/projects/:projectId/files/create', '/projects/:projectId/files/rename', '/projects/:projectId/files', '/projects/:projectId/files/upload'], (req, res, next) => {
    if (!runnerService.isRemote(projectsDb.getProjectPathById(req.params.projectId))) return next();
    res.status(501).json({ error: 'This action is not available for a project on your computer yet.' });
});
