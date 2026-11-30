import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_MODEL_CAPABILITIES,
  ModelCapabilitiesSchema,
  ProviderConfigSchema,
  ReasoningEffortSchema,
  type Model,
  type ModelCapabilities,
  type ProviderKind,
  type ProviderView,
  type ReasoningEffort,
} from '@tuffcode/contracts';
import { newId } from '@tuffcode/shared';
import type { z } from 'zod';
import { transaction } from '../index.js';
import { asRow, boolean, json, nullableInteger, nullableText, text, type SqlRow } from '../rows.js';

/**
 * The entity config value, derived from its schema. `ProviderConfig` itself is
 * ambiguous in the contracts barrel: adapters.ts exports a provider descriptor under
 * the same name, so importing that name yields the wrong shape.
 */
export type ProviderConfigValue = z.infer<typeof ProviderConfigSchema>;

export interface ProviderRecord {
  id: string;
  kind: ProviderKind;
  label: string;
  config: ProviderConfigValue;
  secretRef: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertProviderInput {
  id?: string;
  kind: ProviderKind;
  label: string;
  config: ProviderConfigValue;
  secretRef?: string | null;
  enabled?: boolean;
}

/**
 * One row of the discovered set. The metadata fields are optional because discovery
 * paths that know nothing about them leave the stored columns untouched as unknown;
 * `replaceModels` writes `NULL` when a field is absent.
 */
export interface ReplaceModelInput {
  modelId: string;
  label: string;
  contextWindow: number | null;
  maxOutputTokens?: number | null;
  capabilities?: ModelCapabilities | null;
  reasoningEffort?: ReasoningEffort | null;
  source?: string | null;
  isDefault: boolean;
  /** Discovery no longer lists the row; it is kept for a thread or provider default. */
  stale?: boolean;
  /** The user typed this row; no refresh may drop it. */
  manual?: boolean;
}

export interface ProvidersRepo {
  list(): ProviderView[];
  get(id: string): ProviderRecord | undefined;
  upsert(input: UpsertProviderInput): ProviderView;
  remove(id: string): void;
  listModels(providerId: string): Model[];
  /** When the stored model set was last refreshed; `null` means seeded from config. */
  modelsRefreshedAt(providerId: string): string | null;
  replaceModels(
    providerId: string,
    models: ReplaceModelInput[],
    refreshedAt?: string | null,
  ): Model[];
  /** Rows the user typed by hand; discovery must keep them across a merge. */
  listManualModels(providerId: string): Model[];
  /** Adds or refreshes one hand-typed row without touching the discovery timestamp. */
  addManualModel(providerId: string, modelId: string, label: string): Model[];
  /**
   * Nulls every stored capability object that deep-equals the default shape and was
   * written without a discovery source, so a row that predates the "unknown stays
   * unknown" discovery contract stops reading as a declaration. Idempotent.
   */
  repairDefaultCapabilities(): number;
}

const PROVIDER_COLUMNS = 'id, kind, label, config, secret_ref, enabled, created_at, updated_at';

function mapRecord(row: SqlRow): ProviderRecord {
  return {
    id: text(row, 'id'),
    kind: text(row, 'kind') as ProviderKind,
    label: text(row, 'label'),
    config: ProviderConfigSchema.parse(json(row, 'config')),
    secretRef: nullableText(row, 'secret_ref'),
    enabled: boolean(row, 'enabled'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
  };
}

/**
 * Reads the stored capability object. A `NULL` column means the row predates metadata
 * discovery and reads as unknown (omitted); a value that fails the schema reads as
 * `null`, so a corrupt row never hides the model.
 */
function parseCapabilities(row: SqlRow): ModelCapabilities | null | undefined {
  if (nullableText(row, 'capabilities') === null) return undefined;
  const parsed = ModelCapabilitiesSchema.safeParse(json(row, 'capabilities'));
  return parsed.success ? parsed.data : null;
}

function parseReasoningEffort(row: SqlRow): ReasoningEffort | null | undefined {
  const raw = nullableText(row, 'reasoning_effort');
  if (raw === null) return undefined;
  const parsed = ReasoningEffortSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** True when a stored object is exactly what discovery assumes when nothing was declared. */
function isDefaultCapabilities(value: unknown): boolean {
  const parsed = ModelCapabilitiesSchema.safeParse(value);
  if (!parsed.success) return false;
  const { tools, vision, reasoning, reasoningEfforts } = parsed.data;
  return (
    tools === DEFAULT_MODEL_CAPABILITIES.tools &&
    vision === DEFAULT_MODEL_CAPABILITIES.vision &&
    reasoning === DEFAULT_MODEL_CAPABILITIES.reasoning &&
    reasoningEfforts.length === DEFAULT_MODEL_CAPABILITIES.reasoningEfforts.length
  );
}

export function toProviderView(record: ProviderRecord): ProviderView {
  return {
    id: record.id,
    kind: record.kind,
    label: record.label,
    config: record.config,
    enabled: record.enabled,
    hasSecret: record.secretRef !== null && record.secretRef.length > 0,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function createProvidersRepo(db: DatabaseSync): ProvidersRepo {
  const selectAll = db.prepare(
    `SELECT ${PROVIDER_COLUMNS} FROM providers ORDER BY created_at ASC, rowid ASC`,
  );
  const selectOne = db.prepare(`SELECT ${PROVIDER_COLUMNS} FROM providers WHERE id = ?`);
  const insert = db.prepare(
    'INSERT INTO providers (id, kind, label, config, secret_ref, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const update = db.prepare(
    'UPDATE providers SET kind = ?, label = ?, config = ?, enabled = ?, secret_ref = CASE WHEN ? = 1 THEN secret_ref ELSE ? END, updated_at = ? WHERE id = ?',
  );
  const removeRow = db.prepare('DELETE FROM providers WHERE id = ?');
  const selectModels = db.prepare(
    'SELECT provider_id, model_id, label, context_window, max_output_tokens, capabilities, reasoning_effort, source, is_default, stale FROM provider_models WHERE provider_id = ? ORDER BY is_default DESC, label ASC',
  );
  const deleteModels = db.prepare('DELETE FROM provider_models WHERE provider_id = ?');
  const insertModel = db.prepare(
    'INSERT INTO provider_models (provider_id, model_id, label, context_window, max_output_tokens, capabilities, reasoning_effort, source, is_default, refreshed_at, stale, manual) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const selectManualIds = db.prepare(
    'SELECT model_id FROM provider_models WHERE provider_id = ? AND manual = 1',
  );
  const upsertManualModel = db.prepare(
    `INSERT INTO provider_models (provider_id, model_id, label, context_window, max_output_tokens, capabilities, reasoning_effort, source, is_default, refreshed_at, stale, manual)
     VALUES (?, ?, ?, NULL, NULL, NULL, NULL, 'manual', 0, NULL, 0, 1)
     ON CONFLICT(provider_id, model_id) DO UPDATE SET
       label = excluded.label,
       source = 'manual',
       stale = 0,
       manual = 1`,
  );
  const selectRefreshedAt = db.prepare(
    'SELECT MAX(refreshed_at) AS refreshed_at FROM provider_models WHERE provider_id = ?',
  );
  const selectCapabilityCandidates = db.prepare(
    'SELECT provider_id, model_id, capabilities FROM provider_models WHERE source IS NULL AND capabilities IS NOT NULL',
  );
  const clearModelCapabilities = db.prepare(
    'UPDATE provider_models SET capabilities = NULL WHERE provider_id = ? AND model_id = ?',
  );

  function get(id: string): ProviderRecord | undefined {
    const row = selectOne.get(id);
    return row === undefined ? undefined : mapRecord(asRow(row));
  }

  function listModels(providerId: string): Model[] {
    return selectModels.all(providerId).map((row) => {
      const record = asRow(row);
      const maxOutputTokens = nullableInteger(record, 'max_output_tokens');
      const capabilities = parseCapabilities(record);
      const reasoningEffort = parseReasoningEffort(record);
      return {
        providerId: text(record, 'provider_id'),
        modelId: text(record, 'model_id'),
        label: text(record, 'label'),
        contextWindow: nullableInteger(record, 'context_window'),
        ...(maxOutputTokens === null ? {} : { maxOutputTokens }),
        ...(capabilities === undefined ? {} : { capabilities }),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        isDefault: boolean(record, 'is_default'),
        ...(boolean(record, 'stale') ? { stale: true } : {}),
      };
    });
  }

  return {
    list: () => selectAll.all().map((row) => toProviderView(mapRecord(asRow(row)))),
    get,
    upsert: (input) => {
      const existing = input.id === undefined ? undefined : get(input.id);
      const now = new Date().toISOString();
      if (existing === undefined) {
        const id = input.id ?? newId('prv');
        insert.run(
          id,
          input.kind,
          input.label,
          JSON.stringify(input.config),
          input.secretRef ?? null,
          input.enabled === false ? 0 : 1,
          now,
          now,
        );
        const created = get(id);
        if (created === undefined) throw new Error('provider insert did not persist');
        return toProviderView(created);
      }
      update.run(
        input.kind,
        input.label,
        JSON.stringify(input.config),
        input.enabled === false ? 0 : 1,
        input.secretRef === undefined ? 1 : 0,
        input.secretRef ?? null,
        now,
        existing.id,
      );
      const updated = get(existing.id);
      if (updated === undefined) throw new Error('provider update did not persist');
      return toProviderView(updated);
    },
    remove: (id) => {
      removeRow.run(id);
    },
    listModels,
    listManualModels: (providerId) => {
      const ids = new Set(
        selectManualIds.all(providerId).map((row) => text(asRow(row), 'model_id')),
      );
      return listModels(providerId).filter((model) => ids.has(model.modelId));
    },
    addManualModel: (providerId, modelId, label) =>
      transaction(db, () => {
        upsertManualModel.run(providerId, modelId, label);
        return listModels(providerId);
      }),
    modelsRefreshedAt: (providerId) => {
      const row = selectRefreshedAt.get(providerId);
      return row === undefined ? null : nullableText(asRow(row), 'refreshed_at');
    },
    replaceModels: (providerId, models, refreshedAt = null) =>
      transaction(db, () => {
        deleteModels.run(providerId);
        for (const model of models) {
          insertModel.run(
            providerId,
            model.modelId,
            model.label,
            model.contextWindow,
            model.maxOutputTokens ?? null,
            model.capabilities === undefined || model.capabilities === null
              ? null
              : JSON.stringify(model.capabilities),
            model.reasoningEffort ?? null,
            model.source ?? null,
            model.isDefault ? 1 : 0,
            refreshedAt,
            model.stale === true ? 1 : 0,
            model.manual === true ? 1 : 0,
          );
        }
        return listModels(providerId);
      }),
    repairDefaultCapabilities: () =>
      transaction(db, () => {
        let repaired = 0;
        for (const row of selectCapabilityCandidates.all()) {
          const record = asRow(row);
          let stored: unknown;
          try {
            stored = json(record, 'capabilities');
          } catch {
            // A corrupt object reads as unknown already; leave it for the next write.
            continue;
          }
          if (!isDefaultCapabilities(stored)) continue;
          clearModelCapabilities.run(text(record, 'provider_id'), text(record, 'model_id'));
          repaired += 1;
        }
        return repaired;
      }),
  };
}
