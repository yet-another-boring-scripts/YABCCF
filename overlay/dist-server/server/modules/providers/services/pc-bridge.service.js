import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { appConfigDb } from '../../../modules/database/index.js';
import { AppError } from '../../../shared/utils.js';

const PC_NODES_CONFIG_KEY = 'pc_nodes:v1';
const PREFIX = 'cloudcli-windows-files-v1 ';

let statusHook = null;
export const setPcStatusHook = (fn) => {
    statusHook = typeof fn === 'function' ? fn : null;
};

const getClaudeHomeDir = () => {
    const home = os.homedir();
    return home && home !== '/root' ? home : '/home/dev';
};

const getDefaultPcDir = () => path.join(getClaudeHomeDir(), '.local', 'share', 'cloudcli-windows-files');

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

const defaultNodes = () => [
    {
        id: 'pc-1',
        name: 'PC #1 (Primary Laptop)',
        transport: 'unix',
        socketPath: path.join(getDefaultPcDir(), 'bridge.sock'),
        tokenPath: path.join(getDefaultPcDir(), 'token'),
        host: '127.0.0.1',
        port: 46291,
        enabled: true,
        isDefault: true,
    },
];

const readNodes = () => {
    const parsed = safeJsonParse(appConfigDb.get(PC_NODES_CONFIG_KEY), null);
    if (!Array.isArray(parsed) || parsed.length === 0) {
        return defaultNodes();
    }
    return parsed;
};

const writeNodes = (nodes) => {
    appConfigDb.set(PC_NODES_CONFIG_KEY, JSON.stringify(nodes));
};

const statusCache = new Map();
let monitorTimer = null;

async function readNodeToken(node) {
    if (node.token && typeof node.token === 'string' && node.token.trim()) {
        return node.token.trim();
    }
    const tokenPath = node.tokenPath || path.join(getDefaultPcDir(), 'token');
    const raw = await fsPromises.readFile(tokenPath, 'utf8');
    return raw.trim();
}

async function openAuthenticatedBridge(node, timeoutMs = 6000) {
    const tokenStr = await readNodeToken(node);
    const tokenBuf = Buffer.from(tokenStr, 'ascii');

    return new Promise((resolve, reject) => {
        const sock = node.transport === 'tcp'
            ? net.createConnection({ host: node.host || '172.17.0.1', port: Number(node.port) || 46293 })
            : net.createConnection({ path: node.socketPath || path.join(getDefaultPcDir(), 'bridge.sock') });

        let settled = false;
        let stage = 'greeting';
        let buffer = '';
        let serverNonce = '';
        let clientNonce = '';
        const pendingRpc = new Map();
        let nextId = 1;

        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                sock.destroy();
                reject(new Error('PC bridge connection timed out'));
            }
        }, timeoutMs);

        const fail = (err) => {
            clearTimeout(timer);
            for (const p of pendingRpc.values()) {
                p.reject(err);
            }
            pendingRpc.clear();
            sock.destroy();
            if (!settled) {
                settled = true;
                reject(err);
            }
        };

        const sendRpc = (method, params = {}, callTimeout = 20_000) => {
            const id = nextId++;
            return new Promise((resRpc, rejRpc) => {
                const rpcTimer = setTimeout(() => {
                    pendingRpc.delete(id);
                    rejRpc(new Error(`RPC ${method} timed out`));
                }, callTimeout);
                pendingRpc.set(id, {
                    resolve: (val) => { clearTimeout(rpcTimer); resRpc(val); },
                    reject: (err) => { clearTimeout(rpcTimer); rejRpc(err); },
                });
                sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
            });
        };

        const sendNotification = (method, params = {}) => {
            sock.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
        };

        sock.on('error', (err) => fail(err));

        sock.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            while (true) {
                const idx = buffer.indexOf('\n');
                if (idx === -1)
                    break;
                const line = buffer.slice(0, idx).replace(/\r$/, '');
                buffer = buffer.slice(idx + 1);

                if (stage === 'greeting') {
                    if (!line.startsWith(PREFIX)) {
                        fail(new Error('Unexpected PC bridge greeting'));
                        return;
                    }
                    serverNonce = line.slice(PREFIX.length).trim();
                    clientNonce = crypto.randomBytes(32).toString('hex');
                    const proof = crypto.createHmac('sha256', tokenBuf).update(`client ${serverNonce} ${clientNonce}`).digest('hex');
                    stage = 'auth';
                    sock.write(`${clientNonce} ${proof}\n`);
                    continue;
                }
                if (stage === 'auth') {
                    const expected = crypto.createHmac('sha256', tokenBuf).update(`server ${serverNonce} ${clientNonce}`).digest('hex');
                    if (line !== expected) {
                        fail(new Error('PC bridge HMAC authentication failed'));
                        return;
                    }
                    stage = 'rpc';
                    clearTimeout(timer);
                    settled = true;
                    resolve({
                        sendRpc,
                        sendNotification,
                        close: () => sock.destroy(),
                    });
                    continue;
                }
                if (stage === 'rpc' && line) {
                    try {
                        const msg = JSON.parse(line);
                        if (msg.id !== undefined && pendingRpc.has(msg.id)) {
                            const p = pendingRpc.get(msg.id);
                            pendingRpc.delete(msg.id);
                            if (msg.error) {
                                p.reject(new Error(msg.error.message || 'RPC error'));
                            }
                            else {
                                p.resolve(msg.result);
                            }
                        }
                    }
                    catch { }
                }
            }
        });
    });
}

