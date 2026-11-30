import type { Message, ThreadEventRow } from '@tuffcode/contracts';
import { describe, expect, it } from 'vitest';
import { useAppStore } from '../../store/app-store';
import { reloadThreadTranscript, type TranscriptReloadRpc } from './transcript-reload';

const messages: Message[] = [
  {
    id: 'msg_1',
    threadId: 'thr_1',
    turnId: null,
    role: 'system',
    content: 'Compacted 3 earlier messages.',
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

const events = [{ seq: 1, type: 'turn.finished' }] as unknown as ThreadEventRow[];

function recordingRpc(): {
  rpc: TranscriptReloadRpc;
  calls: { method: string; params: unknown }[];
} {
  const calls: { method: string; params: unknown }[] = [];
  const request = (async (method: string, params: unknown) => {
    calls.push({ method, params });
    return method === 'messages.list' ? messages : { events, hasMore: false };
  }) as TranscriptReloadRpc['request'];
  return { rpc: { request }, calls };
}

describe('reloadThreadTranscript', () => {
  it('replaces the persisted rows and the event replay together', async () => {
    const { rpc, calls } = recordingRpc();

    await reloadThreadTranscript(rpc, 'thr_1');

    expect(calls).toEqual([
      { method: 'messages.list', params: { threadId: 'thr_1' } },
      { method: 'threads.events', params: { id: 'thr_1', sinceSeq: 0, limit: 1000 } },
    ]);
    expect(useAppStore.getState().messages['thr_1']).toEqual(messages);
    expect(useAppStore.getState().events['thr_1']).toEqual(events);
  });
});
