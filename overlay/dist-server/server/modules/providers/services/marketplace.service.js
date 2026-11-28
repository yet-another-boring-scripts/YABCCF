import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { scanPlugins } from '../../../modules/plugins/plugin-registry.service.js';
import { providerMcpService } from '../../../modules/providers/services/mcp.service.js';
import { providerSkillsService } from '../../../modules/providers/services/skills.service.js';
import { AppError } from '../../../shared/utils.js';

const getClaudeHomeDir = () => {
    const home = os.homedir();
    return home && home !== '/root' ? home : '/home/dev';
};

const CATALOG = [
    // --- MCP Plugins ---
    {
        id: 'mcp-context7',
        kind: 'mcp',
        name: 'context7',
        title: 'Context7 Live Docs',
        category: 'Docs & Research',
        description: 'Fetches up-to-date official documentation & code examples for any library directly into Claude.',
        tags: ['docs', 'upstash', 'popular'],
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp'],
    },
    {
        id: 'mcp-sequential-thinking',
        kind: 'mcp',
        name: 'sequential-thinking',
        title: 'Sequential Thinking',
        category: 'Reasoning',
        description: 'Structured multi-step reasoning scratchpad for complex debugging and architecture tasks.',
        tags: ['reasoning', 'official'],
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    },
    {
        id: 'mcp-playwright',
        kind: 'mcp',
        name: 'playwright',
        title: 'Playwright Browser MCP',
        category: 'Web & Browser',
        description: 'Control headless Chromium, inspect DOM, click elements, run E2E checks, and capture screenshots.',
        tags: ['browser', 'automation', 'qa'],
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@playwright/mcp@latest'],
    },
    {
        id: 'mcp-fetch',
        kind: 'mcp',
        name: 'fetch',
        title: 'Web Fetch MCP',
        category: 'Web & Browser',
        description: 'Cleanly fetch web pages, APIs, and convert HTML articles into readable Markdown for LLM context.',
        tags: ['http', 'markdown', 'official'],
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-server-fetch'],
    },
    {
        id: 'mcp-memory',
        kind: 'mcp',
        name: 'memory',
        title: 'Knowledge Graph Memory',
        category: 'Productivity',
        description: 'Persistent local entity-relation memory across Claude sessions on this server.',
        tags: ['memory', 'official'],
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
    },
    {
        id: 'mcp-github',
        kind: 'mcp',
        name: 'github',
        title: 'GitHub MCP',
        category: 'Code & Git',
        description: 'Read/create issues, pull requests, branches, and search repositories via GitHub API.',
        tags: ['git', 'github', 'pr'],
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        envHints: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
    },
    {
        id: 'mcp-filesystem',
        kind: 'mcp',
        name: 'filesystem-workspaces',
        title: 'Workspaces Filesystem MCP',
        category: 'Productivity',
        description: 'Official MCP filesystem server scoped to /workspaces & /home/dev.',
        tags: ['files', 'official'],
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspaces'],
    },
    {
        id: 'mcp-puppeteer',
        kind: 'mcp',
        name: 'puppeteer',
        title: 'Puppeteer MCP',
        category: 'Web & Browser',
        description: 'Lightweight Chrome automation & page evaluation MCP server.',
        tags: ['browser', 'chrome'],
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-puppeteer'],
    },
    {
        id: 'mcp-postgres',
        kind: 'mcp',
        name: 'postgres',
        title: 'PostgreSQL Inspector MCP',
        category: 'Databases',
        description: 'Inspect PostgreSQL schemas and run read-only SQL diagnostics.',
        tags: ['sql', 'postgres', 'db'],
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://localhost/postgres'],
        envHints: ['POSTGRES_URL'],
    },

    // --- Curated Skills (SKILL.md) ---
    {
        id: 'skill-code-reviewer',
        kind: 'skill',
        name: 'code-reviewer',
        title: 'Senior Code Reviewer',
        category: 'Code & Git',
        description: 'Rigorous PR & diff review checking security, race conditions, N+1 queries, and edge cases.',
        tags: ['review', 'security'],
        skillContent: `---
name: code-reviewer
description: Perform a thorough senior-level security, correctness, and performance review on code or diffs.
---

# Senior Code Reviewer

When invoked, inspect the target files or git diff carefully:
1. **Correctness & Edge Cases**: null/undefined handling, boundary values, async/race conditions, error swallowing.
2. **Security**: injection (SQL/shell/XSS), auth/permission gaps, hardcoded secrets, path traversal.
3. **Performance**: unbounded loops, redundant DB/network calls, memory leaks.
4. **Output Format**: list findings ordered by severity (Critical -> High -> Medium -> Low) with exact file:line references and concrete fixes.
`,
    },
    {
        id: 'skill-systematic-debugger',
        kind: 'skill',
        name: 'systematic-debugger',
        title: 'Systematic Root-Cause Debugger',
        category: 'Code & Git',
        description: '5-step scientific debugging protocol: reproduce -> isolate -> trace -> fix -> regression verify.',
        tags: ['debug', 'workflow'],
        skillContent: `---
name: systematic-debugger
description: Debug failures methodically without guessing by reproducing, isolating root cause, and verifying the fix.
---

# Systematic Root-Cause Debugger

Follow this strict loop:
1. **Reproduce**: run the failing command/request and capture the exact error and stack trace.
2. **Trace State**: inspect logs, env vars, and actual runtime inputs at the failure boundary.
3. **Hypothesize & Isolate**: form one minimal hypothesis and test it directly before editing code.
4. **Minimal Fix**: patch only the root cause; avoid unrelated refactoring.
5. **Verify**: re-run the exact reproduction + adjacent tests to prove zero regressions.
`,
    },
    {
        id: 'skill-windows-ops',
        kind: 'skill',
        name: 'windows-ops',
        title: 'Windows PC & Screen Operator',
        category: 'Automation',
        description: 'Uses cloudcli-pc MCP tools (take_screenshot, get_active_window, run_powershell, ssh_node) cleanly.',
        tags: ['windows', 'mcp', 'screenshot'],
        skillContent: `---
name: windows-ops
description: Operate the user's live Windows PC via cloudcli-pc MCP tools including screenshots, active window, PowerShell, and node SSH.
---

# Windows PC & Screen Operator

You have access to the user's live Windows PC through the \`cloudcli-pc\` MCP server:
- Use \`take_screenshot\` when you need to visually inspect what is currently on the user's desktop, IDE, or browser.
- Use \`get_active_window\` to check open window titles before taking actions.
- Use \`list_roots\`, \`list_directory\`, \`read_text\`, \`write_text\` for file operations on Windows drives.
- Use \`run_powershell\` for non-interactive Windows tasks (always keep output concise).
- Use \`ssh_node\` for pinned SSH execution on \`paris\`, \`germany\`, \`esping\`, or \`poland\`.
`,
    },
    {
        id: 'skill-vps-hardening-audit',
        kind: 'skill',
        name: 'vps-hardening-audit',
        title: 'VPS & Docker Security Auditor',
        category: 'Automation',
        description: 'Audits Linux ports, UFW, SSH, systemd, Docker containers, disk usage, and memory health.',
        tags: ['devops', 'docker', 'security'],
        skillContent: `---
name: vps-hardening-audit
description: Audit VPS health, open ports, Docker containers, systemd services, disk space, and security posture.
---

# VPS & Docker Security Auditor

Check systematically:
1. Listening ports (\`ss -tulpn\`) vs firewall rules (\`ufw status\`).
2. Running Docker containers, restart counts, healthchecks, and disk usage (\`df -h\`, \`docker system df\`).
3. Failed systemd services (\`systemctl --failed\`) and recent OOM/auth errors in journalctl.
4. Provide a concise prioritized checklist of findings and safe remediation commands.
`,
    },
    {
        id: 'skill-api-architect',
        kind: 'skill',
        name: 'api-architect',
        title: 'API & Schema Architect',
        category: 'Code & Git',
        description: 'Designs clean REST/WebSocket endpoints, validation schemas, SQLite/SQL migrations, and error contracts.',
        tags: ['architecture', 'api'],
        skillContent: `---
name: api-architect
description: Design consistent REST/WebSocket APIs, validation contracts, and backwards-compatible DB schemas.
---

# API & Schema Architect

When designing or refactoring APIs:
1. Check existing route patterns, auth middleware, and error wrappers first.
2. Validate every input explicitly and return structured 4xx errors.
3. Never expose secrets/API keys in GET responses (return \`hasApiKey: true\` booleans instead).
4. Ensure migrations are idempotent and backwards-compatible.
`,
    },
    {
        id: 'skill-test-writer',
        kind: 'skill',
        name: 'test-writer',
        title: 'Automated Test Engineer',
        category: 'Code & Git',
        description: 'Writes focused unit and integration tests covering happy paths, edge cases, and failure modes.',
        tags: ['testing', 'qa'],
        skillContent: `---
name: test-writer
description: Write fast, deterministic unit and integration tests matching the project's test runner.
---

# Automated Test Engineer

1. Inspect existing tests in the repository to match assertions, fixtures, and conventions.
2. Cover normal behavior, boundary inputs, auth/permission errors, and upstream timeouts/429s.
3. Run the test suite after writing tests and confirm every test passes cleanly.
`,
    },
    {
        id: 'skill-research-brief',
        kind: 'skill',
        name: 'research-brief',
        title: 'Deep Technical Research Brief',
        category: 'Docs & Research',
        description: 'Produces structured comparisons with trade-offs, compatibility checks, and clear recommendations.',
        tags: ['research', 'analysis'],
        skillContent: `---
name: research-brief
description: Synthesize technical research into an actionable decision brief with trade-offs and concrete next steps.
---

# Deep Technical Research Brief

Structure research output concisely:
1. **TL;DR Recommendation** (1-2 sentences).
2. **Comparison Table** (criteria, pros, cons, cost/complexity).
3. **Gotchas & Constraints** verified against the actual environment.
4. **Implementation Plan** ready for execution.
`,
    },
];

