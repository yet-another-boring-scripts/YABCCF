import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Which chat started which subagent. A subagent is hidden, not deleted, until its parent chat is compacted,
// so its answer survives a crash in between. Maps subagent session id -> parent session id.
const file = () => path.join(os.homedir(), '.cloudcli', 'subagent-parents.json');

const read = () => {
    try {
        return JSON.parse(fs.readFileSync(file(), 'utf8'));
    }
    catch (error) {
        if (error.code !== 'ENOENT') {
            // Keep the unreadable map: the next write replaces the file, and its links would be lost with it.
            console.error('[subagent-parents] unreadable map, starting empty (copied to .unreadable):', error.message);
            fs.copyFileSync(file(), `${file()}.unreadable`);
        }
        return {};
    }
};

// Written to a temp file first, so a crash mid-write cannot leave a truncated map behind.
const write = (map) => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    const tmp = `${file()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2));
    fs.renameSync(tmp, file());
};

export const subagentParents = {
    link(subagentId, parentId) {
        write({ ...read(), [subagentId]: parentId });
    },
    ids() {
        return Object.keys(read());
    },
    isSubagent(sessionId) {
        return Object.hasOwn(read(), sessionId);
    },
    childrenOf(parentId) {
        const map = read();
        return Object.keys(map).filter((id) => map[id] === parentId);
    },
    /** Drops every link to a parent once its subagents are gone. */
    forget(parentId) {
        const map = read();
        for (const id of Object.keys(map)) {
            if (map[id] === parentId) delete map[id];
        }
        write(map);
    },
    /**
     * Deletes the subagents of a parent and drops their links. A subagent still running is kept
     * (and stays linked, so the next compaction gets it) unless `evenRunning` is set, which the
     * parent's own deletion uses: no compaction will come for it then.
     */
    async removeChildren(parentId, { evenRunning = false } = {}) {
        // Loaded here, not imported: the sessions service imports the runtimes, which import this module.
        const { sessionsService } = await import('./sessions.service.js');
        const running = new Set((await sessionsService.listRunningSessions()).map((entry) => entry.sessionId));
        const removed = [];
        for (const id of this.childrenOf(parentId)) {
            if (running.has(id) && !evenRunning) continue;
            try {
                await sessionsService.deleteOrArchiveSessionById(id, { force: true, deletedFromDisk: true });
            }
            catch (error) {
                // A row that is already gone has nothing left to keep; any other failure keeps the link for a retry.
                if (error?.code !== 'SESSION_NOT_FOUND') {
                    console.error(`[subagent-parents] subagent ${id} not removed:`, error?.message || error);
                    continue;
                }
            }
            removed.push(id);
        }
        const map = read();
        for (const id of removed) delete map[id];
        write(map);
        return removed;
    },
};
