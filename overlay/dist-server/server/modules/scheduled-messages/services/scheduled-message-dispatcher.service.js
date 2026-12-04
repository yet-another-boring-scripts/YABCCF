import { scheduledMessagesDb, sessionDraftsDb } from '../../../modules/database/index.js';
import { announceScheduledMessagesChanged } from '../../../modules/scheduled-messages/services/scheduled-messages.service.js';
import { chatRunRegistry, onRunSettled, runDetachedChatTurn, steerDetachedChatMessage } from '../../../modules/websocket/index.js';
import { readQueuedChatMessage } from '../../../shared/utils.js';
import { resumeInterruptedChats } from '../../../modules/providers/services/resume-interrupted.service.js';
/**
 * How often due messages are looked for.
 *
 * A minute is the granularity the composer offers, and a claim is indexed on
 * `(status, scheduled_for)`, so the poll is one cheap query. Anything finer
 * would buy precision nobody asked for.
 *
 * Queued messages do not wait for this: they are also dispatched the moment
 * the run that blocked them settles (see `unsubscribeRunSettled` below). The
 * poll remains their safety net for the cases no run-settled event covers —
 * a message queued while nothing was running, or one left behind by a server
 * restart.
 */
const POLL_INTERVAL_MS = 30_000;
let pollTimer = null;
let unsubscribeRunSettled = null;
let unsubscribeQueued = null;
/**
 * Sessions whose scheduled sends are still going, from this pass or an
 * earlier one. Their next due rows stay pending (and keep their banner) until
 * those sends finish, so they neither overtake nor interrupt them.
 */
const sessionsSending = new Set();
function readOptions(raw) {
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : {};
    }
    catch {
        return {};
    }
}
async function sendClaimedQueuedMessage(candidate, runtime) {
    const message = readQueuedChatMessage(candidate.queuedMessage);
    if (!message) {
        sessionDraftsDb.deleteEmptyDraft(candidate.userId, candidate.sessionId);
        return;
    }
    const result = await runDetachedChatTurn({
        sessionId: candidate.sessionId,
        userId: candidate.userId,
        content: message.content,
        options: { ...message.options, attachments: message.attachments },
    }, { runtime });
    // The registry check and run reservation are separate operations. If a run
    // wins that tiny race, put the turn back so the next poll tries again.
    if (!result.started && result.error === 'A run was already in progress for this session.') {
        sessionDraftsDb.restoreQueuedMessage(candidate);
        return;
    }
    sessionDraftsDb.deleteEmptyDraft(candidate.userId, candidate.sessionId);
}
/**
 * Whether a queued turn has to keep waiting for the session.
 *
 * A turn that ends with background work still going (a backgrounded command,
 * agent or workflow) is marked completed, but its CLI process stays open so
 * that work can report back. A new turn replaces that process and stops the
 * work, so a queued turn does not start one there: it is steered into that
 * process instead (see `steerClaimedQueuedMessage`) and waits only for the turn.
 */
function isSessionBusy(sessionId) {
    // sessionsSending too: a scheduled turn can complete before its send settles,
    // and the session's next due row would then interrupt this queued turn.
    return chatRunRegistry.isProcessing(sessionId) || sessionsSending.has(sessionId);
}
/**
 * Sends a claimed queued turn into the process a finished turn left held open
 * for background work. It goes the moment the turn ends, as promised, instead
 * of after all that work (up to the runtime's 30 idle minutes); the work is not
 * stopped. When no live process takes it the message goes back to the queue.
 */
