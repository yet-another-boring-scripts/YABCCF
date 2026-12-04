import { createNormalizedMessage } from '../../shared/utils.js';
import { providerRuntimeService } from '../providers/services/provider-runtime.service.js';
import { chatRunRegistry, onRunSettled } from '../websocket/services/chat-run-registry.service.js';

// A background subagent's answer becomes a message in the chat that started it. A busy chat gets it when its
// current run ends, so the answer never interrupts a turn.
const queued = new Map(); // parent app session id -> deliveries waiting for it

/** Queues one answer for the chat that started the subagent, and sends it now if that chat is idle. */
export function deliverToParent(delivery) {
    const list = queued.get(delivery.sessionId) ?? [];
    list.push(delivery);
    queued.set(delivery.sessionId, list);
    void flush(delivery.sessionId);
}

async function flush(sessionId) {
    const list = queued.get(sessionId);
    if (!list?.length || chatRunRegistry.isProcessing(sessionId)) return;
    queued.delete(sessionId);
    const [first] = list;
    const text = list.map((delivery) => delivery.text).join('\n\n');
    const chatRun = chatRunRegistry.startRun({
        appSessionId: sessionId,
        provider: first.provider,
        providerSessionId: first.providerSessionId,
        connection: null,
        userId: first.userId,
    });
    if (!chatRun) {
        // Another run took the chat between the check and the start: the answer waits for that run to end.
        queued.set(sessionId, [...(queued.get(sessionId) ?? []), ...list]);
        return;
    }
    chatRun.writer.send(createNormalizedMessage({ kind: 'text', role: 'user', content: text, sessionId, provider: first.provider }));
    let exitCode = 0;
    try {
        await providerRuntimeService.run(first.provider, text, { sessionId, cwd: first.projectPath, projectPath: first.projectPath }, chatRun.writer);
    }
    catch (error) {
        exitCode = 1;
        chatRun.writer.send(createNormalizedMessage({ kind: 'error', content: error?.message || String(error), sessionId, provider: first.provider }));
    }
    finally {
        chatRunRegistry.completeRunIfCurrent(chatRun, { exitCode });
    }
}

onRunSettled((sessionId) => {
    void flush(sessionId);
});
