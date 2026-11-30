import type { Project, Thread } from '@tuffcode/contracts';
import type { BootstrapInfo } from '../types';

/**
 * One machine whose chats the sidebar can show. The local device is the server this
 * window talks to over the socket; a peer is another machine whose chats arrive as a
 * snapshot. Everything the sidebar needs lives here, so adding a peer later is a new
 * entry, not a new field.
 */
export interface DeviceEntry {
  /** Stable id the device reports; a server generates one per database. */
  id: string;
  /** Human label, for example "This device" or the name a peer announced. */
  label: string;
  /** Node platform string, for example "win32" or "linux". */
  platform: string;
  /** True while the device's chats are live rather than a remembered snapshot. */
  connected: boolean;
  projects: Project[];
  threads: Record<string, Thread>;
}

/** Stand-in id when a preload predates the device id the server now reports. */
export const LOCAL_DEVICE_FALLBACK_ID = 'local';

const NO_PROJECTS: Project[] = [];
const NO_THREADS: Record<string, Thread> = {};

/** The slice of the store the registry helpers read, without importing the store. */
export interface DeviceState {
  bootstrap: BootstrapInfo | null;
  devices: readonly DeviceEntry[];
  activeDeviceId: string | null;
}

/** The local device is the server this window is connected to. */
export function localDeviceId(state: DeviceState): string {
  return state.bootstrap?.deviceId ?? state.devices[0]?.id ?? LOCAL_DEVICE_FALLBACK_ID;
}

/** A local entry with no chats yet, filled in from bootstrap. */
export function emptyLocalDevice(id: string, bootstrap: BootstrapInfo | null): DeviceEntry {
  return {
    id,
    label: 'This device',
    platform: bootstrap?.platform ?? 'unknown',
    connected: true,
    projects: [],
    threads: {},
  };
}

/** The local entry, seeded on demand so a mutation never needs a bootstrap first. */
export function localDevice(state: DeviceState): DeviceEntry {
  const id = localDeviceId(state);
  return state.devices.find((device) => device.id === id) ?? emptyLocalDevice(id, state.bootstrap);
}

/**
 * Applies a patch to the local device and keeps it first in the registry. A store
 * that has not seen bootstrap yet gains the entry here instead of dropping the write.
 */
export function withLocalDevice(
  state: DeviceState,
  patch: (device: DeviceEntry) => DeviceEntry,
): { devices: DeviceEntry[]; activeDeviceId: string | null } {
  const id = localDeviceId(state);
  const index = state.devices.findIndex((device) => device.id === id);
  const activeDeviceId = state.activeDeviceId ?? id;
  if (index === -1) {
    return { devices: [patch(emptyLocalDevice(id, state.bootstrap)), ...state.devices], activeDeviceId };
  }
  const devices = state.devices.slice();
  devices[index] = patch(devices[index]!);
  return { devices, activeDeviceId };
}

/** The selected device, or the first one when nothing is selected or the id is stale. */
export function resolveActiveDevice(
  devices: readonly DeviceEntry[],
  activeDeviceId: string | null,
): DeviceEntry | undefined {
  if (activeDeviceId !== null) {
    const selected = devices.find((device) => device.id === activeDeviceId);
    if (selected !== undefined) return selected;
  }
  return devices[0];
}

/** The device that owns a thread, so a route can qualify its thread id. */
export function deviceForThread(
  devices: readonly DeviceEntry[],
  threadId: string,
): DeviceEntry | undefined {
  return devices.find((device) => device.threads[threadId] !== undefined);
}

/** The newest thread in a device, matching the root view's ordering. */
export function mostRecentlyUpdatedThread(
  threads: Record<string, Thread>,
): Thread | undefined {
  return Object.values(threads).toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

/** The active device's projects; a stable empty list before bootstrap lands. */
export function selectProjects(state: DeviceState): Project[] {
  return resolveActiveDevice(state.devices, state.activeDeviceId)?.projects ?? NO_PROJECTS;
}

/** The active device's threads; a stable empty map before bootstrap lands. */
export function selectThreads(state: DeviceState): Record<string, Thread> {
  return resolveActiveDevice(state.devices, state.activeDeviceId)?.threads ?? NO_THREADS;
}

/**
 * One thread by id. The active device wins, and a thread that belongs to another
 * device is still found so a route can switch to its owner.
 */
export function selectThread(state: DeviceState, threadId: string): Thread | undefined {
  const active = resolveActiveDevice(state.devices, state.activeDeviceId)?.threads[threadId];
  if (active !== undefined) return active;
  return deviceForThread(state.devices, threadId)?.threads[threadId];
}

/** The thread `activeThreadId` names, resolved inside the active device. */
export function selectActiveThread(
  state: DeviceState & { activeThreadId: string | null },
): Thread | undefined {
  if (state.activeThreadId === null) return undefined;
  return resolveActiveDevice(state.devices, state.activeDeviceId)?.threads[state.activeThreadId];
}
