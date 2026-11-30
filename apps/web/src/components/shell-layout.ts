import { resolveActiveDevice, type DeviceEntry } from '../store/device-registry';

/** The part of the titlebar the window controls overlay leaves to the page. */
export interface TitlebarArea {
  x: number;
  width: number;
  height: number;
}

/** A caption strip wider than this is bad geometry, not a real overlay. */
const MAX_INSET_PX = 480;
const MAX_INSET_VIEWPORT_FRACTION = 0.5;

/**
 * Right inset the header must keep free for the native caption buttons. A zero-sized
 * titlebar area is the pre-layout answer Chromium gives before the overlay geometry is
 * applied, so it reserves nothing rather than the whole window. The result is clamped to
 * a fraction of the viewport so bad geometry can never push the topbar off screen.
 */
export function windowControlsInset(
  area: TitlebarArea | null | undefined,
  viewportWidth: number,
): number {
  if (area === null || area === undefined) return 0;
  if (area.width <= 0 || area.height <= 0) return 0;
  const gap = viewportWidth - (area.x + area.width);
  if (!Number.isFinite(gap) || gap <= 0) return 0;
  const limit = Math.min(MAX_INSET_PX, viewportWidth * MAX_INSET_VIEWPORT_FRACTION);
  return Math.min(Math.round(gap), Math.floor(limit));
}

/** The CSS value for the inset, or null when the property should be cleared. */
export function windowControlsInsetStyle(
  area: TitlebarArea | null | undefined,
  viewportWidth: number,
): string | null {
  const inset = windowControlsInset(area, viewportWidth);
  return inset === 0 ? null : `${inset}px`;
}

export type RootView =
  | { kind: 'empty-workspace' }
  | { kind: 'redirect'; projectId: string; threadId: string }
  | { kind: 'no-threads' };

export interface RootViewInput {
  devices: readonly DeviceEntry[];
  activeDeviceId: string | null;
  activeThreadId: string | null;
}

/**
 * Decides what `/` shows: the workspace empty state when there is no project, the
 * last opened (or most recently updated) thread when one exists, and a no-threads
 * hint in between. Threads whose project was removed are ignored.
 */
export function resolveRootView({
  devices,
  activeDeviceId,
  activeThreadId,
}: RootViewInput): RootView {
  // The thread id is qualified by the selected device, so a bare id from another
  // device never wins here.
  const device = resolveActiveDevice(devices, activeDeviceId);
  const projects = device?.projects ?? [];
  const threads = device?.threads ?? {};
  if (projects.length === 0) return { kind: 'empty-workspace' };

  const projectIds = new Set(projects.map((project) => project.id));
  const active = activeThreadId === null ? undefined : threads[activeThreadId];
  const candidate =
    active !== undefined && projectIds.has(active.projectId)
      ? active
      : Object.values(threads)
          .filter((thread) => projectIds.has(thread.projectId))
          .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];

  if (candidate === undefined) return { kind: 'no-threads' };

  return { kind: 'redirect', projectId: candidate.projectId, threadId: candidate.id };
}

export function isSettingsPath(pathname: string): boolean {
  return pathname === '/settings' || pathname.startsWith('/settings/');
}

export interface ShellVisibility {
  /** Thread sidebar column. */
  sidebar: boolean;
  /** Inspector column or sheet. */
  inspector: boolean;
  /** Slim back-to-workspace control in place of the sidebar toggle. */
  backToWorkspace: boolean;
}

/**
 * Settings owns the whole window: the thread sidebar and the inspector would both
 * compete with the 240px section nav, so they are hidden and the header keeps a
 * single back-to-workspace control.
 */
export function shellVisibility(pathname: string): ShellVisibility {
  const settings = isSettingsPath(pathname);
  return { sidebar: !settings, inspector: !settings, backToWorkspace: settings };
}
