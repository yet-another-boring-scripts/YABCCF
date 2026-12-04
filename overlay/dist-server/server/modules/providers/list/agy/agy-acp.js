import spawn from 'cross-spawn';
import { createInterface } from 'node:readline';

export const AGY_NOT_SIGNED_IN = 'Antigravity is not signed in. Run `agy` in a terminal, sign in with Google, then try again.';

// Code the ACP server returns for any call made before sign-in ("Authentication required").
export const AGY_AUTH_REQUIRED = -32000;

/** Text of an agent message chunk, or null for any other ACP notification. */
export const agentChunkText = (message) => {
    const update = message?.params?.update;
    if (message?.method !== 'session/update' || update?.sessionUpdate !== 'agent_message_chunk') {
        return null;
    }
    return update.content?.type === 'text' ? update.content.text : null;
};

/** User-facing text for a failed ACP call. */
export const acpErrorText = (error) => (error.code === AGY_AUTH_REQUIRED ? AGY_NOT_SIGNED_IN : error.message);

/**
 * Starts `agy acp` and speaks JSON-RPC 2.0 over its stdio. Calls the agent makes to us
 * (requests with an id and a method) go to `onRequest`; notifications go to `onNotification`.
 */
export const startAcp = ({ cwd, onNotification = () => {}, onRequest = () => {} }) => {
    const child = spawn('agy', ['acp'], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const pending = new Map();
    let nextId = 1;
    let stderr = '';
    let closed = false;

    const failAll = (error) => {
        for (const { reject } of pending.values()) {
            reject(error);
        }
        pending.clear();
    };
    const send = (message) => {
        if (!closed) {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
        }
    };

    child.on('error', (error) => failAll(error.code === 'ENOENT' ? new Error('Antigravity CLI (agy) is not installed or not on PATH') : error));
    child.on('exit', () => failAll(new Error(stderr.trim() || 'agy exited')));
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    createInterface({ input: child.stdout }).on('line', (line) => {
        let message;
        try {
            message = JSON.parse(line);
        }
        catch {
            return;
        }
        if (message.id !== undefined && message.method) {
            onRequest(message, (result) => send({ id: message.id, result }));
        }
        else if (message.id !== undefined && pending.has(message.id)) {
            const { resolve, reject } = pending.get(message.id);
            pending.delete(message.id);
            if (message.error) {
                reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
            }
            else {
                resolve(message.result);
            }
        }
        else if (message.method) {
            onNotification(message);
        }
    });

    return {
        child,
        request(method, params) {
            return new Promise((resolve, reject) => {
                const id = nextId++;
                pending.set(id, { resolve, reject });
                send({ id, method, params });
            });
        },
        close() {
            closed = true;
            failAll(new Error('agy session closed'));
            child.kill();
        },
    };
};
