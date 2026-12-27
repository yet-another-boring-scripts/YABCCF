import fs from 'node:fs';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';

// The summary runs independently, so auto selects the lightest Claude 5 model.
export const COMPACTION_MODELS = ['auto', 'claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'];
const LIGHTEST_MODEL = 'claude-haiku-5-5';
const TAIL_BYTES = 4 * 1024 * 1024;
const CHUNK_CHARS = 300_000;
const TOOL_INPUT_CHARS = 300;
const TOOL_RESULT_CHARS = 500;
const PINNED_USERS = 20;
const PINNED_USER_CHARS = 400;
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const MAP_SKIP = new Set(['node_modules', 'dist', 'build', 'target', '__pycache__']);
const MAP_LINES = 120;
const INSTRUCTIONS = `You compact a coding chat so the work can continue in a new session. Write the summary in the language the user writes in. Keep exact names. Cover: the user's goal; every request and task as a numbered list marked done or open; decisions and constraints the user stated; files created or changed, with paths; errors and how they were fixed; the state at the end and the next step. Be brief: at most 700 words, one line per item, no code blocks. Do not invent anything and do not add advice.`;

/**
 * A summary model that is one of this server's custom records (say nemotron-3.5-nano): same endpoint and key, spoken in
 * Anthropic's /v1/messages form, which the OpenAI-style gateways behind such records also serve. Null if there is no such record.
 */
export async function customCompactionTarget(id) {
    if (!id || COMPACTION_MODELS.includes(id)) return null;
    const { providerModelsService } = await import('./provider-models.service.js'); // late: the provider registry imports this file's callers
    for (const provider of ['claude', 'codex']) {
        const env = providerModelsService.getCustomModelRuntimeEnv(provider, id);
        const base = env?.ANTHROPIC_BASE_URL || env?.OPENAI_BASE_URL;
        if (!base) continue;
        return {
            model: providerModelsService.getUpstreamModelId(provider, id),
            env: {
                ANTHROPIC_BASE_URL: base.replace(/\/v1\/?$/, ''), // the SDK appends /v1/messages itself
                ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.OPENAI_API_KEY || null,
                ANTHROPIC_AUTH_TOKEN: null,
            },
        };
    }
    return null;
}

export function resolveCompactionModel(configuredModel) {
    return configuredModel && COMPACTION_MODELS.includes(configuredModel) && configuredModel !== 'auto' ? configuredModel : LIGHTEST_MODEL;
}

export function readTranscriptTail(transcriptPath) {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
        const size = fs.fstatSync(fd).size;
        const length = Math.min(size, TAIL_BYTES);
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, size - length);
        return buffer.toString('utf8');
    }
    finally {
        fs.closeSync(fd);
    }
}

export function contextTokensFromTranscript(jsonl) {
    const lines = jsonl.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"usage"')) continue;
        let entry;
        try {
            entry = JSON.parse(lines[i]);
        }
        catch {
            // A tail read can start in the middle of a JSON line.
            continue;
        }
        const usage = entry.message?.usage;
        if (entry.type === 'assistant' && usage) {
            return (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
        }
    }
    return 0;
}

export function transcriptToText(jsonl) {
    const textParts = [];
    for (const line of jsonl.split('\n')) {
        if (!line.trim()) continue;
        let entry;
        try {
            entry = JSON.parse(line);
        }
        catch {
            continue;
        }
        const role = entry.message?.role;
        if (role !== 'user' && role !== 'assistant') continue;
        let parts = entry.message.content;
        if (typeof parts === 'string') parts = [{ type: 'text', text: parts }];
        if (!Array.isArray(parts)) continue;
        for (const part of parts) {
            if (part.type === 'text' && part.text) {
                textParts.push(`${role}: ${part.text}`);
            }
            else if (part.type === 'tool_use') {
                textParts.push(`assistant used ${part.name}: ${JSON.stringify(part.input ?? {}).slice(0, TOOL_INPUT_CHARS)}`);
            }
            else if (part.type === 'tool_result') {
                const text = typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? '');
                textParts.push(`tool result: ${text.slice(0, TOOL_RESULT_CHARS)}`);
            }
        }
    }
    return textParts.join('\n');
}

