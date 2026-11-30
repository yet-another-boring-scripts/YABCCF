import { appConfigDb } from '../../../modules/database/index.js';

/*
 * The stored switches of hub-options.service.js. Kept apart because the Claude runtime needs the system-prompt
 * text on every run and must not import the service (it pulls in Telegram and the provider registry, which
 * import that runtime back).
 */

const KEY = 'hub_options:v1';

export const DEFAULT_MESSAGE = 'Try again';

export const THINK_ENGLISH_PROMPT = [
    'Language rule: do all your internal reasoning (thinking, planning, notes to yourself) in English, tersely,',
    'even when the user writes in another language. Everything the user reads (replies, questions, explanations,',
    'summaries, commit messages they asked for) is written in the user\'s language, Russian when they write in Russian.',
    'Code, commands, file paths and identifiers stay unchanged.',
].join(' ');

export const defaultHubOptions = () => ({ limitResume: false, resumeMessage: DEFAULT_MESSAGE, thinkEnglish: false });

export const readHubOptions = () => {
    try {
        return { ...defaultHubOptions(), ...JSON.parse(appConfigDb.get(KEY) || '{}') };
    }
    catch {
        return defaultHubOptions();
    }
};

export const writeHubOptions = (options) => appConfigDb.set(KEY, JSON.stringify(options));

/** Appended to the Claude system prompt for a new run, or '' when the switch is off. */
export const systemPromptAppend = () => (readHubOptions().thinkEnglish ? THINK_ENGLISH_PROMPT : '');
