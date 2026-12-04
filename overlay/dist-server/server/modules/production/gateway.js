// Production Server mode, the front door. A request from a non-admin user is sent on to that user's own instance
// (HTTP and WebSocket); admins and anonymous requests stay on this server, where the normal auth answers them.
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { secretsMatch } from '../../shared/utils.js';
import { JWT_SECRET } from '../auth/auth.middleware.js';
import { apiKeysDb, userDb } from '../database/index.js';
import { isAdmin, isApiOnly, isProductionMode } from './production.db.js';

const OFF = { error: 'Production mode is off: only the admin can sign in.', code: 'PRODUCTION_MODE_OFF' };
const API_ONLY = { error: 'This account is for the API only: use /v1 with its key.', code: 'API_ONLY' };
// A user's own v1 keys live in the main database, so these stay here instead of going to the instance.
const OWN_KEYS = /^\/api\/settings\/api-keys(\/|$)/;

/** The user ids behind every credential on the request: a JWT (Bearer or ?token=) and/or a ck_ key (x-api-key, Bearer or ?apiKey=). */
export function principals(headers, params) {
    const bearer = headers.authorization?.startsWith('Bearer ') ? headers.authorization.slice(7).trim() : '';
    const ids = [];
    const key = String(headers['x-api-key'] || params.get('apiKey') || (bearer.startsWith('ck_') ? bearer : ''));
    if (key.startsWith('ck_')) ids.push(apiKeysDb.validateApiKey(key)?.id);
    const token = bearer.startsWith('ck_') ? params.get('token') : (bearer || params.get('token'));
    if (token) {
        try {
            ids.push(userDb.getUserById(jwt.verify(token, JWT_SECRET).userId)?.id);
        }
        catch { /* an invalid token is left to the normal auth */ }
    }
    return ids.filter((userId) => userId !== undefined);
}

/** The user a request belongs to when it must not be served from this server's own data: the first non-admin among its credentials. */
const outsider = (headers, params) => principals(headers, params).find((userId) => !isAdmin(userId));

// The instance has no use for the caller's credentials, so they are not forwarded.
function forwardPath(rawUrl) {
    const url = new URL(rawUrl, 'http://gateway');
    url.searchParams.delete('token');
    url.searchParams.delete('apiKey');
    return url.pathname + url.search;
}

function forwardHeaders(req, { port, secret }) {
    const headers = { ...req.headers, host: `127.0.0.1:${port}`, 'x-yabccf-gateway': secret };
    delete headers.authorization;
    delete headers['x-api-key'];
    return headers;
}

function proxyHttp(req, res, target) {
    const upstream = http.request({ host: '127.0.0.1', port: target.port, method: req.method, path: forwardPath(req.originalUrl), headers: forwardHeaders(req, target) }, (answer) => {
        res.writeHead(answer.statusCode, answer.headers);
        answer.pipe(res);
    });
    upstream.on('error', () => {
        if (!res.headersSent) res.status(502).json({ error: 'Your workspace is not reachable. Reload the page.', code: 'INSTANCE_UNREACHABLE' });
        else res.destroy();
    });
    res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
}

function refuse(socket, status, text) {
    if (socket.writable) socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
}

function proxyUpgrade(req, socket, head, target) {
    if (socket.destroyed) return;
    const upstream = http.request({ host: '127.0.0.1', port: target.port, method: 'GET', path: forwardPath(req.url), headers: forwardHeaders(req, target) });
    upstream.on('upgrade', (answer, upstreamSocket, upstreamHead) => {
        const lines = [`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}`];
        for (let i = 0; i < answer.rawHeaders.length; i += 2) lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
        socket.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (upstreamHead.length) socket.write(upstreamHead);
        if (head?.length) upstreamSocket.write(head);
        upstreamSocket.pipe(socket);
        socket.pipe(upstreamSocket);
        const close = () => { upstreamSocket.destroy(); socket.destroy(); };
        upstreamSocket.on('error', close);
        socket.on('error', close);
        upstreamSocket.on('close', close);
        socket.on('close', close);
    });
    upstream.on('response', (answer) => { answer.resume(); refuse(socket, answer.statusCode, answer.statusMessage); });
    upstream.on('error', () => refuse(socket, 502, 'Bad Gateway'));
    socket.on('close', () => upstream.destroy());
    upstream.end();
}

/** Replaces the server's upgrade listeners with one that first asks `handler`; true = handled, false = fall through to the old ones. */
export function interceptUpgrade(server, handler) {
    const original = server.listeners('upgrade');
    server.removeAllListeners('upgrade');
    server.on('upgrade', (req, socket, head) => {
        if (handler(req, socket, head)) return;
        for (const listener of original) listener.call(server, req, socket, head);
    });
}

export function createGateway({ instances }) {
    const apiError = (res, status, body) => res.status(status).json(body);
    const failure = (error) => ({ error: error.message || 'Gateway error', code: error.code || 'GATEWAY_ERROR' });

    /** Express middleware for `/api`. */
    const middleware = async (req, res, next) => {
        try {
            const url = new URL(req.originalUrl, 'http://gateway');
            const userId = outsider(req.headers, url.searchParams);
            if (userId === undefined) return next();
            if (!isProductionMode()) return apiError(res, 403, OFF);
            if (isApiOnly(userId)) return apiError(res, 403, API_ONLY); // never starts an instance: a key-only user must cost nothing but its /v1 traffic
            if (OWN_KEYS.test(url.pathname)) return next();
            let target;
            try {
                target = await instances.ensure(userId);
            }
            catch (error) {
                return apiError(res, error.status || 502, failure(error));
            }
            return proxyHttp(req, res, target);
        }
        catch (error) {
            return next(error);
        }
    };

    /** For interceptUpgrade on the main server. */
    const upgrade = (req, socket, head) => {
        const userId = outsider(req.headers, new URL(req.url, 'http://gateway').searchParams);
        if (userId === undefined) return false;
        if (!isProductionMode() || isApiOnly(userId)) {
            refuse(socket, 403, 'Forbidden');
            return true;
        }
        instances.ensure(userId).then((target) => proxyUpgrade(req, socket, head, target), () => refuse(socket, 503, 'Service Unavailable'));
        return true;
    };

    return { middleware, upgrade };
}

/** In a user's instance (started with YABCCF_GATEWAY_SECRET): nothing is served unless it comes through the gateway. */
export function installInstanceGuard(app) {
    const secret = process.env.YABCCF_GATEWAY_SECRET;
    if (!secret) return null;
    const ok = (req) => secretsMatch(req.headers['x-yabccf-gateway'], secret);
    app.use((req, res, next) => (req.path === '/health' || ok(req) ? next() : res.status(403).json({ error: 'This workspace is reachable only through the gateway.' })));
    return (req, socket) => {
        if (ok(req)) return false;
        refuse(socket, 403, 'Forbidden');
        return true;
    };
}

/** While the mode is off only admins may sign in; a non-admin would otherwise land on the admin's data. */
export function loginGuard(req, res, next) {
    if (req.method !== 'POST' || req.path !== '/login' || isProductionMode() || process.env.YABCCF_GATEWAY_SECRET) return next();
    const user = userDb.getUserByUsername(typeof req.body?.username === 'string' ? req.body.username : '');
    return user && !isAdmin(user.id) ? res.status(403).json(OFF) : next();
}
