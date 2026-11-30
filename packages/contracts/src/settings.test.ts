import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
  SettingsPatchSchema,
  SettingsSchema,
  SubagentModelChoiceSchema,
  emptySubagentModels,
} from './index.js';

describe('capabilities migration', () => {
  it('parses a stored capabilities row written before webSearch existed', () => {
    // The repo merges settings shallowly, so a stored object replaces the defaults
    // wholesale. This is the exact row the previous release saved.
    const legacy = {
      skills: true,
      connectors: false,
      subagents: true,
      todo: true,
      worktrees: true,
      webFetch: true,
      browser: false,
    };
    const parsed = SettingsSchema.parse({ ...DEFAULT_SETTINGS, capabilities: legacy });
    expect(parsed.capabilities).toEqual({ ...legacy, webSearch: true });
    expect(parsed.capabilities.webSearch).toBe(true);
    expect(parsed.capabilities.browser).toBe(false);
  });
});

describe('spend warning settings', () => {
  it('defaults both thresholds to off and rejects negatives', () => {
    expect(DEFAULT_SETTINGS.spend).toEqual({ warnUsdPerThread: 0, warnUsdPerDay: 0 });
    expect(SettingsSchema.safeParse({ spend: { warnUsdPerThread: -1 } }).success).toBe(false);
    expect(SettingsSchema.safeParse({ spend: { warnUsdPerThread: 5 } }).success).toBe(true);
  });

  it('fills a missing threshold in a patch with 0', () => {
    expect(SettingsPatchSchema.parse({ spend: { warnUsdPerThread: 5 } }).spend).toEqual({
      warnUsdPerThread: 5,
      warnUsdPerDay: 0,
    });
  });
});

describe('subagent effort setting', () => {
  it('keeps a configured effort through a settings round trip', () => {
    const parsed = SettingsSchema.parse({
      subagentModels: {
        ...emptySubagentModels(),
        worker: { providerId: 'prv_1', model: 'big-model', effort: 'high' },
      },
    });
    expect(parsed.subagentModels.worker.effort).toBe('high');
    expect(parsed.subagentModels.worker).toEqual({
      providerId: 'prv_1',
      model: 'big-model',
      effort: 'high',
    });
  });

  it('parses an older settings object that has no effort key', () => {
    const parsed = SettingsSchema.parse({
      subagentModels: {
        ...emptySubagentModels(),
        explorer: { providerId: 'prv_1', model: 'fast-model' },
      },
    });
    expect(parsed.subagentModels.explorer.effort).toBeUndefined();
    expect(parsed.subagentModels.explorer).toEqual({ providerId: 'prv_1', model: 'fast-model' });
  });

  it('accepts null and rejects an unknown level', () => {
    expect(SubagentModelChoiceSchema.parse({ effort: null }).effort).toBeNull();
    expect(SubagentModelChoiceSchema.safeParse({ effort: 'extreme' }).success).toBe(false);
  });

  it('patches one type effort without disturbing the rest', () => {
    const patch = SettingsPatchSchema.parse({
      subagentModels: {
        ...DEFAULT_SETTINGS.subagentModels,
        reviewer: { effort: 'low' },
      },
    });
    expect(patch.subagentModels?.reviewer).toEqual({ effort: 'low' });
  });
});

describe('update channel setting', () => {
  it('keeps nightly through a settings round trip', () => {
    const parsed = SettingsSchema.parse({ updateChannel: 'nightly' });
    expect(parsed.updateChannel).toBe('nightly');
    expect(SettingsPatchSchema.parse({ updateChannel: 'nightly' }).updateChannel).toBe('nightly');
  });

  it('still rejects an unknown channel', () => {
    expect(SettingsSchema.safeParse({ updateChannel: 'canary' }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ updateChannel: 'canary' }).success).toBe(false);
  });
});
