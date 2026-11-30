import { describe, expect, it } from 'vitest';
import { BROWSER_TOOL, type ToolParameters } from './tools';

/** The subset of JSON Schema the tool declarations use: required, enum, oneOf, closed. */
function accepts(parameters: ToolParameters, value: Record<string, unknown>): boolean {
  for (const key of Object.keys(value)) {
    if (!(key in parameters.properties)) return false;
  }
  const branches = parameters.oneOf;
  if (branches !== undefined) {
    return branches.some((branch) => {
      const action = value['action'];
      const allowed = branch.properties['action']?.enum;
      if (allowed !== undefined && (typeof action !== 'string' || !allowed.includes(action))) {
        return false;
      }
      return branch.required.every((key) => value[key] !== undefined);
    });
  }
  return parameters.required.every((key) => value[key] !== undefined);
}

describe('BROWSER_TOOL schema', () => {
  it('declares every argument and accepts a click from a snapshot ref', () => {
    const parameters = BROWSER_TOOL.parameters;
    for (const key of ['action', 'ref', 'role', 'name', 'text', 'key', 'url']) {
      expect(parameters.properties[key]).toBeDefined();
    }
    expect(
      accepts(parameters, { action: 'click', ref: '@e1', role: 'button', name: 'Send' }),
    ).toBe(true);
    expect(accepts(parameters, { action: 'snapshot' })).toBe(true);
    expect(accepts(parameters, { action: 'navigate', url: 'https://example.com' })).toBe(true);
    expect(accepts(parameters, { action: 'navigate' })).toBe(false);
  });

  it('rejects an interaction without a ref and an unknown argument', () => {
    const parameters = BROWSER_TOOL.parameters;
    expect(accepts(parameters, { action: 'click', role: 'button', name: 'Send' })).toBe(false);
    expect(
      accepts(parameters, {
        action: 'click',
        ref: '@e1',
        role: 'button',
        name: 'Send',
        extra: 1,
      }),
    ).toBe(false);
  });

  it('lists every action in the description', () => {
    for (const action of [
      'snapshot',
      'console',
      'requests',
      'url',
      'navigate',
      'click',
      'type',
      'scroll',
      'press',
    ]) {
      expect(BROWSER_TOOL.description).toContain(action);
    }
  });
});