async function steerClaimedQueuedMessage(candidate, message, runtime) {
    let steered = false;
    try {
        steered = await steerDetachedChatMessage({
            sessionId: candidate.sessionId,
            content: message.content,
            attachments: message.attachments,
        }, { runtime });
    }
    catch (error) {
        logPassFailure(error);
    }
    if (steered) {
        sessionDraftsDb.deleteEmptyDraft(candidate.userId, candidate.sessionId);
    }
    else {
        // shortcut: a refused steer is retried on every poll and run-settled event; add a cooldown if a stale background-work entry ever makes that noisy.
        sessionDraftsDb.restoreQueuedMessage(candidate);
    }
}
/**
 * Sends every persisted queued turn whose session is currently idle.
 *
 * With a `sessionId`, only that session's queued turn is looked at: a run that
 * settles can only have unblocked its own session.
 */
export async function dispatchQueuedMessages(runtime, sessionId) {
    const candidates = sessionDraftsDb.listQueuedMessages(sessionId);
    let claimed = 0;
    await Promise.all(candidates.map(async (candidate) => {
        if (isSessionBusy(candidate.sessionId)) {
            return;
        }
        // A turn that ended with background work still going: steer into its held
        // process. A slash command is a turn of its own, so it still waits for the
        // work to finish.
        let heldMessage = null;
        if (runtime.hasBackgroundWork(candidate.sessionId)) {
            heldMessage = readQueuedChatMessage(candidate.queuedMessage);
            if (!heldMessage || heldMessage.content.trimStart().startsWith('/')) {
                return;
            }
        }
        if (!sessionDraftsDb.claimQueuedMessage(candidate)) {
            return;
        }
        claimed += 1;
        if (heldMessage) {
            await steerClaimedQueuedMessage(candidate, heldMessage, runtime);
            return;
        }
        await sendClaimedQueuedMessage(candidate, runtime);
    }));
    return claimed;
}
/** Records why a claimed message did not go, and shows it on its session's banner. */
function recordFailure(row, reason) {
    scheduledMessagesDb.markFailed(row.id, reason);
    announceScheduledMessagesChanged(row.session_id);
}
async function sendClaimedMessage(row, runtime) {
    try {
        // "Try again" after a limit reset (hub-options) is a courtesy, not a promise: when
        // the user already went on in that chat, it must not abort their run.
        const { resumeAfterLimit, ...options } = readOptions(row.options);
        const result = await runDetachedChatTurn({
            sessionId: row.session_id,
            userId: row.user_id,
            content: row.content,
            options,
            // The user picked this time on purpose; a run that happens to be going
            // is aborted so the scheduled message lands when it was due, instead
            // of being recorded as "not sent — session was busy".
            interruptActiveRun: !resumeAfterLimit,
        }, { runtime });
        // Recorded rather than retried, and recorded whether the run never started
        // (deleted session, unavailable provider) or started and then failed.
        // Silently dropping a message the user scheduled is worse than telling
        // them it did not go.
        if (!result.started || result.error) {
            recordFailure(row, result.error ?? 'The session was unavailable when this was due.');
        }
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        recordFailure(row, message);
    }
}
/**
 * Sends every message whose time has come and returns how many it handled.
 *
 * Exported so a test can drive one pass without waiting on the timer.
 */
