import {
  Button,
  EmptyState,
  IconButton,
  Spinner,
  TERMINAL_FONT_SIZE,
  cn,
  focusRing,
} from '@tuffcode/ui';
import { Plus, X } from 'lucide-react';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useRpc } from '../../rpc/rpc-context';
import { useAppStore } from '../../store/app-store';
import { TerminalError, terminalErrorMessage } from './TerminalError';
import { TerminalView } from './TerminalView';
import { measureTerminalSize } from './terminal-size';
import {
  subscribeTerminalRequests,
  takeTerminalRequest,
  terminalCdCommand,
  type TerminalShellFamily,
} from './terminal-requests';
import { initialTerminalTabs, terminalTabsReducer } from './terminal-tabs';

export interface TerminalPanelProps {
  threadId: string;
  className?: string;
}

type OpenState = { status: 'idle' } | { status: 'opening' } | { status: 'error'; error: string };

export type TerminalOpenState = OpenState;

const IDLE: OpenState = { status: 'idle' };

export interface TerminalOpenerHooks {
  /** Opens one pty for the current thread. */
  open(): Promise<{ terminalId: string; shellFamily: TerminalShellFamily }>;
  /** Closes a pty whose result arrived after the panel moved on. */
  close(terminalId: string): void;
  /** Adopts a pty that is still wanted. */
  opened(terminalId: string): void;
  state(state: OpenState): void;
  error(cause: unknown): string;
}

export interface TerminalOpener {
  /**
   * One spawn at a time: a second caller joins the in-flight promise instead of
   * opening another pty, so a mount that races a request cannot drop its result.
   */
  spawn(): Promise<string | null>;
  /** Invalidates in-flight work for a previous thread; the next spawn starts fresh. */
  reset(): void;
  /** Stops publishing results after unmount. */
  dispose(): void;
}

export function createTerminalOpener(hooks: TerminalOpenerHooks): TerminalOpener {
  let generation = 0;
  let inFlight: Promise<string | null> | null = null;
  let live = true;

  function spawn(): Promise<string | null> {
    const current = inFlight;
    if (current !== null) return current;
    const started = generation;
    hooks.state({ status: 'opening' });
    const promise = hooks
      .open()
      .then(({ terminalId }) => {
        // A newer thread (or an unmount) owns the panel now; never leak the pty.
        if (!live || started !== generation) {
          hooks.close(terminalId);
          return null;
        }
        hooks.opened(terminalId);
        hooks.state(IDLE);
        return terminalId;
      })
      .catch((cause: unknown) => {
        if (live && started === generation) {
          hooks.state({ status: 'error', error: hooks.error(cause) });
        }
        return null;
      })
      .finally(() => {
        if (inFlight === promise) inFlight = null;
      });
    inFlight = promise;
    return promise;
  }

  return {
    spawn,
    reset(): void {
      generation += 1;
      inFlight = null;
    },
    dispose(): void {
      live = false;
      generation += 1;
      inFlight = null;
    },
  };
}

function terminalTabTitle(index: number): string {
  return `Terminal ${index + 1}`;
}

