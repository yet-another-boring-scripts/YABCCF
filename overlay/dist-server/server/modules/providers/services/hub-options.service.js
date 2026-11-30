import { getConnection, sessionsDb } from '../../../modules/database/index.js';
import { DEFAULT_MESSAGE, SUBAGENT_MODELS, THINK_ENGLISH_PROMPT, readHubOptions as read, systemPromptAppend, writeHubOptions } from '../../../modules/providers/services/hub-options.config.js';
import { scheduledMessagesService } from '../../../modules/scheduled-messages/services/scheduled-messages.service.js';
import { sessionsService } from '../../../modules/providers/services/sessions.service.js';
import { fmtTime, telegramService, titleOf } from '../../../modules/providers/services/telegram.service.js';
import { AppError } from '../../../shared/utils.js';

/*
 * Two small switches that live in CloudCLI settings, both off by default:
 *  - limitResume: when a chat's turn ends on "You've hit your 5-hour limit · resets 11:10pm (Europe/Tallinn)",
 *    schedule a message ("Try again") to that chat for the reset time, through the scheduled-messages
 *    machinery (so it survives restarts and shows as a banner in the chat that can be cancelled);
 *  - thinkEnglish: an instruction appended to Claude's system prompt: reason in English, answer in the
 *    user's language. A soft instruction, it saves thinking tokens only when the model follows it.
 *  - subagentModel: '' (as the agents ask) | 'sonnet' | 'haiku', forced on every agent a new chat run starts.
 */

const MAX_MESSAGE = 500;
/** A chat that keeps hitting its limit (a weekly one resets days away) is retried this many times in a row, then left alone. */
const MAX_ATTEMPTS = 8;
/** Seconds past the printed reset time before sending: the printed time is rounded to the minute. */
const RESET_MARGIN_MS = 90_000;
/** When the reset time cannot be read from the message. */
const FALLBACK_DELAY_MS = 30 * 60_000;
const FRESH_MS = 10 * 60_000;

const LIMIT_RE = /you(?:'ve| have) hit your (?:[\w-]+ )?limit|usage limit reached|out of extra usage/i;
const RESET_RE = /resets\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const tzParts = (ts, timeZone) => Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
}).formatToParts(ts).map((p) => [p.type, Number(p.value)]));

const offsetMs = (ts, timeZone) => {
    const p = tzParts(ts, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ts / 1000) * 1000;
};

/** Wall-clock time in a zone -> instant. The offset is looked up twice so a DST edge lands on the right side. */
const zonedToUtc = (y, mo, d, h, mi, timeZone) => {
    const guess = Date.UTC(y, mo - 1, d, h, mi);
    return guess - offsetMs(guess - offsetMs(guess, timeZone), timeZone);
};

/** "resets 11:10pm (Europe/Tallinn)" or "resets Dec 3, 2pm (...)" -> epoch ms of the next such moment, or null. */
export function parseResetAt(text, now = Date.now()) {
    const m = typeof text === 'string' ? text.match(RESET_RE) : null;
    if (!m)
        return null;
    const [, monthName, day, hour12, minute, ampm, timeZone] = m;
    try {
        const hour = (Number(hour12) % 12) + (ampm.toLowerCase() === 'pm' ? 12 : 0);
        const minutes = Number(minute || 0);
        const today = tzParts(now, timeZone);
        if (monthName) {
            const month = MONTHS.indexOf(monthName.toLowerCase()) + 1;
            if (!month)
                return null;
            let at = zonedToUtc(today.year, month, Number(day), hour, minutes, timeZone);
            if (at <= now)
                at = zonedToUtc(today.year + 1, month, Number(day), hour, minutes, timeZone);
            return at;
        }
        let at = zonedToUtc(today.year, today.month, today.day, hour, minutes, timeZone);
        if (at <= now)
            at = zonedToUtc(today.year, today.month, today.day + 1, hour, minutes, timeZone);
        return at;
    }
    catch {
        return null;
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The limit message that ended the chat's last turn, or null when the turn ended normally. */
async function findLimitHit(sessionId) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const messages = (await sessionsService.fetchHistory(sessionId, { limit: 60, offset: 0 }).catch(() => ({ messages: [] }))).messages || [];
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            const message = messages[i];
            if (message.kind !== 'text' || typeof message.content !== 'string')
                continue;
            if (message.role === 'user')
                break;
            if (message.role !== 'assistant')
                continue;
            const at = Date.parse(message.timestamp || '');
            return LIMIT_RE.test(message.content) && Number.isFinite(at) && Date.now() - at < FRESH_MS ? message.content : null;
        }
        await sleep(1500);
    }
    return null;
}

