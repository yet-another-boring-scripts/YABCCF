import { buildDefaultProviderCurrentActiveModel } from '../../../../shared/utils.js';

// shortcut: one model until agy's model list is read from its ACP session, the flag is not sent to agy
const AGY_PREDEFINED_MODELS = {
    OPTIONS: [{ value: 'default', label: 'Default', description: 'Model chosen by Antigravity' }],
    DEFAULT: 'default',
};

export class AgyProviderModels {
    async getSupportedModels() {
        return AGY_PREDEFINED_MODELS;
    }

    async getCurrentActiveModel() {
        return buildDefaultProviderCurrentActiveModel(AGY_PREDEFINED_MODELS);
    }
}
