import { getConnection } from '../../../modules/database/connection.js';
const CUSTOM_PROVIDER_MODEL_COLUMNS = `
  id, provider, model_id, model_name, sort_order, effort_values, effort_default, config_json
`;
const readStoredEffort = (row) => {
    if (!row.effort_values) {
        return null;
    }
    let parsed;
    try {
        parsed = JSON.parse(row.effort_values);
    }
    catch {
        return null;
    }
    if (!Array.isArray(parsed)) {
        return null;
    }
    const values = parsed.filter((value) => typeof value === 'string' && value.length > 0);
    if (values.length === 0) {
        return null;
    }
    return row.effort_default && values.includes(row.effort_default)
        ? { values, default: row.effort_default }
        : { values };
};
const readStoredConfig = (row) => {
    if (!row.config_json) {
        return null;
    }
    try {
        const parsed = JSON.parse(row.config_json);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return null;
        const out = {};
        if (typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim())
            out.baseUrl = parsed.baseUrl.trim();
        if (typeof parsed.apiKey === 'string' && parsed.apiKey.trim())
            out.apiKey = parsed.apiKey.trim();
        if (parsed.authType === 'api_key' || parsed.authType === 'auth_token')
            out.authType = parsed.authType;
        if (typeof parsed.upstreamId === 'string' && parsed.upstreamId.trim())
            out.upstreamId = parsed.upstreamId.trim();
        if (Number.isFinite(parsed.coefficient) && parsed.coefficient > 0)
            out.coefficient = parsed.coefficient;
        return Object.keys(out).length > 0 ? out : null;
    }
    catch {
        return null;
    }
};
const toStoredEffortColumns = (effort) => {
    if (!effort || effort.values.length === 0) {
        return { values: null, defaultValue: null };
    }
    return {
        values: JSON.stringify(effort.values),
        defaultValue: effort.default ?? null,
    };
};
const toStoredConfigColumn = (config) => {
    if (!config || typeof config !== 'object')
        return null;
    const out = {};
    if (typeof config.baseUrl === 'string' && config.baseUrl.trim())
        out.baseUrl = config.baseUrl.trim();
    if (typeof config.apiKey === 'string' && config.apiKey.trim())
        out.apiKey = config.apiKey.trim();
    if (config.authType === 'api_key' || config.authType === 'auth_token')
        out.authType = config.authType;
    if (typeof config.upstreamId === 'string' && config.upstreamId.trim())
        out.upstreamId = config.upstreamId.trim();
    if (Number.isFinite(config.coefficient) && config.coefficient > 0)
        out.coefficient = config.coefficient;
    return Object.keys(out).length > 0 ? JSON.stringify(out) : null;
};
const toCustomProviderModelRecord = (row) => ({
    recordId: row.id,
    provider: row.provider,
    modelId: row.model_id,
    model: row.model_name,
    sortOrder: row.sort_order,
    effort: readStoredEffort(row),
    config: readStoredConfig(row),
});
const readCustomProviderModelRow = (provider, recordId) => {
    const row = getConnection().prepare(`
    SELECT ${CUSTOM_PROVIDER_MODEL_COLUMNS}
    FROM provider_models
    WHERE provider = ? AND id = ?
  `).get(provider, recordId);
    return row ?? null;
};
export const providerModelsDb = {
    listCustomProviderModels(provider) {
        const rows = getConnection().prepare(`
      SELECT ${CUSTOM_PROVIDER_MODEL_COLUMNS}
      FROM provider_models
      WHERE provider = ?
      ORDER BY sort_order ASC, lower(model_name) ASC, id ASC
    `).all(provider);
        return rows.map(toCustomProviderModelRecord);
    },
    getCustomProviderModel(provider, recordId) {
        const row = readCustomProviderModelRow(provider, recordId);
        return row ? toCustomProviderModelRecord(row) : null;
    },
    findCustomProviderModelByModelId(provider, modelId) {
        const row = getConnection().prepare(`
      SELECT ${CUSTOM_PROVIDER_MODEL_COLUMNS}
      FROM provider_models
      WHERE provider = ? AND model_id = ?
    `).get(provider, modelId);
        return row ? toCustomProviderModelRecord(row) : null;
    },
    createCustomProviderModel(provider, input) {
        const db = getConnection();
        const nextOrder = db.prepare(`
      SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order
      FROM provider_models
      WHERE provider = ?
    `).get(provider);
        const effort = toStoredEffortColumns(input.effort);
        const configJson = toStoredConfigColumn(input.config);
        const result = db.prepare(`
      INSERT INTO provider_models (
        provider, model_id, model_name, sort_order, effort_values, effort_default, config_json
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(provider, input.id, input.model, nextOrder.next_order, effort.values, effort.defaultValue, configJson);
        const row = readCustomProviderModelRow(provider, Number(result.lastInsertRowid));
        if (!row) {
            throw new Error('Created provider model could not be read back.');
        }
        return toCustomProviderModelRecord(row);
    },
    updateCustomProviderModel(provider, recordId, input) {
        const db = getConnection();
        const update = db.transaction(() => {
            const previous = readCustomProviderModelRow(provider, recordId);
            if (!previous) {
                return null;
            }
            db.prepare(`
        UPDATE provider_models
        SET model_id = ?, model_name = ?, updated_at = CURRENT_TIMESTAMP
        WHERE provider = ? AND id = ?
      `).run(input.id, input.model, provider, recordId);
            if (input.effort !== undefined) {
                const effort = toStoredEffortColumns(input.effort);
                db.prepare(`
          UPDATE provider_models
          SET effort_values = ?, effort_default = ?
          WHERE provider = ? AND id = ?
        `).run(effort.values, effort.defaultValue, provider, recordId);
            }
            if (input.config !== undefined) {
                const prevConfig = readStoredConfig(previous) || {};
                const nextConfig = input.config === null ? null : {
                    baseUrl: input.config.baseUrl !== undefined ? input.config.baseUrl : prevConfig.baseUrl,
                    apiKey: input.config.apiKey !== undefined ? input.config.apiKey : prevConfig.apiKey,
                    authType: input.config.authType !== undefined ? input.config.authType : prevConfig.authType,
                    upstreamId: input.config.upstreamId !== undefined ? input.config.upstreamId : prevConfig.upstreamId,
                    coefficient: prevConfig.coefficient,
                };
                db.prepare(`
          UPDATE provider_models
          SET config_json = ?
          WHERE provider = ? AND id = ?
        `).run(toStoredConfigColumn(nextConfig), provider, recordId);
            }
            if (previous.model_id !== input.id) {
                db.prepare(`
          UPDATE sessions
          SET model = ?, updated_at = CURRENT_TIMESTAMP
          WHERE provider = ? AND model = ?
        `).run(input.id, provider, previous.model_id);
            }
            return readCustomProviderModelRow(provider, recordId);
        });
        const row = update();
        return row ? toCustomProviderModelRecord(row) : null;
    },
    deleteCustomProviderModel(provider, recordId, fallbackModelId) {
        const db = getConnection();
        const remove = db.transaction(() => {
            const row = readCustomProviderModelRow(provider, recordId);
            if (!row) {
                return null;
            }
            db.prepare(`
        UPDATE sessions
        SET model = ?, effort = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE provider = ? AND model = ?
      `).run(fallbackModelId, provider, row.model_id);
            db.prepare(`
        DELETE FROM provider_models
        WHERE provider = ? AND id = ?
      `).run(provider, recordId);
            return row;
        });
        const row = remove();
        return row ? toCustomProviderModelRecord(row) : null;
    },
};
