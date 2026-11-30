import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { discoverInterfaces } from '../packages/server/src/interfaces.js';
import { discoverLanAddress } from '../packages/server/src/remote-policy.js';

/**
 * The pairing flow the way a phone on the same network uses it. The unit tests fake
 * `networkInterfaces`, so this spec is the only place the Host header, the Origin
 * header, the cookie transport gate and the real listener meet a real browser.
 *
 * The address is the product's own pick: `discoverLanAddress` and `discoverInterfaces`
 * are imported here, so the spec cannot disagree with the resolver about interface
 * classes, RFC1918 or tie-breaks. When the product finds no RFC1918 address the spec
 * sets `remote.publicUrl` to a `lan` IPv4 explicitly and records the difference as an
 * annotation, because publishing a public address by discovery is deliberately out of
 * scope.
 */
const repoRoot = process.cwd();
const serverScript = join(repoRoot, 'scripts', 'mobile-test-server.mjs');

interface PairingServer {
  /** Loopback desktop listener, the only place a pairing code may be created. */
  port: number;
  remotePort: number;
  token: string;
  stop(): Promise<void>;
}

interface PairingState {
  token: string;
  port: number;
  remotePort: number;
}

interface WsClient {
  on(event: 'message', listener: (data: unknown) => void): void;
  once(event: 'open', listener: () => void): void;
  once(event: 'error', listener: (error: unknown) => void): void;
  once(event: 'close', listener: (code: number) => void): void;
  off(event: 'message', listener: (data: unknown) => void): void;
  send(data: string): void;
  close(): void;
}

/**
 * The address the phone dials, and whether the resolver has to discover it. Both come
 * from the product: `discoverLanAddress` is exactly what `resolvePairingBase` publishes
 * for a wildcard bind, and the fallback is the first `lan` IPv4 the shared classifier
 * lists. A host with neither cannot exercise the pairing link and the test skips.
 */
function pairingHost(): { address: string; discovered: boolean } | undefined {
  const discovered = discoverLanAddress(networkInterfaces());
  if (discovered !== undefined) return { address: discovered, discovered: true };
  const fallback = discoverInterfaces(networkInterfaces()).find(
    (candidate) => candidate.family === 'IPv4' && candidate.class === 'lan',
  );
  return fallback === undefined
    ? undefined
    : { address: fallback.address, discovered: false };
}

function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (address === null || typeof address === 'string') {
      server.close();
      reject(new Error('no port'));
      return;
    }
    server.close(() => resolve(address.port));
  });
  return promise;
}

