/** The one-time link a desktop shows as a QR code or copies into a phone. */
export const PAIR_PATH = '/pair';
export const PAIR_CODE_PARAM = 'code';
export const PAIR_CLAIM_PATH = '/pair/claim';

export interface PairingLocation {
  pathname: string;
  search: string;
}

/** Reads the one-time code from `/pair?code=...`, and ignores every other route. */
export function pairingCodeFromLocation(location: PairingLocation): string | undefined {
  if (location.pathname !== PAIR_PATH && location.pathname !== `${PAIR_PATH}/`) return undefined;
  const code = new URLSearchParams(location.search).get(PAIR_CODE_PARAM)?.trim();
  return code === undefined || code.length === 0 ? undefined : code;
}

/**
 * A code is eight uppercase characters, but it is read off a screen and typed on a
 * phone, so a person may add spaces, a hyphen or lowercase letters. The server accepts
 * the normalized shape; normalizing here keeps a typed code identical to the link path.
 */
export function normalizePairingCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
}

/** What the server answered, so the screen can show a message a person can act on. */
export class PairingError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'PairingError';
    this.code = code;
    this.status = status;
  }
}

/**
 * The claim endpoint answers with an `error` code, and only the transport refusal adds
 * a `message`. These fallbacks cover the codes a person will actually hit; a server
 * message always wins, so the desktop setting is named by the server itself.
 */
const PAIRING_MESSAGES: Record<string, string> = {
  'invalid-code':
    'That code is not valid or has expired. Create a new pairing code on the desktop.',
  'bad-request': 'That code is not valid or has expired. Create a new pairing code on the desktop.',
  'rate-limited': 'Too many pairing attempts. Wait a minute, then try again.',
  'insecure-transport':
    'Plain HTTP on this address is refused. Use an HTTPS address, or turn on the plain HTTP option in Settings > Remote access on the desktop.',
  forbidden: 'This address is not allowed to pair. Open the pairing link from the desktop again.',
  'empty-code': 'Enter the eight character code shown on the desktop.',
};

function pairingErrorFromResponse(status: number, body: unknown): PairingError {
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const code =
    typeof record.error === 'string' && record.error.length > 0 ? record.error : 'unknown';
  const detail =
    typeof record.message === 'string' && record.message.trim().length > 0
      ? record.message.trim()
      : undefined;
  return new PairingError(
    code,
    status,
    detail ?? PAIRING_MESSAGES[code] ?? `Pairing failed (HTTP ${status}).`,
  );
}

/** A short name the desktop session list can show, without any device fingerprint. */
export function defaultDeviceName(): string {
  const platform = typeof navigator === 'undefined' ? 'Browser' : navigator.platform || 'Browser';
  return `Phone browser (${platform})`.slice(0, 120);
}

export interface ClaimPairingOptions {
  fetchImpl?: typeof fetch;
  deviceName?: string;
}

/**
 * Exchanges the one-time code for the HttpOnly session cookie. The cookie is the
 * only credential the browser keeps; the file bearer token never reaches the page.
 */
export async function claimPairing(code: string, options: ClaimPairingOptions = {}): Promise<void> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('This browser cannot pair.');
  const normalized = normalizePairingCode(code);
  if (normalized.length === 0) {
    throw new PairingError('empty-code', 400, PAIRING_MESSAGES['empty-code'] ?? '');
  }
  const response = await fetchImpl(PAIR_CLAIM_PATH, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      code: normalized,
      deviceName: options.deviceName ?? defaultDeviceName(),
    }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined);
    throw pairingErrorFromResponse(response.status, body);
  }
}

export interface PairingHistory {
  replaceState(data: unknown, title: string, url?: string): void;
}

export interface PairFromCodeOptions extends ClaimPairingOptions {
  history?: PairingHistory;
}

/**
 * Claims a typed or linked code, then removes `/pair` from the address bar so the
 * router never sees it. Both entry points share this path; a failed claim leaves the
 * current URL alone so the error stays on screen.
 */
export async function pairFromCode(
  input: string,
  options: PairFromCodeOptions = {},
): Promise<void> {
  await claimPairing(input, options);
  const history = options.history ?? (typeof window === 'undefined' ? undefined : window.history);
  history?.replaceState({}, '', '/');
}