const defaultUserId = () => {
    try {
        return Number(getConnection().prepare('SELECT id FROM users WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get()?.id) || 1;
    }
    catch {
        return 1;
    }
};

const attempts = new Map();

const pendingResumes = (userId) => scheduledMessagesService.listPending(userId).filter((m) => m.options?.resumeAfterLimit);

export { THINK_ENGLISH_PROMPT };

export const hubOptionsService = {
    get() {
        const cfg = read();
        return {
            ...cfg,
            pending: pendingResumes(defaultUserId()).map((m) => ({ id: m.id, sessionId: m.sessionId, title: titleOf(m.sessionId), at: m.scheduledFor })),
        };
    },

    set(patch = {}) {
        const next = read();
        for (const key of ['limitResume', 'thinkEnglish']) {
            if (patch[key] !== undefined) {
                if (typeof patch[key] !== 'boolean')
                    throw new AppError(`${key} must be true or false.`, { code: 'INVALID_OPTION', statusCode: 400 });
                next[key] = patch[key];
            }
        }
        if (patch.subagentModel !== undefined) {
            if (!SUBAGENT_MODELS.includes(patch.subagentModel))
                throw new AppError(`subagentModel must be one of: ${SUBAGENT_MODELS.map((m) => m || '""').join(', ')}.`, { code: 'INVALID_OPTION', statusCode: 400 });
            next.subagentModel = patch.subagentModel;
        }
        if (patch.resumeMessage !== undefined) {
            const text = String(patch.resumeMessage).trim();
            if (!text || text.length > MAX_MESSAGE)
                throw new AppError(`The message must be 1-${MAX_MESSAGE} characters.`, { code: 'INVALID_OPTION', statusCode: 400 });
            next.resumeMessage = text;
        }
        writeHubOptions(next);
        return this.get();
    },

    systemPromptAppend,

    /** Run-complete hook. Cheap when the switch is off: one config read. */
    async onRunComplete({ sessionId }) {
        const cfg = read();
        if (!cfg.limitResume || !sessionId || !sessionsDb.getSessionById(sessionId))
            return null;
        const text = await findLimitHit(sessionId);
        if (!text) {
            attempts.delete(sessionId);
            return null;
        }
        const userId = defaultUserId();
        if (pendingResumes(userId).some((m) => m.sessionId === sessionId))
            return null;
        const count = (attempts.get(sessionId) || 0) + 1;
        if (count > MAX_ATTEMPTS) {
            attempts.delete(sessionId);
            await telegramService.sendMessage(`⚠️ «${titleOf(sessionId)}»: лимит держится дольше обычного, авто-продолжение остановлено после ${MAX_ATTEMPTS} попыток.`).catch(() => { });
            return null;
        }
        attempts.set(sessionId, count);
        const reset = parseResetAt(text);
        const at = new Date((reset ?? Date.now() + FALLBACK_DELAY_MS) + (reset ? RESET_MARGIN_MS : 0));
        const scheduled = scheduledMessagesService.schedule({
            userId, sessionId, content: cfg.resumeMessage, scheduledFor: at.toISOString(), options: { resumeAfterLimit: true },
        });
        await telegramService.sendMessage(`⏳ Лимит в «${titleOf(sessionId)}». «${cfg.resumeMessage}» уйдёт сам в ${fmtTime(at.toISOString())}${reset ? '' : ' (время сброса не распознал, проверю через 30 минут)'}.`).catch(() => { });
        return scheduled;
    },
};
