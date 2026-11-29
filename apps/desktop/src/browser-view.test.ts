import { describe, expect, it, vi } from 'vitest';
import { browserNavigationDecision } from './browser-view';
import type { BrowserPolicyState } from './bridge';

vi.mock('electron', () => ({ WebContentsView: vi.fn() }));

const NOW = Date.parse('2026-11-29T10:00:00.000Z');

function policy(overrides: Partial<BrowserPolicyState> = {}): BrowserPolicyState {
  return { allowedOrigins: [], deniedOrigins: [], approvals: [], ...overrides };
}

function approval(origin: string, expiresAt: string) {
  return { origin, expiresAt };
}

describe('browserNavigationDecision', () => {
  it('allows public origins and refuses non-http schemes', () => {
    expect(browserNavigationDecision('https://example.com/docs', policy(), NOW)).toBe('allow');
    expect(browserNavigationDecision('mailto:dev@example.com', policy(), NOW)).toBe('deny');
    expect(browserNavigationDecision('file:///etc/passwd', policy(), NOW)).toBe('deny');
  });

  it('needs approval for loopback, RFC1918 and link-local origins', () => {
    for (const url of [
      'http://localhost:5173',
      'http://127.0.0.1:3000',
      'http://10.1.2.3/',
      'http://192.168.1.20:8080/',
      'http://169.254.10.10/',
      'http://[::1]:4310/',
    ]) {
      expect(browserNavigationDecision(url, policy(), NOW), url).toBe('approve');
    }
  });

  it('lets the allow list through and the deny list wins over it', () => {
    expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({ allowedOrigins: ['http://localhost:5173'] }),
        NOW,
      ),
    ).toBe('allow');
    expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({
          allowedOrigins: ['http://localhost:5173'],
          deniedOrigins: ['http://localhost:5173'],
        }),
        NOW,
      ),
    ).toBe('deny');
  });

  it('honours a live remembered approval and ignores an expired one', () => {
    expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({ approvals: [approval('http://localhost:5173', new Date(NOW + 60_000).toISOString())] }),
        NOW,
      ),
    ).toBe('allow');
    expect(
      browserNavigationDecision(
        'http://localhost:5173',
        policy({ approvals: [approval('http://localhost:5173', new Date(NOW).toISOString())] }),
        NOW,
      ),
    ).toBe('approve');
  });

  it('matches the exact origin, so another port still needs approval', () => {
    expect(
      browserNavigationDecision(
        'http://localhost:8080',
        policy({ approvals: [approval('http://localhost:5173', new Date(NOW + 60_000).toISOString())] }),
        NOW,
      ),
    ).toBe('approve');
  });
});
