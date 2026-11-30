// oxlint-disable-next-line import/no-unassigned-import -- the renderer stylesheet is a global side effect
import './styles/theme.css';
// oxlint-disable-next-line import/no-unassigned-import -- appearance variables and panel motion
import './styles/appearance.css';
import { RouterProvider } from '@tanstack/react-router';
import { themeBase } from '@tuffcode/contracts';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Toaster, toast } from 'sonner';
import { createBrowserBridge, probeSession, readBridge } from './bootstrap';
import { resolveBootOutcome } from './boot';
import { clearRemoteWarningOnOpen, RemoteWarningBanner } from './components/RemoteWarningBanner';
import { applyAppearance, applyTheme } from './components/settings/appearance';
import { PairingScreen } from './components/pairing/PairingScreen';
import { createRpcClient, type RpcClient } from './rpc/client';
import { applyGlobalEvent } from './global-events';
import { RpcProvider } from './rpc/rpc-context';
import { pairFromCode, pairingCodeFromLocation } from './pairing';
import { registerPwa } from './pwa';
import { router } from './router';
import { useAppStore } from './store/app-store';

const container = document.getElementById('root');
if (!container) throw new Error('Missing #root element.');
const root = createRoot(container);

/** Toasts follow the app palette, not the OS, so they match the window around them. */
function ThemedToaster() {
  const theme = useAppStore((state) => state.settings?.theme);
  return (
    <Toaster theme={themeBase(theme ?? 'dark')} position="bottom-right" closeButton />
  );
}

function wireClient(client: RpcClient): void {
  client.onStatus((status) => {
    useAppStore.getState().setConnection(status);
    // The replay frames follow the open, so clearing here lets them decide the outcome
    // instead of leaving a warning from a previous server on screen.
    if (status === 'open') clearRemoteWarningOnOpen();
  });

  // The socket client probes /bootstrap after a close. A 401 is terminal, so this
  // replaces the app and no reconnect loop ever starts.
  client.onSignedOut(() => {
    useAppStore.getState().setConnection('closed');
    renderSignedOut();
  });

  client.onEvent((event) => applyGlobalEvent(event, client));
}

function renderFatal(title: string, detail: string): void {
  root.render(
    <div className="flex h-screen items-center justify-center bg-background p-6">
      <div className="max-w-sm text-center">
        <p className="text-sm font-semibold text-error">{title}</p>
        <p className="mt-2 text-xs leading-5 text-muted-foreground">{detail}</p>
      </div>
    </div>,
  );
}

/**
 * The terminal state for a revoked or expired device. It replaces the app instead of
 * painting an error inside it, because nothing on this page can recover: the session
 * cookie is gone server-side and only a new link from the desktop can pair again.
 */
function renderSignedOut(): void {
  root.render(
    <div
      data-testid="signed-out"
      className="flex h-screen items-center justify-center bg-background p-6"
    >
      <p className="max-w-sm text-center text-sm font-semibold text-error">
        This device is no longer paired, open a new link from the desktop
      </p>
    </div>,
  );
}

async function boot(): Promise<void> {
  // A phone opens the one-time link first. Claiming it sets the session cookie,
  // then the address bar returns to the app so the router never sees /pair.
  const code = pairingCodeFromLocation(window.location);
  if (code !== undefined) {
    try {
      await pairFromCode(code);
    } catch (error) {
      renderFatal(
        'Pairing failed',
        error instanceof Error ? error.message : 'The pairing code was not accepted.',
      );
      return;
    }
    await continueBoot(true);
    return;
  }

  await continueBoot();
}

async function continueBoot(alreadyClaimed = false): Promise<void> {
  const outcome = await resolveBootOutcome({ alreadyClaimed });
  if (outcome.kind === 'pair') {
    // A served page with no session gets a code field instead of a fatal error, so a
    // phone whose camera failed can still pair by typing the code the desktop shows.
    root.render(<PairingScreen onPaired={() => void continueBoot(true)} />);
    return;
  }
  if (outcome.kind === 'fatal') {
    renderFatal(outcome.title, outcome.detail);
    return;
  }
  const resolved = outcome.resolved;

  // A served page has no preload, so the renderer gets a bridge whose native only
  // methods stay absent before any component can call one.
  if (readBridge() === undefined) {
    window.tuffcode = createBrowserBridge(resolved.bootstrap, (message) => {
      toast.error(message);
    });
  }

  useAppStore.getState().setBootstrap(resolved.bootstrap);

  // The phone shell registers its service worker itself. A browser that refuses (an
  // insecure LAN address, for example) stays online only; the boot is never blocked.
  await registerPwa();

  const client = createRpcClient({
    url: resolved.wsUrl,
    token: resolved.bootstrap.token,
    probeAuth: () => probeSession(),
  });
  wireClient(client);

  let loadError: unknown = null;
  try {
    await useAppStore.getState().loadInitial(client);
  } catch (error) {
    loadError = error;
  }

  const storedSettings = useAppStore.getState().settings;
  applyTheme(storedSettings?.theme ?? 'dark');
  if (storedSettings) applyAppearance(storedSettings);

  root.render(
    <StrictMode>
      <RpcProvider client={client}>
        <RemoteWarningBanner />
        <RouterProvider router={router} />
        <ThemedToaster />
      </RpcProvider>
    </StrictMode>,
  );

  if (loadError) {
    const message =
      loadError instanceof Error ? loadError.message : 'Could not load projects from the server.';
    setTimeout(() => toast.error(message), 0);
  }
}

void boot();