export async function dispatchDueScheduledMessages(runtime, now = new Date()) {
    // Claimed before any of them runs, so a long turn cannot let the next poll
    // pick the same message up again.
    const due = scheduledMessagesDb.claimDue(now, sessionsSending);
    if (due.length === 0) {
        return 0;
    }
    // The claim already recorded them as sent, so their banners come down now,
    // as the turns start, rather than once the last turn has finished.
    for (const sessionId of new Set(due.map((row) => row.session_id))) {
        announceScheduledMessagesChanged(sessionId);
    }
    // Sessions side by side, since a turn can stay open a long time (see
    // runDispatchPass). A session's rows that were due at `now` go one after
    // another in this pass, each claimed only when the earlier send ends, so
    // none is recorded as sent while it still waits and no poll gap opens
    // between them. A turn the user starts meanwhile is still interrupted, as
    // any scheduled send interrupts the active run.
    // shortcut: a session's next row waits for the whole earlier send, background work included (the runtime ends that hold after 30 idle minutes); interrupt instead if timeliness matters more.
    let sent = 0;
    await Promise.all(due.map(async (first) => {
        const sessionId = first.session_id;
        sessionsSending.add(sessionId);
        try {
            let row = first;
            while (row) {
                await sendClaimedMessage(row, runtime);
                sent += 1;
                row = scheduledMessagesDb.claimNextDue(sessionId, now);
                if (row)
                    announceScheduledMessagesChanged(sessionId);
            }
        }
        catch (error) {
            logPassFailure(error);
        }
        finally {
            sessionsSending.delete(sessionId);
            // A run that settled while this session's sends were going was skipped
            // by the run-settled listener (isSessionBusy), so the queued turn it
            // unblocked goes now instead of waiting for the next poll.
            if (unsubscribeRunSettled) {
                void dispatchQueuedMessages(runtime, sessionId).catch(logPassFailure);
            }
        }
    }));
    return sent;
}
function logPassFailure(error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[ScheduledMessages] Dispatch pass failed', { error: message });
}
/**
 * One poll's work. A send waits for its whole turn, and a Claude turn that
 * leaves background work running (a Monitor, say) stays open until that work
 * reports back, so passes must not wait on each other: claims are
 * transactional, and a queued turn skips a session that is still busy.
 *
 * Exported so a test can drive overlapping passes.
 */
export function runDispatchPass(runtime) {
    return Promise.all([
        // First, so a due send that starts a run at once has registered it before
        // the queued pass checks whether that session is busy.
        dispatchDueScheduledMessages(runtime).catch(logPassFailure),
        dispatchQueuedMessages(runtime).catch(logPassFailure),
    ]).then(() => undefined);
}
/**
 * Starts the poll that sends scheduled messages.
 *
 * The schedule lives in the database, so a message stays scheduled across a
 * restart and one that came due while the server was down is sent on the first
 * poll after it comes back, rather than being skipped.
 */
export function initializeScheduledMessageDispatcher(runtime) {
    if (pollTimer) {
        return;
    }
    const poll = () => {
        void runDispatchPass(runtime);
    };
    pollTimer = setInterval(poll, POLL_INTERVAL_MS);
    // Never keep the process alive just to poll for scheduled messages.
    pollTimer.unref?.();
    // Runs once per start, after a crash or restart: chats cut off mid-turn continue by themselves.
    resumeInterruptedChats();
    // A message queued during a turn is sent as soon as that turn ends. Without
    // this the only sender is the poll above, so the user watches an idle
    // session for up to POLL_INTERVAL_MS before their queued turn starts — the
    // frontend deliberately does not send it ("the VPS dispatcher owns sending",
    // useChatComposerState.ts). `dispatchQueuedMessages` re-checks `isSessionBusy`
    // (which also covers a session whose scheduled sends are still going) and
    // claims transactionally, so racing with the poll is harmless. Scoped to
    // the settled session, so several runs ending together do not each rescan
    // every queued turn.
    unsubscribeRunSettled = onRunSettled((appSessionId) => {
        void dispatchQueuedMessages(runtime, appSessionId).catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            console.error('[ScheduledMessages] Run-settled dispatch failed', { error: message });
        });
    });
    // A message queued while the session cannot take a new turn but can take a
    // steer (its turn ended, its process is held for background work) goes at once.
    unsubscribeQueued = sessionDraftsDb.onQueuedMessage((scope) => {
        void dispatchQueuedMessages(runtime, scope).catch(logPassFailure);
    });
    // Catch up on anything that came due while the server was not running.
    poll();
}
export function closeScheduledMessageDispatcher() {
    if (unsubscribeQueued) {
        unsubscribeQueued();
        unsubscribeQueued = null;
    }
    if (unsubscribeRunSettled) {
        unsubscribeRunSettled();
        unsubscribeRunSettled = null;
    }
    if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
    }
}
//# sourceMappingURL=scheduled-message-dispatcher.service.js.map