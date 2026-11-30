import { describe, expect, it, vi } from 'vitest';

// The component pulls the whole terminal stack; the opener is pure, so stub the parts
// that need a DOM or a live rpc and import only the factory.
vi.mock('@tuffcode/ui', () => ({
  Button: () => null,
  EmptyState: () => null,
  IconButton: () => null,
  Spinner: () => null,
  TERMINAL_FONT_SIZE: 13,
  cn: (...values: unknown[]) =>
    values.filter((value) => typeof value === 'string' && value.length > 0).join(' '),
  focusRing: '',
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('./TerminalView', () => ({ TerminalView: () => null }));
vi.mock('../../rpc/rpc-context', () => ({ useRpc: () => ({ request: vi.fn() }) }));
vi.mock('../../store/app-store', () => ({
  useAppStore: (selector: (state: unknown) => unknown) => selector({ settings: undefined }),
}));

import { createTerminalOpener, type TerminalOpenState } from './TerminalPanel';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function harness() {
  const states: TerminalOpenState[] = [];
  const opened: string[] = [];
  const closed: string[] = [];
  const pending = deferred<{ terminalId: string; shellFamily: 'posix' }>();
  let opens = 0;
  const opener = createTerminalOpener({
    open: () => {
      opens += 1;
      return pending.promise;
    },
    close: (terminalId) => closed.push(terminalId),
    opened: (terminalId) => opened.push(terminalId),
    state: (state) => states.push(state),
    error: (cause) => (cause instanceof Error ? cause.message : 'open failed'),
  });
  return { opener, states, opened, closed, pending, opens: () => opens };
}

describe('createTerminalOpener', () => {
  it('keeps the first spawn when the mount effect joins it', async () => {
    const h = harness();

    // The request effect spawns, then the mount effect runs while the open is in
    // flight. The second call must join the first, not start another pty.
    const requested = h.opener.spawn();
    const mounted = h.opener.spawn();
    expect(h.opens()).toBe(1);
    expect(h.states).toEqual([{ status: 'opening' }]);

    h.pending.resolve({ terminalId: 'term_1', shellFamily: 'posix' });
    await expect(requested).resolves.toBe('term_1');
    await expect(mounted).resolves.toBe('term_1');
    expect(h.opened).toEqual(['term_1']);
    expect(h.closed).toEqual([]);
    expect(h.states.at(-1)).toEqual({ status: 'idle' });
  });

  it('closes the pty of a spawn invalidated by a thread reset', async () => {
    const h = harness();
    const first = h.opener.spawn();
    h.opener.reset();

    h.pending.resolve({ terminalId: 'term_old', shellFamily: 'posix' });
    await expect(first).resolves.toBeNull();
    expect(h.closed).toEqual(['term_old']);
    expect(h.opened).toEqual([]);
    expect(h.states).toEqual([{ status: 'opening' }]);
  });

  it('publishes an error when the open fails', async () => {
    const h = harness();
    const spawn = h.opener.spawn();
    h.pending.reject(new Error('no usable shell found'));
    await expect(spawn).resolves.toBeNull();
    expect(h.states.at(-1)).toEqual({
      status: 'error',
      error: 'no usable shell found',
    });
  });

  it('stops publishing results after dispose', async () => {
    const h = harness();
    const spawn = h.opener.spawn();
    h.opener.dispose();
    h.pending.resolve({ terminalId: 'term_gone', shellFamily: 'posix' });

    await expect(spawn).resolves.toBeNull();
    expect(h.closed).toEqual(['term_gone']);
    expect(h.opened).toEqual([]);
    expect(h.states).toEqual([{ status: 'opening' }]);
  });
});
