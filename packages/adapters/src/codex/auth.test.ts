import { describe, expect, it } from 'vitest';
import { decideCodexAuth, type CodexAuthReport } from './auth.js';

function report(overrides: Partial<CodexAuthReport> = {}): CodexAuthReport {
  return { requiresOpenaiAuth: true, signedIn: false, provider: null, ...overrides };
}

const env = { NVIDIA_PROXY_KEY: 'dummy' };

describe('decideCodexAuth', () => {
  it('allows a custom provider that supplies its own endpoint and key', () => {
    const decision = decideCodexAuth(
      report({
        requiresOpenaiAuth: false,
        provider: { id: 'nvidia', mode: 'environmentVariable', envKey: 'NVIDIA_PROXY_KEY' },
      }),
      env,
    );

    expect(decision).toEqual({ state: 'ready' });
  });

  it('allows a custom provider that needs no key at all', () => {
    const decision = decideCodexAuth(
      report({
        requiresOpenaiAuth: false,
        provider: { id: 'local', mode: 'none', envKey: null },
      }),
      env,
    );

    expect(decision).toEqual({ state: 'ready' });
  });

  it('refuses a default OpenAI provider with no login and names the remedy', () => {
    const decision = decideCodexAuth(report(), env);

    expect(decision.state).toBe('blocked');
    expect(decision.state === 'blocked' ? decision.message : '').toContain('codex login');
  });

  it('allows a default OpenAI provider once a login is stored', () => {
    expect(decideCodexAuth(report({ signedIn: true }), env)).toEqual({ state: 'ready' });
  });

  it('refuses a custom provider that requires OpenAI auth with no login', () => {
    const decision = decideCodexAuth(
      report({
        requiresOpenaiAuth: true,
        provider: { id: 'vendor', mode: 'externallyConfigured', envKey: null },
      }),
      env,
    );

    expect(decision.state).toBe('blocked');
    expect(decision.state === 'blocked' ? decision.message : '').toContain('codex login');
  });

  it('refuses a custom provider whose key variable is missing and names it', () => {
    const decision = decideCodexAuth(
      report({
        requiresOpenaiAuth: false,
        provider: { id: 'nvidia', mode: 'environmentVariable', envKey: 'MISSING_PROXY_KEY' },
      }),
      env,
    );

    expect(decision.state).toBe('blocked');
    const message = decision.state === 'blocked' ? decision.message : '';
    expect(message).toContain('MISSING_PROXY_KEY');
    expect(message).toContain('nvidia');
  });

  it('treats a blank key variable as missing', () => {
    const decision = decideCodexAuth(
      report({
        requiresOpenaiAuth: false,
        provider: { id: 'nvidia', mode: 'environmentVariable', envKey: 'BLANK_PROXY_KEY' },
      }),
      { BLANK_PROXY_KEY: '   ' },
    );

    expect(decision.state).toBe('blocked');
  });

  it('refuses an environmentVariable provider that names no variable', () => {
    const decision = decideCodexAuth(
      report({
        requiresOpenaiAuth: false,
        provider: { id: 'nvidia', mode: 'environmentVariable', envKey: null },
      }),
      env,
    );

    expect(decision.state).toBe('blocked');
    const message = decision.state === 'blocked' ? decision.message : '';
    expect(message).toContain('nvidia');
    expect(message).toContain('names no variable');
  });

  it('refuses an inherited variable name such as __proto__ without reading it', () => {
    const decision = decideCodexAuth(
      report({
        requiresOpenaiAuth: false,
        provider: { id: 'nvidia', mode: 'environmentVariable', envKey: '__proto__' },
      }),
      {},
    );

    expect(decision.state).toBe('blocked');
    expect(decision.state === 'blocked' ? decision.message : '').toContain('__proto__');
  });

  it('refuses an unknown auth mode and names it', () => {
    const decision = decideCodexAuth(
      report({
        requiresOpenaiAuth: false,
        provider: { id: 'vendor', mode: 'oauth2', envKey: null },
      }),
      env,
    );

    expect(decision.state).toBe('blocked');
    expect(decision.state === 'blocked' ? decision.message : '').toContain('oauth2');
  });

  it('refuses a provider whose auth mode was not reported', () => {
    const decision = decideCodexAuth(
      report({
        requiresOpenaiAuth: false,
        provider: { id: 'vendor', mode: null, envKey: null },
      }),
      env,
    );

    expect(decision.state).toBe('blocked');
    expect(decision.state === 'blocked' ? decision.message : '').toContain('not reported');
  });

  it('does not invent a refusal when the provider list is unavailable', () => {
    expect(decideCodexAuth(report({ requiresOpenaiAuth: false }), env)).toEqual({ state: 'ready' });
  });
});
