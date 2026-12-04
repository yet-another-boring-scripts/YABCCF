import fs from 'node:fs';
import { getConnection } from '../../../modules/database/index.js';
import { scheduledMessagesService } from '../../../modules/scheduled-messages/services/scheduled-messages.service.js';
import { readTranscriptTail } from './compaction.service.js';
import { subagentParents } from './subagent-parents.service.js';

// A chat whose transcript ends mid-turn was cut off by a crash or a restart. It continues by itself: a message
// is scheduled for it (the schedule is in the database, so it survives the restart too).
export const RESUME_TEXT = 'CloudCLI перезапустился во время ответа. Продолжай с того места, где остановился.';
// Only transcripts touched this recently count: an old chat that was simply left open is not woken up.
const RECENT_MS = 30 * 60_000;
const DELAY_MS = 10_000;

/** True when the last transcript entry is a tool call or a user message with no reply: the turn never finished. */
export function endsMidTurn(jsonl) {
    let last = null;
    for (const line of jsonl.split('\n')) {
        let entry;
        try {
            entry = JSON.parse(line);
        }
        catch {
            // The first line of a tail read can start mid-entry.
            continue;
        }
        if (entry.type === 'user' || entry.type === 'assistant') {
            last = entry;
        }
    }
    if (!last) {
        return false;
    }
    if (last.type === 'assistant') {
        return last.message?.stop_reason === 'tool_use';
    }
    // A stop typed by the user is recorded as "[Request interrupted by user...]": that one was on purpose.
    return !JSON.stringify(last.message?.content ?? '').includes('[Request interrupted');
}

const defaultUserId = () => Number(getConnection().prepare('SELECT id FROM users WHERE is_active = 1 ORDER BY id ASC LIMIT 1').get()?.id) || 1;

/** Schedules "continue" for every recent chat that was cut off mid-turn. Subagents are never resumed: nobody reads them. */
export function resumeInterruptedChats(now = Date.now()) {
    const userId = defaultUserId();
    const alreadyQueued = new Set(scheduledMessagesService.listPending(userId).map((message) => message.sessionId));
    const rows = getConnection().prepare("SELECT session_id, jsonl_path FROM sessions WHERE isArchived = 0 AND provider = 'claude' AND jsonl_path IS NOT NULL").all();
    for (const row of rows) {
        if (alreadyQueued.has(row.session_id) || subagentParents.isSubagent(row.session_id)) {
            continue;
        }
        try {
            if (now - fs.statSync(row.jsonl_path).mtimeMs > RECENT_MS || !endsMidTurn(readTranscriptTail(row.jsonl_path))) {
                continue;
            }
        }
        catch (error) {
            console.error(`[resume] session ${row.session_id} not checked:`, error.message);
            continue;
        }
        scheduledMessagesService.schedule({
            userId,
            sessionId: row.session_id,
            content: RESUME_TEXT,
            scheduledFor: new Date(now + DELAY_MS).toISOString(),
            options: {},
        });
    }
}
