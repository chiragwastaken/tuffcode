import { createServer } from 'node:net';
import { expect, test } from './fixtures';
import { openSettingsSection } from './helpers';

/** A loopback port the app can bind its remote listener on without racing 4310. */
async function freePort(): Promise<number> {
  const server = createServer();
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  if (port === 0) throw new Error('the probe listener reported no port');
  return port;
}

/** "Expires in 4:59. The code works once." to seconds, so two samples compare as numbers. */
function countdownSeconds(text: string): number {
  const match = /Expires in (\d+):(\d\d)/.exec(text);
  if (match === null) throw new Error('the card did not render a countdown: ' + text);
  return Number(match[1]) * 60 + Number(match[2]);
}

test('the pairing countdown ticks once per second while the code is live', async ({
  session,
  rpc,
}) => {
  const { page } = session;

  // The server refuses to issue a code unless remote access is on and an address a
  // phone can reach is configured. A public URL avoids a loopback base, and a probed
  // port keeps the second listener off 4310 where another suite may be running.
  await rpc.request('settings.set', {
    patch: {
      remote: {
        enabled: true,
        bindHost: '127.0.0.1',
        port: await freePort(),
        publicUrl: 'http://192.168.1.20:4310',
        allowedOrigins: [],
        allowInsecureLan: false,
      },
    },
  });

  await openSettingsSection(page, 'Remote access');
  await page.getByRole('button', { name: 'Create pairing link' }).click();

  const countdown = page.getByTestId('pairing-countdown');
  await expect(countdown).toBeVisible();

  // Three samples instead of one comparison: a busy runner can drop a tick, and the
  // one second interval still has to show strictly less time on every later sample.
  const samples: number[] = [];
  for (let index = 0; index < 3; index += 1) {
    samples.push(countdownSeconds(await countdown.innerText()));
    if (index < 2) await page.waitForTimeout(1_100);
  }

  expect(samples[1]).toBeLessThan(samples[0]!);
  expect(samples[2]).toBeLessThan(samples[1]!);
});
