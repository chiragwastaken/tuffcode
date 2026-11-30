import type { Command, Skill } from '@tuffcode/contracts';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { RpcRequestError, type RpcClient } from '../../rpc/client';
import { useRpc } from '../../rpc/rpc-context';
import { loadMentionFiles, type MentionFiles } from './mentions';

export interface PaletteData {
  commands: Command[];
  skills: Skill[];
}

const EMPTY: PaletteData = { commands: [], skills: [] };
const cache = new Map<string, Promise<PaletteData>>();
/** Mounted palettes re-read after an invalidation; the cache itself is shared. */
const refreshListeners = new Set<() => void>();
let bound: Pick<RpcClient, 'onEvent'> | null = null;
let unbind: (() => void) | null = null;

/** Drops every project's cached palette so the next open refetches. */
export function invalidatePaletteCache(): void {
  cache.clear();
  for (const listener of refreshListeners) listener();
}

/**
 * One subscription per client for the life of the app, so a discovery event clears the
 * cache even while no palette is open and a stale list cannot survive `/reload`.
 */
export function bindPaletteInvalidation(client: Pick<RpcClient, 'onEvent'>): void {
  if (bound === client) return;
  unbind?.();
  bound = client;
  unbind = client.onEvent((event) => {
    if (
      event.type === 'commands.updated' ||
      event.type === 'skills.updated' ||
      event.type === 'plugins.updated'
    ) {
      invalidatePaletteCache();
    }
  });
}

/** Reads the palette once per project; the promise is shared until invalidated. */
export function loadPalette(rpc: RpcClient, projectId: string): Promise<PaletteData> {
  const cached = cache.get(projectId);
  if (cached !== undefined) return cached;
  const pending = Promise.all([
    rpc.request('commands.list', { projectId }),
    rpc.request('skills.list', { projectId }),
  ]).then(([commands, skills]) => ({ commands, skills }));
  cache.set(projectId, pending);
  void pending.catch(() => cache.delete(projectId));
  return pending;
}

/**
 * Commands and skills load the first time a palette trigger appears, not on every
 * thread mount, so a provider without those RPCs stays quiet until asked. A
 * `commands.updated`, `skills.updated` or `plugins.updated` frame drops the cache and
 * an open palette refetches.
 */
export function useProjectPalette(projectId: string | undefined, enabled: boolean): PaletteData {
  const rpc = useRpc();
  const [data, setData] = useState<PaletteData>(EMPTY);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    bindPaletteInvalidation(rpc);
  }, [rpc]);

  useEffect(() => {
    const listener = () => setVersion((previous) => previous + 1);
    refreshListeners.add(listener);
    return () => {
      refreshListeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (!projectId || !enabled) return;
    let cancelled = false;
    loadPalette(rpc, projectId).then(
      (loaded) => {
        if (!cancelled) setData(loaded);
      },
      (error: unknown) => {
        if (cancelled) return;
        toast.error(error instanceof Error ? error.message : 'Could not load commands and skills.');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [enabled, projectId, rpc, version]);

  return data;
}

const EMPTY_FILES: MentionFiles = { paths: [], truncated: false };

/**
 * The thread's file list for the `@` palette. It loads the first time a mention
 * trigger appears, shares the promise per thread, and empties while another thread's
 * list is on its way.
 */
export function useMentionFiles(threadId: string | undefined, enabled: boolean): MentionFiles {
  const rpc = useRpc();
  const [files, setFiles] = useState<MentionFiles>(EMPTY_FILES);

  useEffect(() => {
    setFiles(EMPTY_FILES);
  }, [threadId]);

  useEffect(() => {
    if (!threadId || !enabled) return;
    let cancelled = false;
    loadMentionFiles(rpc, threadId).then(
      (loaded) => {
        if (!cancelled) setFiles(loaded);
      },
      (error: unknown) => {
        if (cancelled) return;
        // A paired phone is not allowed to list files, so the palette simply stays
        // closed there instead of reporting a method the surface cannot use.
        if (error instanceof RpcRequestError && error.code === 'permission-denied') return;
        toast.error(error instanceof Error ? error.message : 'Could not list files for mentions.');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [enabled, threadId, rpc]);

  return files;
}
