import { networkInterfaces } from 'node:os';
import type { BindCandidate, BindInterfaceClass } from '@tuffcode/contracts';

/** The fields this module reads from `os.networkInterfaces()`. */
export interface InterfaceAddress {
  readonly address: string;
  readonly family: string;
}

/** Injectable source so the unit test does not depend on the host's interfaces. */
export type InterfaceMap = Readonly<Record<string, readonly InterfaceAddress[] | undefined>>;

const TAILSCALE_NAME = 'tailscale';
const VIRTUAL_PREFIXES = [
  'docker',
  'podman',
  'veth',
  'virbr',
  'br-',
  'cni',
  'flannel',
  'kube',
  'tun',
] as const;
const LOOPBACK_NAMES: Readonly<Record<string, true>> = { lo: true, lo0: true };

function ipv4Octets(address: string): number[] | undefined {
  const parts = address.split('.');
  if (parts.length !== 4) return undefined;
  const octets = parts.map((part) => Number(part));
  return octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)
    ? octets
    : undefined;
}

function isLoopbackAddress(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower === '::1' || lower.startsWith('::ffff:127.')) return true;
  const octets = ipv4Octets(lower);
  return octets !== undefined && octets[0] === 127;
}

/** Tailscale hands out addresses from 100.64.0.0/10. */
function isTailscaleAddress(address: string): boolean {
  const octets = ipv4Octets(address);
  const second = octets?.[1];
  return octets?.[0] === 100 && second !== undefined && second >= 64 && second <= 127;
}

/** fe80::/10 needs a zone id and never crosses a router, so it cannot carry a link. */
function isIpv6LinkLocal(address: string): boolean {
  const first = Number.parseInt(address.split(':')[0] ?? '', 16);
  return first >= 0xfe80 && first <= 0xfebf;
}

/** 169.254.0.0/16 is the IPv4 autoconfiguration range and is equally unusable. */
function isIpv4LinkLocal(address: string): boolean {
  const octets = ipv4Octets(address);
  return octets?.[0] === 169 && octets[1] === 254;
}

function isVirtualName(name: string): boolean {
  const lower = name.toLowerCase();
  return VIRTUAL_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** Loopback first, then the Tailscale name and range, then the virtual bridges. */
function classifyInterface(name: string, address: string): BindInterfaceClass {
  const lowerName = name.toLowerCase();
  if (LOOPBACK_NAMES[lowerName] === true || isLoopbackAddress(address)) return 'loopback';
  if (lowerName.startsWith(TAILSCALE_NAME) || isTailscaleAddress(address)) return 'tailscale';
  if (isVirtualName(name)) return 'virtual';
  return 'lan';
}

function normalizeFamily(family: string): 'IPv4' | 'IPv6' | undefined {
  const lower = family.toLowerCase();
  if (lower === 'ipv4') return 'IPv4';
  if (lower === 'ipv6') return 'IPv6';
  return undefined;
}

/**
 * Every address the remote listener could bind, with the class that says whether a phone
 * can reach it. Link-local addresses are dropped: a phone on the network cannot route to
 * them, so offering one would only produce a pairing link that never opens.
 */
export function discoverInterfaces(
  interfaces: InterfaceMap = networkInterfaces(),
): BindCandidate[] {
  const candidates: BindCandidate[] = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const entry of addresses ?? []) {
      const family = normalizeFamily(entry.family);
      if (family === undefined) continue;
      const linkLocal =
        family === 'IPv4' ? isIpv4LinkLocal(entry.address) : isIpv6LinkLocal(entry.address);
      if (linkLocal) continue;
      candidates.push({
        name,
        address: entry.address,
        family,
        class: classifyInterface(name, entry.address),
      });
    }
  }
  return candidates.toSorted(
    (left, right) =>
      left.name.localeCompare(right.name) ||
      left.family.localeCompare(right.family) ||
      left.address.localeCompare(right.address),
  );
}