// Facts the summary must keep, as OpenCode's smart-compaction pins them: workspace, changed and read files,
// recent errors and the user's requests (first and latest, so a long chat keeps its first task and its last ones).
export function pinnedFactsFromTranscript(jsonl, cwd) {
    const modified = new Set();
    const read = new Set();
    const errors = [];
    const users = [];
    for (const line of jsonl.split('\n')) {
        if (!line.trim()) continue;
        let entry;
        try {
            entry = JSON.parse(line);
        }
        catch {
            continue;
        }
        const role = entry.message?.role;
        let parts = entry.message?.content;
        if (typeof parts === 'string') parts = [{ type: 'text', text: parts }];
        if (!Array.isArray(parts)) continue;
        for (const part of parts) {
            if (part.type === 'text' && role === 'user' && part.text && !part.text.startsWith('<')) {
                users.push(part.text.slice(0, PINNED_USER_CHARS));
            }
            else if (part.type === 'tool_use') {
                const file = part.input?.file_path || part.input?.notebook_path;
                if (file && EDIT_TOOLS.has(part.name)) modified.add(file);
                else if (file && part.name === 'Read') read.add(file);
            }
            else if (part.type === 'tool_result' && part.is_error) {
                const text = typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? '');
                errors.push(text.split(/\r?\n/)[0].slice(0, 180));
            }
        }
    }
    const lines = [
        '[PINNED FACTS TO PRESERVE IN THE SUMMARY]',
        'Keep these exact facts in the summary:',
        `- Workspace: ${cwd}`,
    ];
    if (modified.size) lines.push(`- Changed files (${modified.size}): ${[...modified].slice(-25).join(', ')}`);
    if (read.size) lines.push(`- Key files read: ${[...read].slice(-12).join(', ')}`);
    if (errors.length) {
        lines.push('- Recent errors:');
        for (const error of errors.slice(-4)) lines.push(`  * ${error}`);
    }
    if (users.length) {
        const pinned = users.length <= PINNED_USERS ? users : [users[0], ...users.slice(-(PINNED_USERS - 1))];
        lines.push("- The user's requests (first and latest):");
        for (const request of pinned) lines.push(`  * "${request}"`);
    }
    return lines.join('\n');
}

// Two levels of the workspace, so the new session starts oriented without scanning the whole project again.
export function projectMap(root) {
    const out = [];
    const walk = (dir, depth, indent) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (out.length >= MAP_LINES) return;
            if (entry.name.startsWith('.') || MAP_SKIP.has(entry.name)) continue;
            if (entry.isDirectory()) {
                out.push(`${indent}${entry.name}/`);
                if (depth < 2) walk(path.join(dir, entry.name), depth + 1, `${indent}  `);
            }
            else {
                out.push(`${indent}${entry.name}`);
            }
        }
    };
    walk(root, 1, '');
    if (out.length === 0) return '';
    if (out.length >= MAP_LINES) out.push('...');
    return ['[PROJECT MAP after compaction: use it instead of scanning the project again]', ...out].join('\n');
}

export function splitChunks(text, size = CHUNK_CHARS) {
    const chunks = [];
    for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
    return chunks;
}

async function ask(prompt, options) {
    let answer = null;
    // Do not persist the summary run as a chat in the sidebar.
    const run = query({ prompt, options: { ...options, tools: [], maxTurns: 1, settingSources: [], persistSession: false } });
    for await (const message of run) {
        if (message.type !== 'result') continue;
        if (message.is_error || message.subtype !== 'success') {
            throw new Error(`Compaction run failed: ${message.subtype}`);
        }
        answer = message.result;
    }
    if (typeof answer !== 'string' || !answer.trim()) {
        throw new Error('The compaction model returned an empty summary.');
    }
    return answer.trim();
}

export async function summarizeTranscript({ jsonl, model, cwd, env }) {
    const text = transcriptToText(jsonl);
    if (!text.trim()) throw new Error('The chat has no text to compact.');
    const options = { model, cwd, env };
    const facts = pinnedFactsFromTranscript(jsonl, cwd);
    const summaries = [];
    for (const chunk of splitChunks(text)) {
        summaries.push(await ask(`${INSTRUCTIONS}\n\n${facts}\n\n<transcript>\n${chunk}\n</transcript>`, options));
    }
    if (summaries.length === 1) return summaries[0];
    const merged = summaries.map((summary, i) => `<part ${i + 1}>\n${summary}\n</part>`).join('\n');
    return ask(`${INSTRUCTIONS}\n\n${facts}\n\nThe chat was summarized in parts. Merge these part summaries into one summary.\n\n${merged}`, options);
}

export function withCompactedContext(summary, model, prompt, map = '') {
    return `[Earlier part of this chat, compacted by ${model}. Continue from it.]\n<summary>\n${summary}\n</summary>${map ? `\n\n${map}` : ''}\n\n${prompt}`;
}
