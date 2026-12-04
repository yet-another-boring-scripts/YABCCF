import os from 'node:os';
import { probeCliVersion } from '../../../../shared/utils.js';
import { AGY_NOT_SIGNED_IN, acpErrorText, startAcp } from './agy-acp.js';

const STATUS_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 15_000;
let cached = null;

/** Sign-in is checked by asking `agy acp` for a session: without a sign-in the server refuses it. */
const probeSignIn = async () => {
    const acp = startAcp({ cwd: os.tmpdir() });
    const timer = setTimeout(() => acp.close(), PROBE_TIMEOUT_MS);
    try {
        await acp.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
        await acp.request('session/new', { cwd: os.tmpdir(), mcpServers: [] });
        return { authenticated: true, error: undefined };
    }
    catch (error) {
        return { authenticated: false, error: acpErrorText(error) };
    }
    finally {
        clearTimeout(timer);
        acp.close();
    }
};

/** Antigravity CLI (agy) installation and sign-in status. Login itself is done in the terminal. */
export class AgyProviderAuth {
    checkInstalled() {
        return probeCliVersion('agy');
    }

    async getStatus() {
        const { installed, version: installedVersion } = this.checkInstalled();
        if (!installed) {
            return { installed, provider: 'agy', installedVersion, authenticated: false, email: null, method: null, error: 'Antigravity CLI (agy) is not installed' };
        }
        if (!cached || Date.now() - cached.at > STATUS_TTL_MS) {
            cached = { at: Date.now(), login: await probeSignIn() };
        }
        const { login } = cached;
        return {
            installed,
            provider: 'agy',
            installedVersion,
            authenticated: login.authenticated,
            email: null,
            method: login.authenticated ? 'antigravity' : null,
            error: login.authenticated ? undefined : login.error || AGY_NOT_SIGNED_IN,
        };
    }
}
