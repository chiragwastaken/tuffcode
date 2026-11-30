import type { Settings, Thread, ThreadStatus } from '@tuffcode/contracts';
import { useEffect, useRef } from 'react';
import { useRpc } from '../../rpc/rpc-context';
import { useAppStore } from '../../store/app-store';
import type { TrayReport } from '../../types';
import { selectThreads } from '../../store/device-registry';
import {
  hasRunningThread,
  keepAwakeFor,
  notificationFor,
  shouldNotify,
  trackThreadStatus,
} from './notification-model';

/**
 * The tray payload: the ids of running threads and the three booleans main needs.
 * Returns null until settings have loaded, so the tray keeps its neutral default.
 */
export function trayReport(
  threads: Readonly<Record<string, Thread>>,
  settings: Settings | null | undefined,
): TrayReport | null {
  if (settings === null || settings === undefined) return null;
  const values = Object.values(threads);
  return {
    runningThreadIds: values
      .filter((thread) => thread.status === 'running')
      .map((thread) => thread.id)
      .toSorted(),
    keepInTray: settings.keepInTray,
    remoteEnabled: settings.remote.enabled,
    awaitingApproval: values.some((thread) => thread.status === 'needs-approval'),
  };
}

/**
 * Desktop notifications and keep-awake. Notifications follow the Notifications
 * settings and, by default, only fire while the window is not focused. Keep-awake
 * holds one power blocker while any thread runs and the setting is on.
 */
export function useNotifications(): void {
  const rpc = useRpc();
  const previous = useRef(new Map<string, ThreadStatus>());

  useEffect(() => {
    const seed = selectThreads(useAppStore.getState());
    for (const thread of Object.values(seed)) previous.current.set(thread.id, thread.status);
    return rpc.onEvent((event) => {
      const state = useAppStore.getState();
      const settings = state.settings?.notifications;
      if (settings !== undefined && window.tuffcode?.notify !== undefined) {
        const focused = typeof document !== 'undefined' && document.hasFocus();
        if (shouldNotify(settings, focused)) {
          const request = notificationFor(event, {
            settings,
            threads: selectThreads(state),
            previousStatus: previous.current,
          });
          if (request !== null) window.tuffcode.notify(request);
        }
      }
      // Track after judging, so this frame is compared with the status it replaced.
      trackThreadStatus(previous.current, event);
    });
  }, [rpc]);

  const keepAwake = useAppStore((state) => state.settings?.keepAwake ?? false);
  const anyRunning = useAppStore((state) => hasRunningThread(selectThreads(state)));
  useEffect(() => {
    window.tuffcode?.setKeepAwake?.(keepAwakeFor(keepAwake, anyRunning));
  }, [anyRunning, keepAwake]);

  const settings = useAppStore((state) => state.settings);
  const threads = useAppStore((state) => selectThreads(state));
  const lastTrayReport = useRef<string | null>(null);

  // The store updates on every streamed frame, so compare the payload and report only
  // when it changes. The tray menu must not be rebuilt on every token.
  useEffect(() => {
    const report = trayReport(threads, settings);
    if (report === null) return;
    const serialized = JSON.stringify(report);
    if (serialized === lastTrayReport.current) return;
    lastTrayReport.current = serialized;
    window.tuffcode?.reportTrayState?.(report);
  }, [settings, threads]);

  // The tray's Stop all runs interrupts through the renderer's live RPC socket.
  useEffect(() => {
    const unsubscribe = window.tuffcode?.onTrayStopAll?.((threadIds) => {
      for (const id of threadIds) {
        void rpc.request('threads.interrupt', { id }).catch(() => undefined);
      }
    });
    return () => unsubscribe?.();
  }, [rpc]);
}
