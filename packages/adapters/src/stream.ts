/** A provider stream ended without the event that marks it finished. */
export class StreamInterrupted extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamInterrupted';
  }
}

/**
 * How long a read may stay pending before the socket is presumed dead. A dropped
 * connection does not always reject the read, so the idle timer is what turns a
 * silent stall into an error the turn can retry.
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;

/** The shape `ReadableStreamDefaultReader.read` resolves with. */
export interface StreamReadResult {
  done: boolean;
  value?: Uint8Array;
}

/** Reads one chunk, failing when the socket stalls past the idle timeout. */
export async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  onTimeout: () => Error,
): Promise<StreamReadResult> {
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return reader.read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), idleTimeoutMs);
  });
  try {
    return await Promise.race([reader.read(), stalled]);
  } finally {
    clearTimeout(timer);
  }
}
