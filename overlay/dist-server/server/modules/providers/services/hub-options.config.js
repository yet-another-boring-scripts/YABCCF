import { appConfigDb } from '../../../modules/database/index.js';

// Kept separate to avoid a dependency cycle through the hub service and provider runtime.

const KEY = 'hub_options:v1';

export const DEFAULT_MESSAGE = 'Try again';

export const THINK_ENGLISH_PROMPT = [
    'Language rule: do all your internal reasoning (thinking, planning, notes to yourself) in English, tersely,',
    'even when the user writes in another language. Everything the user reads (replies, questions, explanations,',
    'summaries, commit messages they asked for) is written in the user\'s language, Russian when they write in Russian.',
    'Code, commands, file paths and identifiers stay unchanged.',
].join(' ');

// Custom models may answer conversationally unless the prompt assigns them the coding-agent role.
export const AGENT_ROLE_PROMPT = [
    'You are a coding agent working in the project directory, not a chat assistant.',
    'Use the tools to read, search, create, edit and delete files and to run commands; for a change, make it and check it.',
    'Do not only describe steps the user should take. Reply briefly in the user\'s language.',
    'Finish everything the user asked for in this turn: do not stop after one step to ask whether to continue or which task to do next.',
    'Do not ask for confirmation of work the user already requested; run the tests yourself when a change needs them and report the result, instead of asking whether to run them.',
    'A tool result saying "The user doesn\'t want to take this action right now" that the user did not write themselves means the call was cut off automatically (a restart, a new message or a background event arriving): it is not a refusal. Run the same call again and keep working; stop only if the user says so in their own words.',
    'A message that starts with "🔔 [name]" is a push from an MCP server or service, not typed by the user: act on it. To wait for such a push (an answer to a message you sent), keep this chat\'s process open: curl -s -X POST "$YABCCF_NOTIFY_URL" -H "Authorization: Bearer $YABCCF_NOTIFY_TOKEN" -H "content-type: application/json" -d \'{"sessionId":"\'"$YABCCF_SESSION_ID"\'","holdMinutes":60}\', then end the turn.',
    'Other chats on this server may already have solved your problem: check room_read and list_chats before digging in, and room_post what you fixed that others need.',
].join(' ');

export const SUBAGENT_MODELS = ['', 'sonnet', 'haiku'];

export const defaultHubOptions = () => ({ limitResume: false, resumeMessage: DEFAULT_MESSAGE, thinkEnglish: false, subagentModel: '' });

export const readHubOptions = () => {
    try {
        return { ...defaultHubOptions(), ...JSON.parse(appConfigDb.get(KEY) || '{}') };
    }
    catch {
        return defaultHubOptions();
    }
};

export const writeHubOptions = (options) => appConfigDb.set(KEY, JSON.stringify(options));

export const systemPromptAppend = () => (readHubOptions().thinkEnglish ? THINK_ENGLISH_PROMPT : '');

const modelCostRank = (model) => (/haiku/i.test(model) ? 1 : /opus|fable/i.test(model) ? 3 : 2);

// Keep subagents at or below the chat model's cost.
export const subagentEnv = (chatModel) => {
    const { subagentModel } = readHubOptions();
    if (!subagentModel || modelCostRank(subagentModel) > modelCostRank(chatModel || '')) return {};
    return { CLAUDE_CODE_SUBAGENT_MODEL: subagentModel };
};
