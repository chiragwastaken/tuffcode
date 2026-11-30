import type { CommandRunResult } from '@tuffcode/contracts';
import { describe, expect, it } from 'vitest';
// oxlint-disable-next-line import/default -- Vite types the ?raw module default; oxlint cannot resolve it
import activitySource from '../inspector/ActivityContext.tsx?raw';
import { compactSession } from '../inspector/ActivityContext';
import { compactThread, type CompactRpc } from './compact';
import { compactNow, type CompactNowHooks } from './ContextMeter';
// oxlint-disable-next-line import/default -- Vite types the ?raw module default; oxlint cannot resolve it
import meterSource from './ContextMeter.tsx?raw';

interface RpcCall {
  method: string;
  params: Record<string, unknown>;
}

function recordingRpc(reply: () => Promise<CommandRunResult>): {
  rpc: CompactRpc;
  calls: RpcCall[];
} {
  const calls: RpcCall[] = [];
  const request = (async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    switch (method) {
      case 'commands.run':
        return reply();
      case 'messages.list':
        return [];
      case 'threads.events':
        return { events: [], hasMore: false };
      default:
        throw new Error(`unexpected RPC ${method}`);
    }
  }) as CompactRpc['request'];
  return { rpc: { request }, calls };
}

interface HookLog {
  log: string[];
  hooks: CompactNowHooks;
}

function hookLog(): HookLog {
  const log: string[] = [];
  return {
    log,
    hooks: {
      start: () => log.push('start'),
      finish: () => log.push('finish'),
      close: () => log.push('close'),
      notify: (text) => log.push(`notify:${text}`),
      fail: (message) => log.push(`fail:${message}`),
    },
  };
}

const compacted: CommandRunResult = {
  kind: 'ui',
  action: { type: 'reload-transcript', text: 'Compacted 3 messages; 2 kept.' },
};

const refused: CommandRunResult = {
  kind: 'error',
  message: 'Stop the running turn before compacting.',
};

const buttons: readonly [string, typeof compactNow][] = [
  ['ContextMeter "Compact now"', compactNow],
  ['ActivityContext "Compact session"', compactSession],
];

describe.each(buttons)('%s', (_label, action) => {
  it('runs commands.run with /compact and never sends a chat message', async () => {
    const { rpc, calls } = recordingRpc(async () => compacted);
    const { hooks } = hookLog();

    await action(rpc, 'thr_1', hooks);

    expect(calls.map((call) => call.method)).toEqual([
      'commands.run',
      'messages.list',
      'threads.events',
    ]);
    expect(calls[0]).toEqual({
      method: 'commands.run',
      params: { threadId: 'thr_1', input: '/compact' },
    });
    expect(calls.some((call) => call.method === 'threads.send')).toBe(false);
  });

  it('reports the command result only after the command returns', async () => {
    const { rpc } = recordingRpc(async () => compacted);
    const { log, hooks } = hookLog();

    const run = action(rpc, 'thr_1', hooks);
    expect(log).toEqual(['start']);

    await run;
    expect(log).toContain('notify:Compacted 3 messages; 2 kept.');
  });

  it('shows the command error and no success notice when the compact is refused', async () => {
    const { rpc, calls } = recordingRpc(async () => refused);
    const { log, hooks } = hookLog();

    await action(rpc, 'thr_1', hooks);

    expect(log).toContain('fail:Stop the running turn before compacting.');
    expect(log.some((entry) => entry.startsWith('notify:'))).toBe(false);
    expect(calls.map((call) => call.method)).toEqual(['commands.run']);
    expect(calls.some((call) => call.method === 'threads.send')).toBe(false);
  });
});

describe('compactThread', () => {
  it('shows "Nothing to compact" without reloading or sending', async () => {
    const { rpc, calls } = recordingRpc(async () => ({
      kind: 'text',
      text: 'Nothing to compact: 4 messages are already recent.',
    }));
    const { log, hooks } = hookLog();

    await compactThread(rpc, 'thr_1', hooks);

    expect(log).toContain('notify:Nothing to compact: 4 messages are already recent.');
    expect(calls.map((call) => call.method)).toEqual(['commands.run']);
  });

  it('reports a transport failure and shows no success notice', async () => {
    const { rpc } = recordingRpc(async () => {
      throw new Error('Connection lost.');
    });
    const { log, hooks } = hookLog();

    await compactNow(rpc, 'thr_1', hooks);

    expect(log).toContain('fail:Connection lost.');
    expect(log.some((entry) => entry.startsWith('notify:'))).toBe(false);
  });
});

describe('the compact buttons in source', () => {
  it('never pass /compact to threads.send', () => {
    for (const source of [meterSource, activitySource]) {
      expect(source).not.toMatch(/threads\.send[\s\S]{0,200}?\/compact/);
      expect(source).toContain('compactThread');
    }
  });
});
