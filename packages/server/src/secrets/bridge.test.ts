import { afterEach, describe, expect, it, vi } from 'vitest';
import { envSecretName } from '@tuffcode/contracts';
import {
  EnvSecretMissingError,
  EnvSecretReadOnlyError,
  createSecretBridge,
  secretsBridgeUnavailableMessage,
  type SecretPort,
} from './bridge.js';

interface FakePort extends SecretPort {
  sent: unknown[];
  /** Replies the way Electron's utility process does: wrapped in a MessageEvent. */
  reply(message: unknown): void;
  /** Replies the way Node's process.on('message') does: the payload itself. */
  replyRaw(message: unknown): void;
  close(): void;
}

function createFakePort(): FakePort {
  const listeners: ((message?: unknown) => void)[] = [];
  const closers: ((message?: unknown) => void)[] = [];
  const sent: unknown[] = [];
  return {
    sent,
    postMessage: (message) => {
      sent.push(message);
    },
    on: (event, listener) => {
      if (event === 'message') listeners.push(listener);
      else closers.push(listener);
    },
    reply: (message) => {
      const event = new MessageEvent('message', { data: message });
      for (const listener of listeners) listener(event);
    },
    replyRaw: (message) => {
      for (const listener of listeners) listener(message);
    },
    close: () => {
      for (const listener of closers) listener();
    },
  };
}

function lastRequest(port: FakePort): Record<string, unknown> {
  const message = port.sent.at(-1);
  if (typeof message !== 'object' || message === null) throw new Error('no request sent');
  return message as Record<string, unknown>;
}

