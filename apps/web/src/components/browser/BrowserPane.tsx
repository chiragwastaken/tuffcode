import { Button, EmptyState, IconButton, Input } from '@tuffcode/ui';
import { ArrowLeft, ArrowRight, ExternalLink, Globe, Hand, RotateCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useRpc } from '../../rpc/rpc-context';
import { useAppStore } from '../../store/app-store';

/**
 * A lightweight browser tab for previews and docs: an http(s) URL in a sandboxed
 * iframe (no popups, no top navigation), with back, forward, reload and open
 * externally. Sites that refuse to be framed render blank; the external button is the
 * way out, and the hint below the bar says so instead of pretending.
 */
export function normalizeBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  // `localhost:5173` would parse as a scheme, so local hosts are recognized first.
  const candidate = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(trimmed)
    ? `http://${trimmed}`
    : /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
  try {
    const url = new URL(candidate);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

export interface BrowserPaneProps {
  initialUrl?: string;
}

export function BrowserPane({ initialUrl }: BrowserPaneProps) {
  const rpc = useRpc();
  const takeover = useAppStore((state) => state.browserTakeover);
  const threadId = useAppStore((state) => state.activeThreadId);
  const connected = useAppStore((state) => state.connection === 'open');
  const [leaseBusy, setLeaseBusy] = useState(false);
  const [leaseKnown, setLeaseKnown] = useState(false);
  const [history, setHistory] = useState<string[]>(() =>
    initialUrl === undefined ? [] : [initialUrl],
  );
  const [index, setIndex] = useState(initialUrl === undefined ? -1 : 0);
  const [draft, setDraft] = useState(initialUrl ?? '');
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const leaseRef = useRef(false);
  leaseRef.current = takeover;

  const setLease = useCallback(
    async (active: boolean) => {
      if (threadId === null) return;
      setLeaseBusy(true);
      try {
        await rpc.request('browser.takeover', { threadId, active });
      } finally {
        setLeaseBusy(false);
      }
    },
    [rpc, threadId],
  );

  // The lease is server state: after a renderer reload the event is gone, so read it.
  // Re-read when the socket reconnects; a failed read keeps the buttons pending.
  useEffect(() => {
    if (threadId === null || !connected) return;
    let disposed = false;
    void rpc.request('browser.get', { threadId }).then(
      (state) => {
        if (disposed) return;
        useAppStore.getState().setBrowserTakeover(state.takeover);
        setLeaseKnown(true);
      },
      () => {
        if (!disposed) setLeaseKnown(false);
      },
    );
    return () => {
      disposed = true;
    };
  }, [rpc, threadId, connected]);

  // Closing the pane gives the page back, so a later agent call is not refused forever.
  useEffect(
    () => () => {
      if (!leaseRef.current || threadId === null) return;
      void rpc.request('browser.takeover', { threadId, active: false }).catch(() => undefined);
    },
    [rpc, threadId],
  );
  const current = index >= 0 ? (history[index] ?? null) : null;

  const navigate = useCallback(
    (raw: string) => {
      const url = normalizeBrowserUrl(raw);
      if (url === null) {
        setError('Enter an http or https address.');
        return;
      }
      setError(null);
      setDraft(url);
      setHistory((entries) => [...entries.slice(0, index + 1), url]);
      setIndex((value) => value + 1);
    },
    [index],
  );

  function submit(event: FormEvent): void {
    event.preventDefault();
    navigate(draft);
  }

  function step(delta: number): void {
    const next = index + delta;
    const url = history[next];
    if (url === undefined) return;
    setIndex(next);
    setDraft(url);
  }

  return (
    <div data-testid="browser-pane" className="flex h-full min-h-0 flex-col">
      <form onSubmit={submit} className="flex shrink-0 items-center gap-1 border-b border-border p-2">
        <IconButton icon={ArrowLeft} label="Back" size="sm" disabled={index <= 0} onClick={() => step(-1)} />
        <IconButton
          icon={ArrowRight}
          label="Forward"
          size="sm"
          disabled={index >= history.length - 1}
          onClick={() => step(1)}
        />
        <IconButton
          icon={RotateCw}
          label="Reload"
          size="sm"
          disabled={current === null}
          onClick={() => setReloadKey((value) => value + 1)}
        />
        <Input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Type a URL"
          aria-label="Address"
          spellCheck={false}
          className="h-7 flex-1 text-xs"
          data-testid="browser-address"
        />
        <Button
          variant="ghost"
          size="sm"
          data-testid="browser-takeover"
          disabled={leaseBusy || threadId === null || !leaseKnown}
          onClick={() => void setLease(!takeover)}
        >
          <Hand className="mr-1 size-3" />
          {!leaseKnown ? 'Checking…' : takeover ? 'Release' : 'Take over'}
        </Button>
        <IconButton
          icon={ExternalLink}
          label="Open in your browser"
          size="sm"
          disabled={current === null || window.tuffcode?.openExternal === undefined}
          onClick={() => {
            if (current !== null) window.tuffcode?.openExternal?.(current);
          }}
        />
      </form>
      {takeover ? (
        <p data-testid="browser-taken-over" className="px-3 py-1 text-2xs text-warning-foreground">
          You own the page. The agent cannot act until you release it.
        </p>
      ) : null}
      {error !== null ? <p className="px-3 py-1 text-2xs text-error-foreground">{error}</p> : null}
      {current === null ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState icon={Globe} title="Browse the web" description="Type a URL to open a site. Local dev servers work too." />
        </div>
      ) : (
        <>
          <iframe
            key={`${current}#${reloadKey}`}
            ref={frameRef}
            src={current}
            title="Browser"
            data-testid="browser-frame"
            sandbox="allow-scripts allow-forms allow-same-origin"
            referrerPolicy="no-referrer"
            className="min-h-0 w-full flex-1 border-0 bg-white"
          />
          <p className="shrink-0 border-t border-border px-3 py-1 text-2xs text-muted-foreground">
            A blank page usually means the site does not allow embedding. Open it in your browser instead.
          </p>
        </>
      )}
    </div>
  );
}