async function probeNode(node) {
    const started = Date.now();
    if (node.enabled === false) {
        return {
            ...node,
            hasToken: Boolean(node.token || node.tokenPath),
            token: undefined,
            online: false,
            disabled: true,
            latencyMs: null,
            tools: [],
            toolCount: 0,
            lastCheckedAt: new Date().toISOString(),
            error: 'Disabled',
        };
    }
    let client = null;
    try {
        client = await openAuthenticatedBridge(node, 5000);
        const initRes = await client.sendRpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'cloudcli-monitor', version: '1.0' } }, 5000);
        client.sendNotification('notifications/initialized', {});
        const toolsRes = await client.sendRpc('tools/list', {}, 5000);
        const latencyMs = Date.now() - started;
        const tools = Array.isArray(toolsRes?.tools)
            ? toolsRes.tools.map((t) => ({ name: t.name, description: t.description || '' }))
            : [];
        return {
            id: node.id,
            name: node.name,
            transport: node.transport,
            socketPath: node.socketPath,
            host: node.host,
            port: node.port,
            enabled: true,
            isDefault: Boolean(node.isDefault),
            hasToken: Boolean(node.token || node.tokenPath),
            online: true,
            latencyMs,
            serverInfo: initRes?.serverInfo || null,
            tools,
            toolCount: tools.length,
            lastCheckedAt: new Date().toISOString(),
            lastOnlineAt: new Date().toISOString(),
            error: null,
        };
    }
    catch (err) {
        const prev = statusCache.get(node.id);
        return {
            id: node.id,
            name: node.name,
            transport: node.transport,
            socketPath: node.socketPath,
            host: node.host,
            port: node.port,
            enabled: true,
            isDefault: Boolean(node.isDefault),
            hasToken: Boolean(node.token || node.tokenPath),
            online: false,
            latencyMs: null,
            tools: prev?.tools || [],
            toolCount: prev?.toolCount || 0,
            lastCheckedAt: new Date().toISOString(),
            lastOnlineAt: prev?.lastOnlineAt || null,
            error: err instanceof Error ? err.message : String(err),
        };
    }
    finally {
        client?.close();
    }
}