const listInstalledSkillsRaw = async () => {
    try {
        return await providerSkillsService.listProviderSkills('claude');
    }
    catch {
        return [];
    }
};

const listInstalledMcpRaw = async () => {
    try {
        return await providerMcpService.listProviderMcpServers('claude');
    }
    catch {
        return {};
    }
};

const extractInstalledMcpNames = (mcpData) => {
    const names = new Set();
    const walk = (obj) => {
        if (!obj || typeof obj !== 'object')
            return;
        if (Array.isArray(obj)) {
            for (const item of obj) {
                if (item && typeof item === 'object' && typeof item.name === 'string') {
                    names.add(item.name);
                }
            }
            return;
        }
        for (const [k, v] of Object.entries(obj)) {
            if (v && typeof v === 'object' && (v.command || v.url || v.transport)) {
                names.add(k);
            }
            else if (Array.isArray(v) || (v && typeof v === 'object')) {
                walk(v);
            }
        }
    };
    walk(mcpData);
    return names;
};

export const marketplaceService = {
    async getOverview() {
        const [skills, mcp, plugins] = await Promise.all([
            listInstalledSkillsRaw(),
            listInstalledMcpRaw(),
            Promise.resolve().then(() => scanPlugins()).catch(() => []),
        ]);
        const installedSkillNames = new Set((Array.isArray(skills) ? skills : []).map((s) => s.name || s.id).filter(Boolean));
        const installedMcpNames = extractInstalledMcpNames(mcp);

        const catalog = CATALOG.map((item) => ({
            ...item,
            installed: item.kind === 'mcp' ? installedMcpNames.has(item.name) : installedSkillNames.has(item.name),
        }));

        return {
            catalog,
            installed: {
                skills: Array.isArray(skills) ? skills : [],
                mcp,
                mcpNames: [...installedMcpNames],
                plugins: Array.isArray(plugins) ? plugins : [],
            },
        };
    },

    async installCatalogItem(itemId, options = {}) {
        const item = CATALOG.find((c) => c.id === itemId);
        if (!item) {
            throw new AppError('Marketplace item not found.', { code: 'ITEM_NOT_FOUND', statusCode: 404 });
        }
        if (item.kind === 'mcp') {
            const env = options.env && typeof options.env === 'object' ? options.env : undefined;
            const args = Array.isArray(options.args) && options.args.length > 0 ? options.args : item.args;
            await providerMcpService.upsertProviderMcpServer('claude', {
                name: item.name,
                transport: item.transport,
                scope: options.scope || 'user',
                command: item.command,
                args,
                ...(env ? { env } : {}),
            });
            if (options.allProviders) {
                await providerMcpService.addMcpServerToAllProviders({
                    name: item.name,
                    transport: item.transport,
                    scope: 'user',
                    command: item.command,
                    args,
                    ...(env ? { env } : {}),
                }).catch(() => { });
            }
            return { installed: true, kind: 'mcp', name: item.name };
        }
        const skillDir = path.join(getClaudeHomeDir(), '.claude', 'skills', item.name);
        await fsPromises.mkdir(skillDir, { recursive: true });
        await fsPromises.writeFile(path.join(skillDir, 'SKILL.md'), item.skillContent, 'utf8');
        return { installed: true, kind: 'skill', name: item.name, path: path.join(skillDir, 'SKILL.md') };
    },

    async installCustomSkill({ name, content, url }) {
        let slug = String(name || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
        let md = typeof content === 'string' ? content : '';
        if (url && typeof url === 'string' && url.trim()) {
            const resp = await fetch(url.trim(), { signal: AbortSignal.timeout(12_000) });
            if (!resp.ok) {
                throw new AppError(`Failed to fetch skill URL (${resp.status})`, { code: 'SKILL_FETCH_FAILED', statusCode: 400 });
            }
            md = await resp.text();
            if (!slug) {
                const seg = url.trim().split('/').filter(Boolean).slice(-2)[0] || 'custom-skill';
                slug = seg.replace(/\.md$/i, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'custom-skill';
            }
        }
        if (!slug) {
            throw new AppError('Skill name is required.', { code: 'SKILL_NAME_REQUIRED', statusCode: 400 });
        }
        if (!md.trim()) {
            throw new AppError('Skill markdown content (or URL) is required.', { code: 'SKILL_CONTENT_REQUIRED', statusCode: 400 });
        }
        const skillDir = path.join(getClaudeHomeDir(), '.claude', 'skills', slug);
        await fsPromises.mkdir(skillDir, { recursive: true });
        await fsPromises.writeFile(path.join(skillDir, 'SKILL.md'), md, 'utf8');
        return { installed: true, kind: 'skill', name: slug };
    },

    async installCustomMcp(payload = {}) {
        const name = String(payload.name || '').trim();
        if (!name) {
            throw new AppError('MCP server name is required.', { code: 'MCP_NAME_REQUIRED', statusCode: 400 });
        }
        const transport = payload.transport === 'http' || payload.transport === 'sse' ? payload.transport : 'stdio';
        await providerMcpService.upsertProviderMcpServer('claude', {
            name,
            transport,
            scope: payload.scope || 'user',
            command: payload.command ? String(payload.command).trim() : undefined,
            args: Array.isArray(payload.args)
                ? payload.args
                : (typeof payload.args === 'string' && payload.args.trim() ? payload.args.trim().split(/\s+/) : undefined),
            url: payload.url ? String(payload.url).trim() : undefined,
            env: payload.env && typeof payload.env === 'object' ? payload.env : undefined,
        });
        return { installed: true, kind: 'mcp', name };
    },

    async uninstallItem({ kind, name, scope = 'user' }) {
        const target = String(name || '').trim();
        if (!target) {
            throw new AppError('Item name is required.', { code: 'ITEM_NAME_REQUIRED', statusCode: 400 });
        }
        if (kind === 'mcp') {
            await providerMcpService.removeProviderMcpServer('claude', { name: target, scope });
            return { removed: true, kind: 'mcp', name: target };
        }
        if (kind === 'skill') {
            const safe = target.replace(/[^a-zA-Z0-9._-]/g, '');
            const skillDir = path.join(getClaudeHomeDir(), '.claude', 'skills', safe);
            await fsPromises.rm(skillDir, { recursive: true, force: true });
            return { removed: true, kind: 'skill', name: safe };
        }
        throw new AppError('Unsupported item kind.', { code: 'INVALID_KIND', statusCode: 400 });
    },
};
