import crypto from 'node:crypto';
import { appConfigDb } from '../../../modules/database/index.js';
import { AppError } from '../../../shared/utils.js';

const PROMPT_VAULT_KEY = 'prompt_vault:v1';

const DEFAULT_PROMPTS = [
    {
        id: 'pv-review',
        title: '🔍 Deep Code Review',
        category: 'Code',
        content: 'Review the latest changes carefully for bugs, security issues, race conditions, and edge cases. Report findings ordered by severity with exact file paths and minimal fixes.',
    },
    {
        id: 'pv-pc-shot',
        title: '🖥️ Inspect PC Screen',
        category: 'Windows PC',
        content: 'Take a screenshot of my Windows PC using take_screenshot and check the active window using get_active_window, then tell me what you see and help with the current task.',
    },
    {
        id: 'pv-vps-health',
        title: '🩺 VPS & Docker Audit',
        category: 'DevOps',
        content: 'Check VPS disk space, memory, running Docker containers, listening ports, and recent errors. Summarize any warnings or recommendations concisely.',
    },
    {
        id: 'pv-debug',
        title: '🐛 Root-Cause Debug',
        category: 'Code',
        content: 'Reproduce the issue first, inspect logs/runtime state to isolate the exact root cause, apply the minimal fix, and verify with tests.',
    },
    {
        id: 'pv-tests',
        title: '🧪 Write & Run Tests',
        category: 'QA',
        content: 'Write comprehensive unit and integration tests covering happy paths and edge cases for this feature, run them, and confirm everything passes.',
    },
];

const safeJsonParse = (raw, fallback) => {
    if (!raw || typeof raw !== 'string')
        return fallback;
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
};

const readVault = () => {
    const raw = appConfigDb.get(PROMPT_VAULT_KEY);
    if (!raw) {
        appConfigDb.set(PROMPT_VAULT_KEY, JSON.stringify(DEFAULT_PROMPTS));
        return [...DEFAULT_PROMPTS];
    }
    const parsed = safeJsonParse(raw, []);
    return Array.isArray(parsed) ? parsed : [];
};

const writeVault = (items) => {
    appConfigDb.set(PROMPT_VAULT_KEY, JSON.stringify(items));
};

export const promptVaultService = {
    listPrompts() {
        return readVault();
    },

    createPrompt(payload = {}) {
        const title = String(payload.title || '').trim();
        const content = String(payload.content || '').trim();
        if (!title || !content) {
            throw new AppError('Prompt title and content are required.', { code: 'INVALID_PROMPT', statusCode: 400 });
        }
        const items = readVault();
        const item = {
            id: `pv-${crypto.randomBytes(4).toString('hex')}`,
            title: title.slice(0, 80),
            category: String(payload.category || 'Custom').trim().slice(0, 40) || 'Custom',
            content,
            createdAt: new Date().toISOString(),
        };
        items.unshift(item);
        writeVault(items);
        return item;
    },

    deletePrompt(promptId) {
        const items = readVault();
        const idx = items.findIndex((p) => p.id === promptId);
        if (idx === -1) {
            throw new AppError('Prompt not found.', { code: 'PROMPT_NOT_FOUND', statusCode: 404 });
        }
        const [removed] = items.splice(idx, 1);
        writeVault(items);
        return removed;
    },
};
