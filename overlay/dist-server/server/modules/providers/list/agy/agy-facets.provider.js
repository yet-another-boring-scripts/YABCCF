import { McpProvider } from '../../../../modules/providers/shared/mcp/mcp.provider.js';
import { SkillsProvider } from '../../../../modules/providers/shared/skills/skills.provider.js';

// shortcut: agy's own MCP servers, skills and history are not shown yet; these facets are empty so the lists still load
export class AgyMcpProvider extends McpProvider {
    constructor() {
        super('agy', [], []);
    }
}

export class AgySkillsProvider extends SkillsProvider {
    constructor() {
        super('agy');
    }

    async getSkillSources() {
        return [];
    }
}

export class AgySessionsProvider {
    normalizeMessage() {
        return [];
    }

    async fetchHistory() {
        return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }
}

export class AgySessionSynchronizer {
    provider = 'agy';

    async synchronize() {
        return 0;
    }

    async synchronizeFile() {
        return null;
    }
}
