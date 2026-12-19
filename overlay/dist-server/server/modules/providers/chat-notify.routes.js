import express from 'express';
import { getConnection, sessionDraftsDb, sessionsDb } from '../database/index.js';
import { chatRunRegistry, runDetachedChatTurn, steerDetachedChatMessage } from '../websocket/index.js';
import { holdChat, tokenMatches } from './services/chat-notify.service.js';
import { providerRuntimeService } from './services/provider-runtime.service.js';

const MAX_TEXT = 8000;

const defaultUserId = () => Number(getConnection().prepare('SELECT id FROM users WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get()?.id) || 1;

const real = {
    session: (id) => sessionsDb.getSessionById(id),
    busy: (id) => chatRunRegistry.isProcessing(id),
    steer: (id, content) => steerDetachedChatMessage({ sessionId: id, content, attachments: [] }, { runtime: providerRuntimeService }),
    queue: (id, content) => sessionDraftsDb.appendQueuedMessage(defaultUserId(), id, { content, attachments: [] }),
    run: (id, content) => runDetachedChatTurn({ sessionId: id, userId: defaultUserId(), content, options: {} }, { runtime: providerRuntimeService }),
};

/**
 * Puts a push into the chat. A process still open (a turn going, background work, or a hold asked for) takes it as
 * a follow-up; a running turn that refuses it gets it queued; an idle chat starts a turn. Resolves with how it went.
 */
export async function deliver(sessionId, content, deps = real) {
    if (await deps.steer(sessionId, content).catch(() => false)) {
        return 'steered';
    }
    if (deps.busy(sessionId)) {
        return deps.queue(sessionId, content) ? 'queued' : 'busy';
    }
    // Not awaited: the turn can take minutes and the caller only needs to know it began.
    deps.run(sessionId, content).catch((error) => console.error('[chat-notify] turn failed:', error?.message || error));
    return 'started';
}

export const chatNotifyRoutes = express.Router();

chatNotifyRoutes.post('/', async (req, res) => {
    const { sessionId, text, source, holdMinutes } = req.body ?? {};
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /i, '');
    if (typeof sessionId !== 'string' || !tokenMatches(sessionId, bearer)) {
        return res.status(401).json({ error: 'Bad token' });
    }
    if (!real.session(sessionId)) {
        return res.status(404).json({ error: 'No such chat' });
    }
    const held = holdChat(sessionId, holdMinutes);
    if (typeof text !== 'string' || !text.trim()) {
        return res.json({ ok: true, held: held / 60_000 });
    }
    const name = String(source || 'mcp').replace(/[^\w .@-]/g, '').slice(0, 40) || 'mcp';
    const content = `🔔 [${name}] ${text.trim().slice(0, MAX_TEXT)}`;
    return res.json({ ok: true, held: held / 60_000, result: await deliver(sessionId, content) });
});
