import { createCompleteMessage, createNormalizedMessage } from '../../../../shared/utils.js';
import { acpErrorText, agentChunkText, startAcp } from './agy-acp.js';

const PROVIDER = 'agy';
// App session id -> the running `agy acp` process for that chat.
const activeSessions = new Map();

/**
 * Runs one prompt through `agy acp`. Antigravity's own agent does the work; this only relays
 * its chunks to the chat. Permission requests are refused, so tools that need approval stop.
 */
// shortcut: tool permissions are always refused, add a chat prompt when agy needs approval
async function run(command, options = {}, writer, context) {
    const cwd = options.cwd || options.projectPath || process.cwd();
    const appSessionId = options.sessionId ?? null;
    let agySessionId = null;
    let aborted = false;

    const acp = startAcp({
        cwd,
        onNotification(message) {
            const text = agentChunkText(message);
            if (text) {
                writer.send(createNormalizedMessage({ kind: 'stream_delta', content: text, sessionId: agySessionId, provider: PROVIDER }));
            }
        },
        onRequest(message, reply) {
            if (message.method === 'session/request_permission') {
                reply({ outcome: { outcome: 'cancelled' } });
            }
        },
    });
    if (appSessionId) {
        activeSessions.set(appSessionId, { acp, markAborted: () => { aborted = true; } });
    }

    try {
        await acp.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
        const resumeId = context.resolveProviderSessionId(appSessionId);
        if (resumeId) {
            await acp.request('session/load', { sessionId: resumeId, cwd, mcpServers: [] });
            agySessionId = resumeId;
        }
        else {
            agySessionId = (await acp.request('session/new', { cwd, mcpServers: [] })).sessionId;
            writer.send(createNormalizedMessage({ kind: 'session_created', newSessionId: agySessionId, sessionId: agySessionId, provider: PROVIDER }));
        }
        const result = await acp.request('session/prompt', { sessionId: agySessionId, prompt: [{ type: 'text', text: command }] });
        writer.send(createNormalizedMessage({ kind: 'stream_end', sessionId: agySessionId, provider: PROVIDER }));
        writer.send(createCompleteMessage({ provider: PROVIDER, sessionId: agySessionId, exitCode: 0, aborted: aborted || result?.stopReason === 'cancelled' }));
    }
    catch (error) {
        if (!aborted) {
            writer.send(createNormalizedMessage({ kind: 'error', content: acpErrorText(error), sessionId: agySessionId || appSessionId, provider: PROVIDER }));
        }
        writer.send(createCompleteMessage({ provider: PROVIDER, sessionId: agySessionId || appSessionId, exitCode: 1, aborted }));
    }
    finally {
        acp.close();
        if (appSessionId) {
            activeSessions.delete(appSessionId);
        }
    }
}

function abort(sessionId) {
    const active = activeSessions.get(sessionId);
    if (!active) {
        return false;
    }
    // The run's catch writes the terminal complete (aborted: true) once the process is gone.
    active.markAborted();
    activeSessions.delete(sessionId);
    active.acp.close();
    return true;
}

export const agyRuntime = { run, abort };
