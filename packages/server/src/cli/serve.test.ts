import { readFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { serverJsonPath } from '@tuffcode/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createTempEnv, type TempEnv } from '../test-support.js';
import { serveCommand, type ServeAnnouncement } from './serve.js';

let env: TempEnv | undefined;

afterEach(() => {
  env?.dispose();
  env = undefined;
});

function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const server = createNetServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    server.close(() => resolve(port));
  });
  return promise;
}

describe('tuffcode serve', () => {
  it('writes server.json with the remote port and prints a pairing URL', async () => {
    env = createTempEnv();
    const port = await freePort();
    const controller = new AbortController();
    const announced = Promise.withResolvers<ServeAnnouncement>();
    let out = '';
    let err = '';
    const running = serveCommand(
      {
        port,
        bind: '127.0.0.1',
        publicUrl: `http://127.0.0.1:${port}`,
        allowInsecureLan: true,
        json: true,
      },
      {
        io: {
          stdout: (text) => {
            out += text;
            if (!out.endsWith('\n')) return;
            try {
              announced.resolve(JSON.parse(out) as ServeAnnouncement);
            } catch {
              // Still streaming the document.
            }
          },
          stderr: (text) => {
            err += text;
          },
        },
        signal: controller.signal,
      },
    );

    const payload = await Promise.race([
      announced.promise,
      running.then((code) => {
        throw new Error(`serve exited ${code}: ${err}`);
      }),
    ]);

    expect(payload.remotePort).toBe(port);
    expect(payload.code).toMatch(/^[A-Z2-9]{8}$/);
    expect(payload.pairingUrl).toBe(`http://127.0.0.1:${port}/pair?code=${payload.code}`);
    expect(err).toBe('');

    const info = JSON.parse(readFileSync(serverJsonPath(), 'utf8')) as Record<string, unknown>;
    expect(info['port']).toBe(payload.loopbackPort);
    expect(info['remotePort']).toBe(port);
    expect(typeof info['token']).toBe('string');

    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(200);

    controller.abort();
    await expect(running).resolves.toBe(0);
    await expect(
      fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) }),
    ).rejects.toThrow();
  });

  it('serves without a pairing URL and names the reason when no public address exists', async () => {
    env = createTempEnv();
    const port = await freePort();
    const controller = new AbortController();
    const announced = Promise.withResolvers<ServeAnnouncement>();
    let out = '';
    let err = '';
    const running = serveCommand(
      { port, bind: '127.0.0.1', publicUrl: undefined, allowInsecureLan: false, json: true },
      {
        io: {
          stdout: (text) => {
            out += text;
            if (!out.endsWith('\n')) return;
            try {
              announced.resolve(JSON.parse(out) as ServeAnnouncement);
            } catch {
              // Still streaming the document.
            }
          },
          stderr: (text) => {
            err += text;
          },
        },
        signal: controller.signal,
      },
    );

    const payload = await Promise.race([
      announced.promise,
      running.then((code) => {
        throw new Error(`serve exited ${code}: ${err}`);
      }),
    ]);

    expect(payload.remotePort).toBe(port);
    expect(payload.pairingUrl).toBeNull();
    expect(payload.code).toBeNull();
    // A loopback bind is the reason no phone can reach the link, and the refusal names
    // that setting instead of the generic "no public address" text.
    expect(payload.pairingError).toContain('loopback-bind');
    expect(err).toContain('no pairing URL was minted');

    controller.abort();
    await expect(running).resolves.toBe(0);
  });
});