async function startPairingServer(options: {
  port: number;
  publicUrl: string;
  allowInsecureLan: boolean;
}): Promise<PairingServer> {
  const statePath = join(tmpdir(), `tuffcode-pairing-e2e-${options.port}.json`);
  rmSync(statePath, { force: true });
  const child = spawn(process.execPath, [serverScript], {
    cwd: repoRoot,
    env: {
      ...process.env,
      TUFFCODE_MOBILE_PORT: String(options.port),
      TUFFCODE_MOBILE_BIND: '0.0.0.0',
      TUFFCODE_MOBILE_PUBLIC_URL: options.publicUrl,
      TUFFCODE_MOBILE_INSECURE: options.allowInsecureLan ? '1' : '0',
      TUFFCODE_MOBILE_STATE: statePath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs: string[] = [];
  child.stdout?.on('data', (chunk: Buffer) => logs.push(String(chunk)));
  child.stderr?.on('data', (chunk: Buffer) => logs.push(String(chunk)));
  const deadline = Date.now() + 90_000;
  while (!existsSync(statePath)) {
    if (child.exitCode !== null) {
      throw new Error(`the pairing server exited with ${child.exitCode}: ${logs.join('')}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`the pairing server never became ready: ${logs.join('')}`);
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 100);
    await promise;
  }
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as PairingState;
  return {
    port: state.port,
    remotePort: state.remotePort,
    token: state.token,
    stop: async () => {
      if (child.exitCode !== null) return;
      const exited = Promise.withResolvers<void>();
      child.once('exit', () => exited.resolve());
      child.kill('SIGTERM');
      await exited.promise;
      rmSync(statePath, { force: true });
    },
  };
}

function desktopSocket(server: PairingServer): WsClient {
  const load = createRequire(join(repoRoot, 'packages', 'server', 'package.json'));
  const ws = load('ws') as { WebSocket: new (url: string, protocols: string[]) => WsClient };
  return new ws.WebSocket(`ws://127.0.0.1:${server.port}/ws`, [
    `tuffcode.bearer.${server.token}`,
  ]);
}

/** Saves the remote block through the same RPC the desktop settings page uses. */
async function saveRemote(
  server: PairingServer,
  remote: Record<string, unknown>,
): Promise<void> {
  const socket = desktopSocket(server);
  const opened = Promise.withResolvers<void>();
  const timer = setTimeout(() => opened.reject(new Error('the desktop socket did not open')), 10_000);
  socket.once('open', () => {
    clearTimeout(timer);
    opened.resolve();
  });
  socket.once('error', (error) => {
    clearTimeout(timer);
    opened.reject(error);
  });
  socket.once('close', (code) => {
    clearTimeout(timer);
    opened.reject(new Error(`the desktop socket closed before open with code ${code}`));
  });
  await opened.promise;
  const request = (id: string, method: string, params: unknown): Promise<Record<string, unknown>> => {
    const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
    const replyTimer = setTimeout(() => {
      socket.off('message', onMessage);
      reject(new Error(`no reply to ${method}`));
    }, 10_000);
    const onMessage = (data: unknown): void => {
      const frame = JSON.parse(String(data)) as { id?: string };
      if (frame.id !== id) return;
      clearTimeout(replyTimer);
      socket.off('message', onMessage);
      resolve(frame);
    };
    socket.on('message', onMessage);
    socket.send(JSON.stringify({ id, method, params }));
    return promise;
  };
  try {
    const saved = await request('save', 'settings.set', { patch: { remote } });
    expect(saved['ok']).toBe(true);
  } finally {
    socket.close();
  }
}

async function createPairingLink(server: PairingServer): Promise<{ code: string; url: string }> {
  const response = await fetch(`http://127.0.0.1:${server.port}/pair/create`, {
    method: 'POST',
    headers: { authorization: `Bearer ${server.token}` },
  });
  expect(response.status, 'the desktop loopback listener must create a code').toBe(201);
  return (await response.json()) as { code: string; url: string };
}

async function openPhone(context: BrowserContext, url: string): Promise<{ status: number; page: Page }> {
  const page = await context.newPage();
  const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
  if (response === null) throw new Error(`no response for ${url}`);
  return { status: response.status(), page };
}

test('pairs a phone over the LAN and proves the host, cookie and allowlist on the wire', async ({
  browser,
}) => {
  const host = pairingHost();
  test.skip(host === undefined, 'this host has no non-loopback IPv4 address');
  if (host === undefined) return;
  const { address: lan, discovered } = host;
  test.info().annotations.push({
    type: 'lan-address',
    description: discovered
      ? `${lan} was discovered by discoverLanAddress from this host's interfaces`
      : `${lan} was set as remote.publicUrl because discoverLanAddress found no RFC1918 address`,
  });

  const port = await freePort();
  const server = await startPairingServer({
    port,
    // Empty means the resolver has to discover an address. A host with no RFC1918
    // interface cannot exercise that path, so the public address is configured instead.
    publicUrl: discovered ? '' : `http://${lan}:${port}`,
    allowInsecureLan: true,
  });
  const context = await browser.newContext({
    viewport: { width: 360, height: 740 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const link = await createPairingLink(server);
    const url = new URL(link.url);
    expect(url.hostname).toBe(lan);
    expect(url.hostname).not.toBe('127.0.0.1');
    expect(url.port).toBe(String(port));
    if (discovered) expect(server.remotePort).toBe(port);

    const opened = await openPhone(context, link.url);
    expect(opened.status, 'the host check must accept the published origin').toBe(200);
    await expect(opened.page.getByTestId('connection-status')).toHaveAttribute(
      'data-status',
      'open',
      { timeout: 20_000 },
    );

    const cookies = await context.cookies(link.url);
    const session = cookies.find((cookie) => cookie.name === 'tuffcode_session');
    expect(session?.value).toMatch(/^[0-9a-f]{64}$/);
    expect(session?.httpOnly).toBe(true);
    expect(session?.secure).toBe(false);

    const bootstrap = await context.request.get(new URL('/bootstrap', link.url).toString());
    expect(bootstrap.status()).toBe(200);
    const body = (await bootstrap.json()) as Record<string, unknown>;
    expect(body['remote']).toBe(true);
    expect(body).not.toHaveProperty('token');
    expect(body).not.toHaveProperty('home');

    // The page's own Origin is what the upgrade check sees. A raw socket from the page
    // proves the browser sent it and that the allowlist runs on the wire.
    const frames = await opened.page.evaluate(async () => {
      const socket = new WebSocket(`ws://${location.host}/ws`);
      const upgrade = Promise.withResolvers<void>();
      socket.addEventListener('open', () => upgrade.resolve(), { once: true });
      socket.addEventListener('error', () => upgrade.reject(new Error('the upgrade was refused')), {
        once: true,
      });
      await upgrade.promise;
      const call = (
        id: string,
        method: string,
        params: unknown,
      ): Promise<{ ok?: boolean; result?: unknown; error?: { code?: string } }> => {
        const reply = Promise.withResolvers<{
          ok?: boolean;
          result?: unknown;
          error?: { code?: string };
        }>();
        const timer = setTimeout(() => reply.reject(new Error(`no reply to ${method}`)), 10_000);
        const onMessage = (event: MessageEvent): void => {
          const frame = JSON.parse(String(event.data)) as {
            id?: string;
            ok?: boolean;
            result?: unknown;
            error?: { code?: string };
          };
          if (frame.id !== id) return;
          clearTimeout(timer);
          socket.removeEventListener('message', onMessage);
          reply.resolve(frame);
        };
        socket.addEventListener('message', onMessage);
        socket.send(JSON.stringify({ id, method, params }));
        return reply.promise;
      };
      const allowed = await call('req-allowed', 'app.health', {});
      const denied = await call('req-denied', 'settings.set', { patch: { theme: 'light' } });
      socket.close();
      return { allowed, denied };
    });
    expect(frames.allowed.ok).toBe(true);
    expect(frames.allowed.result).toBeTruthy();
    expect(frames.denied.ok).toBe(false);
    expect(frames.denied.error?.code).toBe('permission-denied');

    // The claim gate a unit test cannot honestly cover: a code issued while the opt-in
    // was on, then the opt-in turned off, then the claim arrives from the LAN address.
    const second = await createPairingLink(server);
    // The live listener config has to be repeated: settings.set replaces the whole
    // remote block, and the stored row still holds the defaults the harness overrode.
    await saveRemote(server, {
      enabled: true,
      bindHost: '0.0.0.0',
      port,
      publicUrl: discovered ? '' : `http://${lan}:${port}`,
      allowedOrigins: [],
      allowInsecureLan: false,
    });
    const refused = await fetch(new URL('/pair/claim', link.url).toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: second.code, deviceName: 'Refused phone' }),
    });
    expect(refused.status).toBe(400);
    const error = (await refused.json()) as { error?: string; message?: string };
    expect(error.error).toBe('insecure-transport');
    expect(error.message).toContain('Allow plain HTTP on a network address');
  } finally {
    await context.close();
    await server.stop();
  }
});
