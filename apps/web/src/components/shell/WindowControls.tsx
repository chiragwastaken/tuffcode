import { Minus, Square, X, type LucideIcon } from 'lucide-react';
import { useState } from 'react';
import { buttonVariants, cn } from '@tuffcode/ui';
import type { TuffcodeBridge } from '../../types';

export type WindowAction = 'minimize' | 'toggleMaximize' | 'close';

export type WindowControlsBridge = Required<
  Pick<TuffcodeBridge, 'minimizeWindow' | 'toggleMaximizeWindow' | 'closeWindow'>
>;

export interface WindowControlsProps {
  /** Native overlay visibility; omit to read `navigator.windowControlsOverlay`. */
  overlayVisible?: boolean;
  /** Desktop bridge; omit to read `window.tuffcode`, pass null to force hidden. */
  bridge?: WindowControlsBridge | null;
}

/**
 * The caption buttons exist only for windows without a native overlay. A visible
 * overlay means the platform draws its own buttons: on the `:1` session Linux reports
 * visible true and Electron reserves 113 px for live native controls. A browser tab
 * has no bridge, so it stays hidden there too.
 */
export function canShowWindowControls(
  overlayVisible: boolean | undefined,
  bridge: WindowControlsBridge | null,
): bridge is WindowControlsBridge {
  return overlayVisible !== true && bridge !== null;
}

/** Routes one caption button to its bridge method. */
export function runWindowAction(bridge: WindowControlsBridge, action: WindowAction): Promise<void> {
  switch (action) {
    case 'minimize':
      return bridge.minimizeWindow();
    case 'toggleMaximize':
      return bridge.toggleMaximizeWindow();
    case 'close':
      return bridge.closeWindow();
  }
}

/** Reads the Window Controls Overlay visibility without assuming the API exists. */
function nativeOverlayVisible(): boolean | undefined {
  if (typeof navigator === 'undefined') return undefined;
  const overlay: unknown = Reflect.get(navigator, 'windowControlsOverlay');
  if (typeof overlay !== 'object' || overlay === null) return undefined;
  const visible: unknown = Reflect.get(overlay, 'visible');
  return typeof visible === 'boolean' ? visible : undefined;
}

function controlsBridge(bridge: TuffcodeBridge | undefined): WindowControlsBridge | null {
  if (
    bridge?.minimizeWindow === undefined ||
    bridge.toggleMaximizeWindow === undefined ||
    bridge.closeWindow === undefined
  ) {
    return null;
  }
  return {
    minimizeWindow: bridge.minimizeWindow,
    toggleMaximizeWindow: bridge.toggleMaximizeWindow,
    closeWindow: bridge.closeWindow,
  };
}

interface CaptionAction {
  action: WindowAction;
  label: string;
  icon: LucideIcon;
  danger?: boolean;
}

const CAPTION_ACTIONS: readonly CaptionAction[] = [
  { action: 'minimize', label: 'Minimize', icon: Minus },
  { action: 'toggleMaximize', label: 'Maximize or restore', icon: Square },
  { action: 'close', label: 'Close', icon: X, danger: true },
];

function WindowControlButtons({ bridge }: { bridge: WindowControlsBridge }) {
  const [pending, setPending] = useState<WindowAction | null>(null);
  return (
    <div data-testid="window-controls" className="no-drag flex items-center">
      {CAPTION_ACTIONS.map(({ action, label, icon: Icon, danger }) => (
        <button
          key={action}
          type="button"
          aria-label={label}
          title={label}
          data-testid={`window-${action}`}
          disabled={pending !== null}
          onClick={() => {
            if (pending !== null) return;
            setPending(action);
            void runWindowAction(bridge, action)
              .catch(() => undefined)
              .finally(() => setPending(null));
          }}
          className={cn(
            buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
            'no-drag size-11 rounded-none md:size-8',
            danger === true && 'hover:bg-error hover:text-primary-foreground',
          )}
        >
          <Icon strokeWidth={1.75} />
        </button>
      ))}
    </div>
  );
}

export function WindowControls({ overlayVisible, bridge }: WindowControlsProps) {
  const resolvedBridge =
    bridge === undefined
      ? controlsBridge(typeof window === 'undefined' ? undefined : window.tuffcode)
      : bridge;
  const resolvedOverlay =
    overlayVisible === undefined ? nativeOverlayVisible() : overlayVisible;
  if (!canShowWindowControls(resolvedOverlay, resolvedBridge)) return null;
  return <WindowControlButtons bridge={resolvedBridge} />;
}
