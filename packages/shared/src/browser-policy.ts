/**
 * Origin rules shared by the server browser policy and the desktop browser view.
 *
 * `web_fetch` refuses private hosts so a prompt-injected page cannot pivot into the LAN.
 * The browser is the opposite case: dev servers on loopback are the point, so the same
 * address classification is used to require an explicit approval instead of a refusal.
 */
import { isIP } from 'node:net';

/** A remembered approval is short lived; a one-off click must not linger for weeks. */
export const BROWSER_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/** Unspecified, private, loopback, link-local and CGNAT IPv4 ranges. */
const PRIVATE_V4 = [
  /^0\./,
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

/** True for an address on the machine or the local network; IPv4-mapped IPv6 unwraps. */
export function isPrivateAddress(address: string): boolean {
  let host = address.replace(/^\[|\]$/g, '').toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host);
  if (mapped?.[1] !== undefined) host = mapped[1];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return PRIVATE_V4.some((pattern) => pattern.test(host));
  if (host.includes(':')) {
    return (
      host === '::' ||
      host === '::1' ||
      host.startsWith('::ffff:') ||
      /^f[cd]/.test(host) ||
      /^fe[89ab]/.test(host) ||
      host.startsWith('ff')
    );
  }
  return false;
}

/**
 * True for a hostname that resolves inside the machine or the LAN: loopback names,
 * mDNS `.local`, private addresses, and a single-label name, which goes through the
 * LAN search domains rather than a public suffix.
 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host.length === 0) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (isPrivateAddress(host)) return true;
  return !host.includes('.') && !host.includes(':');
}

/** Resolves a hostname to every address it answers with; tests inject this. */
export type BrowserHostLookup = (hostname: string) => Promise<string[]>;

/**
 * True when the destination is private by name or by any resolved address, so a public
 * name that points into the LAN still needs approval. A name that cannot be resolved
 * fails closed: it is treated as private rather than given a free pass.
 */
export async function isPrivateDestination(
  hostname: string,
  resolve: BrowserHostLookup,
): Promise<boolean> {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host.length === 0) return false;
  if (isPrivateHost(host)) return true;
  if (isIP(host) !== 0) return false;
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return true;
  }
  return addresses.length === 0 || addresses.some((address) => isPrivateAddress(address));
}

/** `scheme://host[:port]` for an http(s) URL, lowercased; null for anything else. */
export function originOf(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return `${url.protocol}//${url.host}`.toLowerCase();
}

/** The subset of a remembered approval the rule needs. */
export interface BrowserApproval {
  origin: string;
  expiresAt: string;
}

/** True while the approval's expiry is in the future; an invalid date counts as expired. */
export function approvalActive(approval: BrowserApproval, now: number): boolean {
  const expires = Date.parse(approval.expiresAt);
  return Number.isFinite(expires) && expires > now;
}

/** Approvals that are still valid, oldest expiry first. */
export function activeApprovals<T extends BrowserApproval>(approvals: readonly T[], now: number): T[] {
  return approvals
    .filter((approval) => approvalActive(approval, now))
    .toSorted((left, right) => left.expiresAt.localeCompare(right.expiresAt));
}
