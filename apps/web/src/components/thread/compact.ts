import type { CommandRunResult, Message, ThreadEventRow } from '@tuffcode/contracts';
import { dispatchCommandResult, type CommandPorts } from './command-run';
import { reloadThreadTranscript } from './transcript-reload';

/** The RPCs a compact button issues; a test records them instead of a toast. */
export interface CompactRpc {
  request(
    method: 'commands.run',
    params: { threadId: string; input: string },
  ): Promise<CommandRunResult>;
  request(method: 'messages.list', params: { threadId: string }): Promise<Message[]>;
  request(
    method: 'threads.events',
    params: { id: string; sinceSeq: number; limit: number },
  ): Promise<{ events: ThreadEventRow[] }>;
}

/** What the button tells the user once the server has decided. */
export interface CompactOutcome {
  /** The command's own line, for example "Compacted 12 messages; 6 kept." */
  notify(text: string): void;
  fail(message: string): void;
}

/**
 * Runs `/compact` through `commands.run`, the same path the composer uses for slash
 * input, and carries out what the server decided. `threads.send` is deliberately not
 * in this path: a plain send would hand `/compact` to the model as a user prompt, and
 * compaction is the effect, so a summary or a refusal never becomes a turn.
 */
export async function compactThread(
  rpc: CompactRpc,
  threadId: string,
  outcome: CompactOutcome,
): Promise<CommandRunResult> {
  const result = await rpc.request('commands.run', { threadId, input: '/compact' });
  const ports: CommandPorts = {
    // `/compact` is a built-in, so these actions cannot occur. Refusing them keeps a
    // compact button from opening a picker or a settings route on a surprise result.
    openModelPicker: () => undefined,
    switchMode: () => undefined,
    openSettings: () => undefined,
    showContext: () => undefined,
    reloadTranscript: async (text) => {
      await reloadThreadTranscript(rpc, threadId);
      outcome.notify(text);
    },
    showText: (text) => outcome.notify(text),
    sendTurn: (text) => outcome.notify(text),
    showError: (message) => outcome.fail(message),
  };
  await dispatchCommandResult(result, ports);
  return result;
}
