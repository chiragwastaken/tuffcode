import type { PairCreateResult } from '@tuffcode/contracts';
import jsQR from 'jsqr';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PairingCard } from './pairing-card';
import {
  formatPairingCountdown,
  livePairing,
  PAIRING_CREATE_LIMIT,
  PAIRING_SAVE_FIRST_MESSAGE,
  pairingBudgetAfterCreate,
  pairingCreateWaitMs,
  pairingErrorMessage,
  pairingQr,
  type PairingQr,
  RemoteRequestError,
} from './pairing-view';

const START = Date.UTC(2026, 10, 29, 12, 0, 0);

function pairing(overrides: Partial<PairCreateResult> = {}): PairCreateResult {
  return {
    code: 'ABCD2345',
    url: 'http://192.168.1.20:4310/pair?code=ABCD2345',
    expiresAt: new Date(START + 5 * 60_000).toISOString(),
    ...overrides,
  };
}

/** Rasterizes the module matrix and lets an independent decoder read the payload. */
function decode(qr: PairingQr): string | null {
  const scale = 4;
  const width = qr.size * scale;
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < qr.size; y += 1) {
    for (let x = 0; x < qr.size; x += 1) {
      if (qr.modules[y]?.[x] !== true) continue;
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const offset = ((y * scale + dy) * width + x * scale + dx) * 4;
          pixels[offset] = 0;
          pixels[offset + 1] = 0;
          pixels[offset + 2] = 0;
          pixels[offset + 3] = 255;
        }
      }
    }
  }
  return jsQR(pixels, width, width)?.data ?? null;
}

function cardHtml(pairingValue: PairCreateResult | null, now: number): string {
  return renderToStaticMarkup(
    createElement(PairingCard, {
      pairing: pairingValue,
      now,
      busy: false,
      refreshWaitMs: 0,
      onRefresh: () => {},
    }),
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe('pairingQr', () => {
  it('encodes the absolute pairing URL, not the bare code', () => {
    const created = pairing();

    const decoded = decode(pairingQr(created.url));

    expect(decoded).toBe(created.url);
    expect(decoded).not.toBe(created.code);
    expect(decoded).toContain('/pair?code=');
  });

  it('keeps a quiet zone and changes the symbol when the code changes', () => {
    const first = pairingQr(pairing().url);
    const second = pairingQr(
      pairing({ code: 'WXYZ6789', url: 'http://192.168.1.20:4310/pair?code=WXYZ6789' }).url,
    );

    expect(first.modules[0]?.every((dark) => !dark)).toBe(true);
    expect(first.modules[first.size - 1]?.every((dark) => !dark)).toBe(true);
    expect(first.path).not.toBe(second.path);
    expect(decode(second)).toBe('http://192.168.1.20:4310/pair?code=WXYZ6789');
  });
});

describe('pairing lifetime', () => {
  it('clears the state at expiry under fake timers and renders no code', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(START));
    const created = pairing({ expiresAt: new Date(Date.now() + 5_000).toISOString() });
    let state: PairCreateResult | null = created;
    const timer = setInterval(() => {
      state = livePairing(state, Date.now());
    }, 1_000);

    vi.advanceTimersByTime(4_000);
    expect(state).not.toBeNull();
    expect(cardHtml(state, Date.now())).toContain(created.code);

    vi.advanceTimersByTime(1_000);
    clearInterval(timer);
    expect(state).toBeNull();
    const html = cardHtml(state, Date.now());
    expect(html).toBe('');
    expect(html).not.toContain(created.code);
    expect(html).not.toContain(created.url);
  });

  it('renders no code once expiresAt has passed, even before the state clears', () => {
    const created = pairing();
    const expiresAt = Date.parse(created.expiresAt);

    expect(cardHtml(created, expiresAt - 1)).toContain(created.code);
    expect(cardHtml(created, expiresAt)).toBe('');
  });

  it('counts down in minutes and seconds', () => {
    expect(formatPairingCountdown(5 * 60_000)).toBe('5:00');
    expect(formatPairingCountdown(61_000)).toBe('1:01');
    expect(formatPairingCountdown(1)).toBe('0:01');
    expect(formatPairingCountdown(0)).toBe('0:00');
    expect(cardHtml(pairing(), START)).toContain('Expires in 5:00');
  });
});

describe('pairing refresh', () => {
  it('replaces the previous code and its QR', () => {
    const first = pairing();
    const second = pairing({
      code: 'WXYZ6789',
      url: 'http://192.168.1.20:4310/pair?code=WXYZ6789',
      expiresAt: new Date(START + 10 * 60_000).toISOString(),
    });

    const before = cardHtml(first, START);
    const after = cardHtml(second, START);

    expect(before).toContain(first.code);
    expect(before).not.toContain(second.code);
    expect(after).toContain(second.code);
    expect(after).not.toContain(first.code);
    expect(pairingQr(first.url).path).not.toBe(pairingQr(second.url).path);
  });

  it('holds the Refresh button until the fixed window frees a slot', () => {
    let budget = null;
    for (let index = 0; index < PAIRING_CREATE_LIMIT; index += 1) {
      budget = pairingBudgetAfterCreate(budget, START + index * 100);
    }

    expect(budget?.count).toBe(PAIRING_CREATE_LIMIT);
    expect(pairingCreateWaitMs(budget, START + 10_000)).toBe(50_000);
    expect(pairingCreateWaitMs(budget, START + 60_000)).toBe(0);
    expect(pairingBudgetAfterCreate(budget, START + 60_000)).toEqual({
      windowStart: START + 60_000,
      count: 1,
    });
  });
});

describe('pairingErrorMessage', () => {
  it('tells the user to save the settings when pairing is disabled', () => {
    const error = new RemoteRequestError(
      400,
      'remote-disabled',
      'Turn on remote access before creating a pairing link',
    );

    expect(pairingErrorMessage(error)).toBe(PAIRING_SAVE_FIRST_MESSAGE);
    expect(PAIRING_SAVE_FIRST_MESSAGE).toContain('Save');
  });

  it('names the rate limit instead of the raw status', () => {
    expect(pairingErrorMessage(new RemoteRequestError(429, 'rate-limited'))).toContain(
      'Too many pairing links',
    );
  });

  it('keeps the server message for other failures', () => {
    expect(
      pairingErrorMessage(new RemoteRequestError(400, 'no-public-url', 'no address is configured')),
    ).toBe('no address is configured');
    expect(pairingErrorMessage(new Error('offline'))).toBe('offline');
  });
});
