import type { ServerEvent } from '@tuffcode/contracts';
import { Button } from '@tuffcode/ui';
import { useSyncExternalStore } from 'react';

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
  | { readonly type: 'dismiss' };

/**
 * A later warning always replaces the current one and clears the dismissal, so
 * dismissing one failure never hides the next. Unrelated warning codes pass through.
 */
export function reduceRemoteWarning(
  state: RemoteWarningState,
  action: RemoteWarningAction,
): RemoteWarningState {
  if (action.type === 'dismiss') {
    return state.warning === null || state.dismissed ? state : { ...state, dismissed: true };
  }
  const { code, message } = action.payload;
  if (code === undefined || REMOTE_WARNING_CODES[code] !== true) return state;
  return {
    warning: { id: (state.warning?.id ?? 0) + 1, code, message },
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
  const warning = current.warning;
  if (warning === null || current.dismissed) return null;
  const hint = warning.code === 'remote-firewall-hint';
  return (
    <div
      role={hint ? 'status' : 'alert'}
      className={[
        'fixed inset-x-0 top-0 z-50 flex flex-wrap items-start gap-3 border-b px-4 py-2',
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
      <Button type="button" size="sm" variant="ghost" onClick={dismissRemoteWarning}>
        Dismiss
      </Button>
    </div>
  );
}
