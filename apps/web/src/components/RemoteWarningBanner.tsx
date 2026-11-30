import {
  remoteHintChanged,
  remoteListenerChanged,
  type RemoteSettings,
  type ServerEvent,
} from '@tuffcode/contracts';
import { Button } from '@tuffcode/ui';
import { useSyncExternalStore } from 'react';
import { useAppStore } from '../store/app-store';

/** Warnings the remote access surface owns. Anything else is left to the rest of the app. */
const REMOTE_WARNING_CODES: Readonly<Record<string, true>> = {
  'remote-bind-failed': true,
  'remote-reconfigure-failed': true,
  'remote-firewall-hint': true,
};

type ServerWarning = Extract<ServerEvent, { type: 'server.warning' }>['payload'];

export interface RemoteWarning {
  readonly id: number;
  readonly code: string;
  readonly message: string;
  /** The server process that emitted it; a new process failing is a new failure. */
  readonly instance?: string;
}

export interface RemoteWarningState {
  readonly warning: RemoteWarning | null;
  readonly dismissed: boolean;
}

export const INITIAL_REMOTE_WARNING_STATE: RemoteWarningState = {
  warning: null,
  dismissed: false,
};

export type RemoteWarningAction =
  | { readonly type: 'warning'; readonly payload: ServerWarning }
  | { readonly type: 'dismiss' }
  | { readonly type: 'clear' };

/**
 * A later warning always replaces the current one and clears the dismissal, so
 * dismissing one failure never hides the next. Unrelated warning codes pass through.
 */
export function reduceRemoteWarning(
  state: RemoteWarningState,
  action: RemoteWarningAction,
): RemoteWarningState {
  if (action.type === 'clear') {
    return state.warning === null ? state : INITIAL_REMOTE_WARNING_STATE;
  }
  if (action.type === 'dismiss') {
    return state.warning === null || state.dismissed ? state : { ...state, dismissed: true };
  }
  const { code, message, replayed, instance } = action.payload;
  if (code === undefined || REMOTE_WARNING_CODES[code] !== true) return state;
  // A reconnect replays the ring, so the identical frame arrives again; that must not
  // re-arm a banner the user dismissed. A live frame is never suppressed: it means the
  // failure is happening now. A frame from a different server process is also never
  // suppressed, because a new process failing is a new failure even with identical text.
  // A frame without an instance (an older server) keeps the pre-instance rule.
  const sameInstance = instance === undefined || state.warning?.instance === instance;
  if (
    replayed === true &&
    state.warning !== null &&
    state.warning.code === code &&
    state.warning.message === message &&
    sameInstance
  ) {
    return state;
  }
  return {
    warning: {
      id: (state.warning?.id ?? 0) + 1,
      code,
      message,
      ...(instance === undefined ? {} : { instance }),
    },
    dismissed: false,
  };
}

let state: RemoteWarningState = INITIAL_REMOTE_WARNING_STATE;
const listeners = new Set<() => void>();

function publish(next: RemoteWarningState): void {
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
}

/** Fed from the socket wiring for every `server.warning` frame, before React mounts. */
export function publishRemoteWarning(payload: ServerWarning): void {
  publish(reduceRemoteWarning(state, { type: 'warning', payload }));
}

export function dismissRemoteWarning(): void {
  publish(reduceRemoteWarning(state, { type: 'dismiss' }));
}

/** Drops the banner: the listener came up, or remote was turned off. */
export function clearRemoteWarning(): void {
  publish(reduceRemoteWarning(state, { type: 'clear' }));
}

/**
 * A socket opened. The replay that follows decides the outcome: a still-live warning
 * re-arms it, and an empty ring leaves it cleared. A dismissed warning is left alone so
 * the replay's identical frame cannot undo the dismissal.
 */
export function clearRemoteWarningOnOpen(): void {
  if (state.warning === null || state.dismissed) return;
  publish(INITIAL_REMOTE_WARNING_STATE);
}

/**
 * A settings event. Only the fields that actually rebind the listener clear a failure;
 * `publicUrl`, `allowedOrigins` and `allowInsecureLan` leave a live bind failure alone.
 * A failed rebind emits its own `remote-reconfigure-failed`, so clearing cannot hide one.
 * The firewall hint is about the address phones use, so only a `publicUrl` change clears it.
 */
export function applyRemoteSettingsChange(
  previous: RemoteSettings | undefined,
  next: RemoteSettings,
): void {
  if (remoteListenerChanged(previous, next)) {
    if (state.warning !== null) publish(INITIAL_REMOTE_WARNING_STATE);
    return;
  }
  if (remoteHintChanged(previous, next) && state.warning?.code === 'remote-firewall-hint') {
    publish(INITIAL_REMOTE_WARNING_STATE);
  }
}

/**
 * True when this client should render the banner. A paired phone has no desktop chrome
 * and no control over the desktop's firewall, so the desktop's warning is not its own.
 */
export function shouldShowRemoteWarning(
  isRemoteClient: boolean,
  current: RemoteWarningState,
): boolean {
  return !isRemoteClient && current.warning !== null && !current.dismissed;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getRemoteWarningState(): RemoteWarningState {
  return state;
}

/**
 * Persistent until dismissed. Failures use the error tone; the firewall hint is
 * informational and never blocks the pairing controls underneath it.
 */
export function RemoteWarningBanner() {
  const current = useSyncExternalStore(subscribe, getRemoteWarningState);
  const isRemoteClient = useAppStore((state) => state.bootstrap?.remote === true);
  const warning = current.warning;
  if (!shouldShowRemoteWarning(isRemoteClient, current) || warning === null) return null;
  const hint = warning.code === 'remote-firewall-hint';
  return (
    <div
      role={hint ? 'status' : 'alert'}
      className={[
        // The banner is a fixed overlay above the shell, so it must not swallow clicks meant for
        // the window controls or the settings page underneath it. The wrapper passes pointer
        // events through and the Dismiss button takes them back.
        'pointer-events-none fixed inset-x-0 top-0 z-50 flex flex-wrap items-start gap-3 border-b px-4 py-2',
        hint
          ? 'border-warning/40 bg-warning-surface text-warning-foreground'
          : 'border-error/40 bg-error-surface text-error-foreground',
      ].join(' ')}
    >
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold">
          {hint ? 'Remote access may be unreachable' : 'Remote access failed'}
        </p>
        <p className="text-2xs leading-5 break-words">{warning.message}</p>
      </div>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="pointer-events-auto"
        onClick={dismissRemoteWarning}
      >
        Dismiss
      </Button>
    </div>
  );
}
