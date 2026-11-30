import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, Thread } from '@tuffcode/contracts';
import type { RpcClient } from '../rpc/client';
import { useAppStore } from '../store/app-store';
import { selectProjects, selectThreads, type DeviceEntry } from '../store/device-registry';
import { reconnectFromShell } from './AppShell';

const PROJECT = {
  id: 'prj_1',
  name: 'alpha',
  path: '/work/alpha',
  defaultBranch: 'main',
  createdAt: '2026-01-01T00:00:00.000Z',
  lastOpenedAt: null,
} as unknown as Project;

const THREAD = {
  id: 'thr_1',
  projectId: 'prj_1',
  title: 'first',
} as unknown as Thread;

function fakeRpc() {
  const request = vi.fn(async (method: string) => {
    switch (method) {
      case 'projects.list':
        return [PROJECT];
      case 'threads.list':
        return [THREAD];
      case 'settings.get':
        return { theme: 'dark' };
      case 'providers.list':
        return [];
      default:
        throw new Error(`unexpected hydration call: ${method}`);
    }
  });
  return { reconnect: vi.fn(), request };
}

function localDevice(projects: Project[] = [], threads: Record<string, Thread> = {}): DeviceEntry {
  return {
    id: 'local',
    label: 'This device',
    platform: 'linux',
    connected: true,
    projects,
    threads,
  };
}

beforeEach(() => {
  useAppStore.setState({ bootstrap: null, devices: [], activeDeviceId: null });
});

describe('reconnectFromShell', () => {
  it('retries hydration when a failed boot left the store empty', async () => {
    const rpc = fakeRpc();

    await reconnectFromShell(rpc as unknown as Pick<RpcClient, 'reconnect' | 'request'>);

    expect(rpc.reconnect).toHaveBeenCalledTimes(1);
    expect(rpc.request).toHaveBeenCalledTimes(4);
    expect(selectProjects(useAppStore.getState())).toHaveLength(1);
    expect(selectThreads(useAppStore.getState())['thr_1']).toBeDefined();
  });

  it('does not re-fetch when the store already has projects', async () => {
    useAppStore.setState({ devices: [localDevice([PROJECT])], activeDeviceId: 'local' });
    const rpc = fakeRpc();

    await reconnectFromShell(rpc as unknown as Pick<RpcClient, 'reconnect' | 'request'>);

    expect(rpc.reconnect).toHaveBeenCalledTimes(1);
    expect(rpc.request).not.toHaveBeenCalled();
  });
});
