import fs from 'node:fs';
import { query } from '@anthropic-ai/claude-agent-sdk';

// Compaction runs in its own chat, so the summary is written by the lightest model of the Claude 5 family.
export const COMPACTION_MODELS = ['auto', 'claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'];
const LIGHTEST_MODEL = 'claude-haiku-5-5';
const TAIL_BYTES = 4 * 1024 * 1024;
const CHUNK_CHARS = 300_000;
const TOOL_INPUT_CHARS = 300;
const TOOL_RESULT_CHARS = 500;
const INSTRUCTIONS = `You compact a coding chat so the work can continue in a new session. Write the summary in the language the user writes in. Keep exact names. Cover: the user's goal; every request and task as a numbered list marked done or open; decisions and constraints the user stated; files created or changed, with paths; errors and how they were fixed; the state at the end and the next step. Do not invent anything and do not add advice.`;

export function resolveCompactionModel(setting) {
    return setting && COMPACTION_MODELS.includes(setting) && setting !== 'auto' ? setting : LIGHTEST_MODEL;
}

// Reads only the end of a transcript: the context a chat is using now is in its last request.
export function readTranscriptTail(file) {
    const fd = fs.openSync(file, 'r');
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

// Tokens of the last assistant request: fresh input plus cached input, the same count Claude Code compacts on.
export function contextTokensFromTranscript(jsonl) {
    const lines = jsonl.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"usage"')) continue;
        let entry;
        try {
            entry = JSON.parse(lines[i]);
        }
        catch {
            continue; // the first line of a tail read is usually cut in the middle
        }
        const usage = entry.message?.usage;
        if (entry.type === 'assistant' && usage) {
            return (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
        }
    }
    return 0;
}

// Plain text of the whole chat: user and assistant text, short tool calls and short tool results.
export function transcriptToText(jsonl) {
    const out = [];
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
        const content = entry.message.content;
        const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
        for (const part of parts) {
            if (part.type === 'text' && part.text) {
                out.push(`${role}: ${part.text}`);
            }
            else if (part.type === 'tool_use') {
                out.push(`assistant used ${part.name}: ${JSON.stringify(part.input ?? {}).slice(0, TOOL_INPUT_CHARS)}`);
            }
            else if (part.type === 'tool_result') {
                const text = typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? '');
                out.push(`tool result: ${text.slice(0, TOOL_RESULT_CHARS)}`);
            }
        }
    }
    return out.join('\n');
}

export function splitChunks(text, size = CHUNK_CHARS) {
    const chunks = [];
    for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
    return chunks;
}

// One run with no tools and no CLAUDE.md, so the chat's own context does not leak into the summary.
async function ask(prompt, { model, cwd, env }) {
    let answer = null;
    const run = query({ prompt, options: { model, cwd, env, tools: [], maxTurns: 1, settingSources: [] } });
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

// Long chats are summarized part by part, then the part summaries are merged, so the whole chat is covered.
export async function summarizeTranscript({ jsonl, model, cwd, env }) {
    const text = transcriptToText(jsonl);
    if (!text.trim()) throw new Error('The chat has no text to compact.');
    const parts = [];
    for (const chunk of splitChunks(text)) {
        parts.push(await ask(`${INSTRUCTIONS}\n\n<transcript>\n${chunk}\n</transcript>`, { model, cwd, env }));
    }
    if (parts.length === 1) return parts[0];
    const merged = parts.map((part, i) => `<part ${i + 1}>\n${part}\n</part>`).join('\n');
    return ask(`${INSTRUCTIONS}\n\nThe chat was summarized in parts. Merge these part summaries into one summary.\n\n${merged}`, { model, cwd, env });
}

export function withCompactedContext(summary, model, prompt) {
    return `[Earlier part of this chat, compacted by ${model}. Continue from it.]\n<summary>\n${summary}\n</summary>\n\n${prompt}`;
}