describe('secret bridge', () => {
  const bridges: { dispose(): void }[] = [];

  afterEach(() => {
    for (const bridge of bridges.splice(0)) bridge.dispose();
  });

  it('sends exactly a secret.get request and resolves the matching result', async () => {
    const port = createFakePort();
    const bridge = createSecretBridge(port, { env: {} });
    bridges.push(bridge);

    const pending = bridge.get('provider:prv_1');
    const request = lastRequest(port);
    expect(request).toEqual({
      id: request['id'],
      type: 'secret.get',
      key: 'provider:prv_1',
    });
    expect(typeof request['id']).toBe('string');

    port.reply({ id: request['id'], type: 'secret.result', ok: true, value: 'sk-live' });
    await expect(pending).resolves.toBe('sk-live');
  });

  it('resolves a MessageEvent-wrapped reply and a raw payload alike', async () => {
    const port = createFakePort();
    const bridge = createSecretBridge(port, { env: {} });
    bridges.push(bridge);

    // Electron's utility process wraps parentPort payloads in a MessageEvent.
    const wrapped = bridge.get('provider:prv_wrapped');
    port.reply({ id: lastRequest(port)['id'], type: 'secret.result', ok: true, value: 'sk-wrapped' });
    await expect(wrapped).resolves.toBe('sk-wrapped');

    // Node's process.on('message') and older test seams deliver the payload itself.
    const raw = bridge.get('provider:prv_raw');
    port.replyRaw({ id: lastRequest(port)['id'], type: 'secret.result', ok: true, value: 'sk-raw' });
    await expect(raw).resolves.toBe('sk-raw');
  });

  it('accepts the desktop reply shape without a type discriminator', async () => {
    const port = createFakePort();
    const bridge = createSecretBridge(port, { env: {} });
    bridges.push(bridge);

    const pending = bridge.get('provider:prv_1');
    // apps/desktop correlates replies by id and does not echo a type.
    port.reply({ id: lastRequest(port)['id'], ok: true, value: 'sk-from-main' });
    await expect(pending).resolves.toBe('sk-from-main');

    const missing = bridge.get('provider:prv_2');
    port.reply({ id: lastRequest(port)['id'], ok: true });
    await expect(missing).resolves.toBeNull();
  });

  it('forwards an empty secret value on set and resolves on success', async () => {
    const port = createFakePort();
    const bridge = createSecretBridge(port, { env: {} });
    bridges.push(bridge);

    const pending = bridge.set('provider:prv_1', '');
    const request = lastRequest(port);
    expect(request).toEqual({
      id: request['id'],
      type: 'secret.set',
      key: 'provider:prv_1',
      value: '',
    });

    port.reply({ id: request['id'], type: 'secret.result', ok: true });
    await expect(pending).resolves.toBeUndefined();
  });

  it('ignores unknown ids and wrong types, and resolves concurrent requests by id', async () => {
    const port = createFakePort();
    const bridge = createSecretBridge(port, { env: {} });
    bridges.push(bridge);

    const first = bridge.get('provider:prv_a');
    const firstId = lastRequest(port)['id'];
    const second = bridge.get('provider:prv_b');
    const secondId = lastRequest(port)['id'];

    port.reply({ id: 'sec_unknown', type: 'secret.result', ok: true, value: 'wrong' });
    port.reply({ id: firstId, type: 'secret.not-result', ok: true, value: 'wrong' });
    port.reply({ id: secondId, type: 'secret.result', ok: true, value: 'second' });
    port.reply({ id: firstId, type: 'secret.result', ok: true, value: 'first' });

    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
  });

  it('resolves null for an empty or failed value', async () => {
    const port = createFakePort();
    const bridge = createSecretBridge(port, { env: {} });
    bridges.push(bridge);

    const empty = bridge.get('provider:prv_a');
    port.reply({ id: lastRequest(port)['id'], type: 'secret.result', ok: true, value: '' });
    await expect(empty).resolves.toBeNull();

    const failed = bridge.get('provider:prv_b');
    port.reply({ id: lastRequest(port)['id'], type: 'secret.result', ok: false, error: 'denied' });
    await expect(failed).resolves.toBeNull();
  });

  it('times out a pending request with a clear error', async () => {
    const port = createFakePort();
    const bridge = createSecretBridge(port, { env: {}, timeoutMs: 10 });
    bridges.push(bridge);

    await expect(bridge.get('provider:prv_a')).rejects.toThrow(/timed out/);
  });

  it('accepts a slow reply that arrives after the old five second timeout', async () => {
    vi.useFakeTimers();
    try {
      const port = createFakePort();
      const bridge = createSecretBridge(port, { env: {} });
      bridges.push(bridge);

      const pending = bridge.set('provider:prv_a', 'sk-slow');
      const request = lastRequest(port);
      vi.advanceTimersByTime(6_000);
      port.replyRaw({ id: request['id'], ok: true });

      await expect(pending).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects every pending request when the port closes', async () => {
    const port = createFakePort();
    const bridge = createSecretBridge(port, { env: {} });
    bridges.push(bridge);

    const first = bridge.get('provider:prv_a');
    const second = bridge.set('provider:prv_b', 'value');
    port.close();

    await expect(first).rejects.toThrow('secret bridge closed');
    await expect(second).rejects.toThrow('secret bridge closed');
  });

  it('has no fallback without a port and never reads the environment unasked', async () => {
    const bridge = createSecretBridge(undefined, {
      env: { TUFFCODE_SECRET_PROVIDER_PRV_A: 'from-env' },
    });
    bridges.push(bridge);
    expect(bridge.available).toBe(false);
    expect(bridge.backend).toBe('none');
    await expect(bridge.get('provider:prv_a')).resolves.toBeNull();
    await expect(bridge.set('provider:prv_a', 'value')).rejects.toThrow(
      secretsBridgeUnavailableMessage(),
    );
  });

  it('reads the documented variable when the env backend is selected', async () => {
    const bridge = createSecretBridge(undefined, {
      env: {
        TUFFCODE_SECRETS_BACKEND: 'env',
        TUFFCODE_SECRET_PROVIDER_PRV_1: 'sk-from-environment',
      },
    });
    bridges.push(bridge);

    expect(bridge.backend).toBe('env');
    expect(bridge.available).toBe(true);
    expect(envSecretName('provider:prv_1')).toBe('TUFFCODE_SECRET_PROVIDER_PRV_1');
    await expect(bridge.get('provider:prv_1')).resolves.toBe('sk-from-environment');
  });

  it('names the missing variable instead of reporting a bare failure', async () => {
    const bridge = createSecretBridge(undefined, { env: { TUFFCODE_SECRETS_BACKEND: 'env' } });
    bridges.push(bridge);

    const failure = await bridge.get('provider:prv_missing').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(EnvSecretMissingError);
    expect((failure as EnvSecretMissingError).variable).toBe(
      'TUFFCODE_SECRET_PROVIDER_PRV_MISSING',
    );
    expect((failure as Error).message).toContain('TUFFCODE_SECRET_PROVIDER_PRV_MISSING');
  });

  it('never writes a key in env mode and says where the key belongs', async () => {
    const env = {
      TUFFCODE_SECRETS_BACKEND: 'env',
      TUFFCODE_SECRET_PROVIDER_PRV_1: 'sk-kept',
    };
    const bridge = createSecretBridge(undefined, { env });
    bridges.push(bridge);

    const failure = await bridge.set('provider:prv_1', 'sk-new').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(EnvSecretReadOnlyError);
    expect((failure as Error).message).toContain('TUFFCODE_SECRET_PROVIDER_PRV_1');
    expect(env.TUFFCODE_SECRET_PROVIDER_PRV_1).toBe('sk-kept');
    await expect(bridge.get('provider:prv_1')).resolves.toBe('sk-kept');
  });

  it('keeps safeStorage as the default when only a secret variable is set', async () => {
    const port = createFakePort();
    const bridge = createSecretBridge(port, {
      env: { TUFFCODE_SECRET_PROVIDER_PRV_A: 'from-env' },
    });
    bridges.push(bridge);

    expect(bridge.backend).toBe('safeStorage');
    const pending = bridge.get('provider:prv_a');
    expect(lastRequest(port)['type']).toBe('secret.get');
    port.reply({ id: lastRequest(port)['id'], ok: true, value: 'sk-keyring' });
    await expect(pending).resolves.toBe('sk-keyring');
  });
});
