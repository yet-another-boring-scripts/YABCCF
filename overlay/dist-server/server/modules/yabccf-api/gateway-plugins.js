// Gateway plugins: every *.mjs in ~/.cloudcli/gateway-plugins (or $YABCCF_PLUGINS) may export default { onUpstreamError(ctx) }.
// ctx = { status, text, key, model }. Return 'kill' (the key is removed from the model for good), { cooldown: ms } (skip the key
// for a while) or nothing. Either answer makes the gateway try the model's next key. A changed file is reloaded on its next use.
// The plugins live on the server only, so provider-specific error texts stay out of the repository.
import { readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getConnection } from '../database/index.js';
import { splitKeys } from '../providers/services/key-list.js';

const dir = () => process.env.YABCCF_PLUGINS || path.join(os.homedir(), '.cloudcli', 'gateway-plugins');
const loaded = new Map(); // file -> { mtime, plugin }

async function plugins() {
    let files;
    try { files = readdirSync(dir()).filter((name) => name.endsWith('.mjs')).sort(); }
    catch { return []; }
    const found = [];
    for (const name of files) {
        const file = path.join(dir(), name);
        try {
            const mtime = statSync(file).mtimeMs;
            if (loaded.get(file)?.mtime !== mtime) loaded.set(file, { mtime, plugin: (await import(`${pathToFileURL(file).href}?v=${mtime}`)).default });
            found.push(loaded.get(file).plugin);
        }
        catch (error) { console.warn(`[yabccf-api] plugin ${name}: ${error.message}`); }
    }
    return found;
}

export async function onUpstreamError(ctx) {
    for (const plugin of await plugins()) {
        try {
            const answer = await plugin?.onUpstreamError?.(ctx);
            if (answer) return answer;
        }
        catch (error) { console.warn(`[yabccf-api] plugin failed: ${error.message}`); }
    }
    return null;
}

/** Takes a dead key out of the model's key field (the rest of the config stays as it is). */
export function killKey(record, key) {
    const db = getConnection();
    const row = db.prepare('SELECT config_json FROM provider_models WHERE id = ?').get(record.recordId);
    if (!row?.config_json) return;
    const config = JSON.parse(row.config_json);
    config.apiKey = splitKeys(config.apiKey).filter((item) => item !== key).join(', ');
    db.prepare('UPDATE provider_models SET config_json = ? WHERE id = ?').run(JSON.stringify(config), record.recordId);
    console.warn(`[yabccf-api] key ...${key.slice(-4)} removed from ${record.modelId}`);
}
