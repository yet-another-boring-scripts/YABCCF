import crypto from 'node:crypto';
import { appConfigDb } from '../../../modules/database/index.js';

// An MCP server (or anything it talks to) wakes a chat: POST /chat-notify {sessionId, text, source, holdMinutes}.
// The CLI hands its environment to its stdio MCP servers, so each one gets the endpoint and a token that is good for
// this one chat only — it cannot write into any other.
const SECRET_KEY = 'chat_notify_secret';
// shortcut: the longest a chat may keep its CLI (and with it the stdio MCP servers) alive waiting for a push; raise it if hours-long waits are needed.
export const MAX_HOLD_MINUTES = 240;

const secret = () => {
    let value = appConfigDb.get(SECRET_KEY);
    if (!value) {
        value = crypto.randomBytes(32).toString('hex');
        appConfigDb.set(SECRET_KEY, value);
    }
    return value;
};

export const tokenFor = (sessionId) => crypto.createHmac('sha256', secret()).update(String(sessionId)).digest('hex');

export function tokenMatches(sessionId, token) {
    const want = Buffer.from(tokenFor(sessionId));
    const got = Buffer.from(String(token ?? ''));
    return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/** Variables the CLI of this chat gets (empty for a run without an app session id). */
export function notifyEnv(sessionId) {
    if (!sessionId) {
        return {};
    }
    return {
        YABCCF_NOTIFY_URL: `http://127.0.0.1:${process.env.SERVER_PORT || 3001}/chat-notify`,
        YABCCF_NOTIFY_TOKEN: tokenFor(sessionId),
        YABCCF_SESSION_ID: String(sessionId),
    };
}

// Chats whose process is to stay open until the time given, so a stdio MCP server inside it can still push.
const holds = new Map();

export function holdChat(sessionId, minutes) {
    const ms = Math.min(Math.max(Number(minutes) || 0, 0), MAX_HOLD_MINUTES) * 60_000;
    if (ms > 0) {
        holds.set(String(sessionId), Date.now() + ms);
    }
    return ms;
}

/** A new run of the chat starts without the hold its predecessor asked for: the MCP server asks again if it still waits. */
export const clearHold = (sessionId) => holds.delete(String(sessionId));

/** Milliseconds this chat's process should still be kept open for pushes (0 when none was asked for). */
export function holdRemaining(sessionId) {
    const until = holds.get(String(sessionId)) ?? 0;
    if (until <= Date.now()) {
        holds.delete(String(sessionId));
        return 0;
    }
    return until - Date.now();
}
