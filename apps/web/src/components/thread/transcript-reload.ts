import type { Message, ThreadEventRow } from '@tuffcode/contracts';
import { useAppStore } from '../../store/app-store';
import { clearLocalUserMessages } from './local-messages';

/** The two reads a rewritten transcript needs; a test can record them. */
export interface TranscriptReloadRpc {
  request(method: 'messages.list', params: { threadId: string }): Promise<Message[]>;
  request(
    method: 'threads.events',
    params: { id: string; sinceSeq: number; limit: number },
  ): Promise<{ events: ThreadEventRow[] }>;
}

/**
 * Re-reads a transcript after the server rewrote it (clear or compact). The event
 * replay and the persisted rows are replaced together, and any local echo the user
 * had is dropped because the server's rewrite already accounts for it.
 */
export async function reloadThreadTranscript(
  rpc: TranscriptReloadRpc,
  threadId: string,
): Promise<void> {
  const [messages, page] = await Promise.all([
    rpc.request('messages.list', { threadId }),
    rpc.request('threads.events', { id: threadId, sinceSeq: 0, limit: 1000 }),
  ]);
  const store = useAppStore.getState();
  store.setMessages(threadId, messages);
  store.setEvents(threadId, page.events);
  clearLocalUserMessages(threadId);
}
