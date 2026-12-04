/**
 * The capability matrix mirrors what each runtime actually implements today:
 * - permission modes match the option sets accepted by each CLI/SDK.
 * - the Claude and OpenCode SDK integrations surface interactive permission
 *   requests (and the agent's questions); Cursor and Codex run without them.
 * - Cursor has no token usage endpoint support (its store.db has no usage rows).
 */
const PROVIDER_CAPABILITIES = {
    claude: {
        provider: 'claude',
        permissionModes: ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'plan'],
        defaultPermissionMode: 'default',
        supportsImages: true,
        supportsFiles: true,
        supportsAbort: true,
        supportsPermissionRequests: true,
        supportsTokenUsage: true,
        supportsEffort: true,
        effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
        // `resumeSessionAt` re-runs a conversation truncated at a message, and
        // `forkSession` copies a transcript prefix into a new session file.
        supportsMessageEditing: true,
        supportsSessionForking: true,
        supportsSideQuestions: true,
        // Streaming input stays open for the whole run, and a user message written
        // to it with priority `next` joins the running turn.
        supportsSteering: true,
        supportsContextClearing: true,
    },
    cursor: {
        provider: 'cursor',
        permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
        defaultPermissionMode: 'default',
        supportsImages: true,
        supportsFiles: true,
        supportsAbort: true,
        supportsPermissionRequests: false,
        supportsTokenUsage: false,
        supportsEffort: false,
        effortLevels: [],
        supportsMessageEditing: false,
        supportsSessionForking: false,
        supportsSideQuestions: false,
        supportsSteering: false,
        supportsContextClearing: false,
    },
    codex: {
        provider: 'codex',
        permissionModes: ['default', 'acceptEdits', 'bypassPermissions'],
        defaultPermissionMode: 'default',
        supportsImages: true,
        supportsFiles: true,
        supportsAbort: true,
        supportsPermissionRequests: false,
        supportsTokenUsage: true,
        supportsEffort: true,
        effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
        // Not from the Codex SDK, which only starts and resumes threads: both ride
        // the same CLI's `app-server` protocol, whose `thread/fork` copies a
        // thread up to a chosen turn. Editing is that fork plus a new prompt,
        // which is how Codex's own IDE clients do it.
        supportsMessageEditing: true,
        supportsSessionForking: true,
        supportsSideQuestions: true,
        supportsSteering: false,
        supportsContextClearing: false,
    },
    agy: {
        provider: 'agy',
        permissionModes: ['default'],
        defaultPermissionMode: 'default',
        supportsImages: false,
        supportsFiles: false,
        supportsAbort: true,
        supportsPermissionRequests: false,
        supportsTokenUsage: false,
        supportsEffort: false,
        effortLevels: [],
        supportsMessageEditing: false,
        supportsSessionForking: false,
        supportsSideQuestions: false,
        supportsSteering: false,
        supportsContextClearing: false,
    },
    opencode: {
        provider: 'opencode',
        // Mapped by the runtime onto OpenCode's controls: the `plan` agent (plan),
        // and its answers to OpenCode's permission requests — every request
        // approved once (bypassPermissions), file edits approved once
        // (acceptEdits), or the chat asked (default). See
        // resolveAutomaticPermissionReply in the OpenCode runtime adapter.
        permissionModes: ['default', 'acceptEdits', 'bypassPermissions', 'plan'],
        defaultPermissionMode: 'default',
        supportsImages: true,
        supportsFiles: true,
        supportsAbort: true,
        supportsPermissionRequests: true,
        supportsTokenUsage: true,
        supportsEffort: true,
        // Passed on as OpenCode's model `variant`. `thinking` (MiniMax's on/off
        // variant, paired with `none`) is not a strength, so it sorts last.
        effortLevels: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'thinking'],
        supportsMessageEditing: false,
        supportsSessionForking: false,
        supportsSideQuestions: true,
        supportsSteering: false,
        supportsContextClearing: false,
    },
};
/**
 * Application service exposing the provider capability matrix. Used by the
 * Providers routes (the capabilities endpoints) and by the Providers model
 * service, which reads `effortLevels` to validate custom-model effort.
 */
export const providerCapabilitiesService = {
    getProviderCapabilities(provider) {
        return PROVIDER_CAPABILITIES[provider];
    },
    listAllProviderCapabilities() {
        return Object.values(PROVIDER_CAPABILITIES);
    },
};
//# sourceMappingURL=provider-capabilities.service.js.map