export function TerminalPanel({ threadId, className }: TerminalPanelProps) {
  const rpc = useRpc();
  const [tabs, dispatch] = useReducer(terminalTabsReducer, initialTerminalTabs);
  const [openState, setOpenState] = useState<OpenState>(IDLE);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // The pty opens at the size the current font implies. It lives in a ref so a font
  // change does not restart the terminal: xterm refits and sends terminal.resize.
  const fontSize = useAppStore((state) => state.settings?.terminalFontSize ?? TERMINAL_FONT_SIZE);
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const ownedRef = useRef<Set<string>>(new Set<string>());
  const mountedRef = useRef(true);
  const pendingCdRef = useRef<string | null>(null);
  // The server resolves the shell (settings, $SHELL, fallbacks); quote for what it reports.
  const shellFamilyRef = useRef<TerminalShellFamily | undefined>(undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const sendCd = useCallback(
    (terminalId: string, path: string): void => {
      void rpc
        .request('terminal.input', { terminalId, data: terminalCdCommand(path, shellFamilyRef.current) })
        .catch((cause: unknown) => toast.error(terminalErrorMessage(cause)));
    },
    [rpc],
  );

  // The opener runs outside React's render cycle, so it reads the current thread and
  // rpc from refs rather than from the closure that created it.
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  const openerRef = useRef<TerminalOpener | null>(null);
  if (openerRef.current === null) {
    openerRef.current = createTerminalOpener({
      open: async () => {
        const size = measureTerminalSize(bodyRef.current, fontSizeRef.current);
        const result = await rpcRef.current.request('terminal.open', {
          threadId: threadIdRef.current,
          cols: size.cols,
          rows: size.rows,
        });
        shellFamilyRef.current = result.shellFamily;
        return result;
      },
      close: (terminalId) => {
        void rpcRef.current.request('terminal.close', { terminalId }).catch(() => {});
      },
      opened: (terminalId) => {
        ownedRef.current.add(terminalId);
        dispatch({ type: 'open', terminalId });
      },
      state: (state) => {
        if (mountedRef.current) setOpenState(state);
      },
      error: (cause) => terminalErrorMessage(cause),
    });
  }
  const opener = openerRef.current;

  const spawn = useCallback(async (): Promise<void> => {
    const terminalId = await opener.spawn();
    const pending = pendingCdRef.current;
    if (pending !== null && terminalId !== null) {
      pendingCdRef.current = null;
      sendCd(terminalId, pending);
    }
  }, [opener, sendCd]);

  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = tabs.activeId;

  // A diff file asked for a terminal at its directory: reuse the open pty or
  // open one, then cd before the user types anything.
  useEffect(() => {
    function handleRequest(): void {
      const path = takeTerminalRequest();
      if (path === null) return;
      const activeId = activeIdRef.current;
      if (activeId !== null) {
        sendCd(activeId, path);
        return;
      }
      pendingCdRef.current = path;
      void spawn();
    }

    const unsubscribe = subscribeTerminalRequests(handleRequest);
    handleRequest();
    return unsubscribe;
  }, [sendCd, spawn]);

  // One terminal per thread: reset the strip and close every pty on change or unmount.
  // The mount does not bump the opener generation: a request effect that spawned just
  // before this effect must keep its result. Only the cleanup invalidates in-flight work.
  useEffect(() => {
    const owned = ownedRef.current;
    dispatch({ type: 'reset' });
    void spawn();

    return () => {
      opener.reset();
      for (const terminalId of owned) {
        void rpc.request('terminal.close', { terminalId }).catch(() => {});
      }
      owned.clear();
    };
  }, [opener, rpc, spawn]);

  // Unmount is the only place that stops the opener from publishing results.
  useEffect(() => () => opener.dispose(), [opener]);

  const closeTerminal = useCallback(
    (terminalId: string) => {
      ownedRef.current.delete(terminalId);
      dispatch({ type: 'close', terminalId });
      void rpc.request('terminal.close', { terminalId }).catch(() => {});
    },
    [rpc],
  );

  const reopenTerminal = useCallback(
    (terminalId: string) => {
      ownedRef.current.delete(terminalId);
      dispatch({ type: 'close', terminalId });
      void rpc.request('terminal.close', { terminalId }).catch(() => {});
      void spawn();
    },
    [rpc, spawn],
  );

  const activeId = tabs.activeId;
  const opening = openState.status === 'opening';

  return (
    <section
      aria-label="Terminal"
      data-testid="terminal-panel"
      className={cn(
        'flex h-full min-h-0 flex-col bg-terminal-background text-foreground',
        className,
      )}
    >
      <div className="flex h-[var(--row-height)] shrink-0 items-center gap-1 border-b border-border px-2">
        <div
          role="group"
          aria-label="Terminals"
          className="flex min-w-0 items-center gap-1 overflow-x-auto"
        >
          {tabs.tabs.map((tab, index) => {
            const title = terminalTabTitle(index);
            const selected = tab.terminalId === activeId;
            return (
              <div
                key={tab.terminalId}
                className={cn(
                  'flex h-7 shrink-0 items-center rounded-sm',
                  selected
                    ? 'bg-surface-raised text-foreground'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                )}
              >
                <button
                  type="button"
                  aria-pressed={selected}
                  title={title}
                  className={cn(
                    'h-full max-w-40 truncate rounded-sm pl-2.5 pr-1 text-xs font-medium',
                    focusRing,
                  )}
                  onClick={() => dispatch({ type: 'activate', terminalId: tab.terminalId })}
                >
                  {title}
                </button>
                <IconButton
                  icon={X}
                  label={`Close ${title}`}
                  size="sm"
                  className="size-6 rounded-l-none [&_svg]:size-3"
                  onClick={() => closeTerminal(tab.terminalId)}
                />
              </div>
            );
          })}
        </div>

        <IconButton
          icon={Plus}
          label="New terminal"
          size="sm"
          disabled={opening}
          onClick={() => void spawn()}
        />
        {opening && tabs.tabs.length > 0 ? <Spinner size="sm" label="Opening terminal" /> : null}
      </div>

      {openState.status === 'error' ? (
        <div className="shrink-0 border-b border-border p-2">
          <TerminalError message={openState.error} onRetry={() => void spawn()} />
        </div>
      ) : null}

      <div ref={bodyRef} className="relative min-h-0 flex-1 overflow-hidden">
        {tabs.tabs.map((tab) => (
          <TerminalView
            key={tab.terminalId}
            terminalId={tab.terminalId}
            rpc={rpc}
            active={tab.terminalId === activeId}
            onReopen={reopenTerminal}
          />
        ))}

        {tabs.tabs.length === 0 ? (
          <div className="flex h-full items-center justify-center px-3">
            {opening ? (
              <span className="flex items-center gap-2 text-xs text-muted-foreground">
                <Spinner size="sm" label="Opening terminal" />
                Starting terminal
              </span>
            ) : (
              <EmptyState
                variant="inline"
                title="No terminal open."
                action={
                  <Button size="sm" variant="outline" onClick={() => void spawn()}>
                    New terminal
                  </Button>
                }
                className="w-full"
              />
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