export const pcBridgeService = {
    async refreshAllStatuses({ notifyTransitions = false } = {}) {
        const nodes = readNodes();
        const results = await Promise.all(nodes.map(async (node) => {
            const prev = statusCache.get(node.id);
            const next = await probeNode(node);
            statusCache.set(node.id, next);
            if (notifyTransitions && prev && prev.online !== next.online && !next.disabled && statusHook) {
                Promise.resolve(statusHook(next, prev)).catch(() => { });
            }
            return next;
        }));
        return results;
    },

    async getStatus({ refresh = false } = {}) {
        const nodes = readNodes();
        if (refresh || statusCache.size === 0) {
            return this.refreshAllStatuses({ notifyTransitions: false });
        }
        return nodes.map((n) => statusCache.get(n.id) || {
            id: n.id,
            name: n.name,
            transport: n.transport,
            port: n.port,
            enabled: n.enabled !== false,
            isDefault: Boolean(n.isDefault),
            online: false,
            tools: [],
            toolCount: 0,
            lastCheckedAt: null,
            error: 'Not checked yet',
        });
    },

    listNodes() {
        return readNodes().map((n) => ({ ...n, hasToken: Boolean(n.token || n.tokenPath), token: undefined }));
    },

    upsertNode(payload = {}) {
        const name = String(payload.name || '').trim();
        if (!name) {
            throw new AppError('PC name is required.', { code: 'INVALID_PC_NAME', statusCode: 400 });
        }
        const nodes = readNodes();
        const id = payload.id && String(payload.id).trim()
            ? String(payload.id).trim()
            : `pc-${crypto.randomBytes(2).toString('hex')}`;
        const existingIdx = nodes.findIndex((n) => n.id === id);
        const existing = existingIdx !== -1 ? nodes[existingIdx] : null;
        const transport = payload.transport === 'tcp' ? 'tcp' : 'unix';
        const node = {
            id,
            name,
            transport,
            socketPath: transport === 'unix'
                ? (String(payload.socketPath || existing?.socketPath || path.join(getDefaultPcDir(), `${id}.sock`)).trim())
                : undefined,
            tokenPath: payload.tokenPath ? String(payload.tokenPath).trim() : existing?.tokenPath,
            token: payload.token ? String(payload.token).trim() : existing?.token,
            host: transport === 'tcp' ? String(payload.host || existing?.host || '172.17.0.1').trim() : (existing?.host || '127.0.0.1'),
            port: Number(payload.port) || existing?.port || 46293,
            enabled: payload.enabled !== false,
            isDefault: Boolean(existing?.isDefault),
        };
        if (existingIdx !== -1) {
            nodes[existingIdx] = node;
        }
        else {
            nodes.push(node);
        }
        writeNodes(nodes);
        statusCache.delete(id);
        return this.refreshAllStatuses({ notifyTransitions: false });
    },

    deleteNode(nodeId) {
        const id = String(nodeId || '').trim();
        const nodes = readNodes();
        const idx = nodes.findIndex((n) => n.id === id);
        if (idx === -1) {
            throw new AppError('PC node not found.', { code: 'PC_NODE_NOT_FOUND', statusCode: 404 });
        }
        if (nodes[idx].isDefault) {
            throw new AppError('Cannot delete primary PC #1.', { code: 'CANNOT_DELETE_DEFAULT_PC', statusCode: 400 });
        }
        nodes.splice(idx, 1);
        writeNodes(nodes);
        statusCache.delete(id);
        return { deleted: true, id };
    },

    async callTool(nodeId = 'pc-1', toolName, args = {}) {
        const nodes = readNodes();
        const node = nodes.find((n) => n.id === nodeId) || nodes[0];
        if (!node) {
            throw new AppError('No PC nodes configured.', { code: 'NO_PC_NODES', statusCode: 404 });
        }
        let client = null;
        try {
            client = await openAuthenticatedBridge(node, 8000);
            await client.sendRpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'cloudcli-ui', version: '1.0' } }, 5000);
            client.sendNotification('notifications/initialized', {});
            const res = await client.sendRpc('tools/call', { name: toolName, arguments: args || {} }, 30_000);
            return { nodeId: node.id, nodeName: node.name, toolName, result: res };
        }
        finally {
            client?.close();
        }
    },

    generateSecondPcGuide({ port = 46293, nodeId = 'pc-2', name = 'PC #2 (Desktop)' } = {}) {
        const sockPath = `/var/lib/docker/volumes/cloudcli-home/_data/.local/share/cloudcli-windows-files/${nodeId}.sock`;
        const containerSock = `/home/dev/.local/share/cloudcli-windows-files/${nodeId}.sock`;
        const vpsCommand = [
            `# Run on the VPS (${process.env.CLOUDCLI_VPS_HOST || '<vps-host>'}) to bridge 127.0.0.1:${port} -> ${containerSock}:`,
            `cat >/etc/systemd/system/cloudcli-pc2.service <<'EOF'`,
            `[Unit]`,
            `Description=CloudCLI PC #2 Bridge Proxy`,
            `After=docker.service`,
            `[Service]`,
            `ExecStart=/usr/bin/socat UNIX-LISTEN:${sockPath},fork,mode=0660,user=1000,group=1000 TCP:127.0.0.1:${port}`,
            `Restart=always`,
            `RestartSec=3`,
            `[Install]`,
            `WantedBy=multi-user.target`,
            `EOF`,
            `systemctl daemon-reload && systemctl enable --now cloudcli-pc2.service`,
        ].join('\n');
        const windowsSteps = [
            `# On PC #2 (PowerShell):`,
            `# 1. Copy %LOCALAPPDATA%\\CloudCLI\\PCFiles from PC #1 (or install via CloudCLI-Laptop-Setup.ps1)`,
            `# 2. Set custom port ${port} for PC #2:`,
            `Set-Content "$env:LOCALAPPDATA\\CloudCLI\\PCFiles\\port.txt" "${port}"`,
            `# 3. Copy the token shown below and paste it into CloudCLI -> PC #2 Node:`,
            `Get-Content "$env:LOCALAPPDATA\\CloudCLI\\PCFiles\\token"`,
            `# 4. Forward port ${port} to VPS: ssh -N -R 127.0.0.1:${port}:127.0.0.1:${port} cloudcli-tunnel@${process.env.CLOUDCLI_VPS_HOST || '<vps-host>'}`,
        ].join('\n');
        return {
            nodeId,
            name,
            port,
            containerSocketPath: containerSock,
            vpsCommand,
            windowsSteps,
        };
    },

    startMonitor() {
        if (monitorTimer)
            return;
        void this.refreshAllStatuses({ notifyTransitions: false });
        monitorTimer = setInterval(() => {
            void this.refreshAllStatuses({ notifyTransitions: true });
        }, 30_000);
        monitorTimer.unref?.();
    },

    stopMonitor() {
        if (monitorTimer) {
            clearInterval(monitorTimer);
            monitorTimer = null;
        }
    },
};
