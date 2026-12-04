import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import { Octokit } from '@octokit/rest';
import spawn from 'cross-spawn';
import { apiKeysDb, githubTokensDb, projectsDb, sessionsDb, userDb, } from '../../modules/database/index.js';
import { providerModelsService, sessionsService } from '../../modules/providers/index.js';
import { chatRunRegistry } from '../../modules/websocket/index.js';
import { IS_PLATFORM } from '../../shared/utils.js';
import { createAgentRouter } from './agent.routes.js';
/**
 * Assembles the production Agent router while accepting provider runners from
 * the centralized provider runtime service.
 */
export function createAgentModule(externalDependencies) {
    return createAgentRouter({
        fileSystem: fs,
        crypto,
        homeDirectory: os.homedir,
        spawnProcess: spawn,
        platformMode: IS_PLATFORM,
        users: {
            getFirstUser: () => userDb.getFirstUser(),
        },
        apiKeys: {
            validateApiKey: (apiKey) => apiKeysDb.validateApiKey(apiKey),
        },
        githubTokens: {
            getActiveGithubToken: (userId) => githubTokensDb.getActiveGithubToken(userId),
        },
        projects: {
            createProjectPath: (projectPath, customName) => projectsDb.createProjectPath(projectPath, customName),
        },
        models: providerModelsService,
        sessions: {
            getSessionById: (sessionId) => sessionsDb.getSessionById(sessionId),
            getSessionByProviderSessionId: (providerSessionId) => sessionsDb.getSessionByProviderSessionId(providerSessionId),
            createAppSession: (provider, projectPath, initialMessage) => sessionsService.createAppSession(provider, projectPath, initialMessage),
            deleteSession: (sessionId) => sessionsService.deleteOrArchiveSessionById(sessionId, { force: true, deletedFromDisk: true }),
            // Hidden from the sidebar; the transcript stays until the parent chat is compacted.
            archiveSession: (sessionId) => sessionsService.deleteOrArchiveSessionById(sessionId),
        },
        runs: chatRunRegistry,
        GithubClient: Octokit,
        ...externalDependencies,
    });
}
//# sourceMappingURL=agent.module.js.map