import { networkInterfaces } from 'node:os';
import type { PermissionMode, RemoteSettings, Settings } from '@tuffcode/contracts';

/**
 * Which principal opened a socket. The desktop renderer presents the bearer token from
 * `~/.tuffcode/token`; a paired phone presents only its session cookie. The bearer token
 * is the owner of the machine, the cookie is a guest, so the two get different authority.
 */
export type RemotePrincipal = 'desktop' | 'remote';

/**
 * Methods a paired device may call. Allowlist, default deny: a method added to the
 * registry later is closed to remote sessions until someone lists it here on purpose.
 *
 * What a phone needs to drive a turn: read threads and their transcripts, create a
 * thread, send, stream, stop, answer approvals and subagent questions, and read the
 * catalogs the composer needs. Everything that changes the machine's configuration,
 * reaches a shell, reads arbitrary files or moves git is desktop only.
 */
export const REMOTE_ALLOWED_METHODS: Readonly<Record<string, true>> = {
  'app.health': true,
  'checkpoints.list': true,
  'commands.list': true,
  'comments.add': true,
  'comments.list': true,
  'comments.resolve': true,
  'council.latest': true,
  'council.status': true,
  'diff.get': true,
  'memory.search': true,
  'messages.list': true,
  'models.list': true,
  'projects.list': true,
  'providers.list': true,
  'settings.get': true,
  'skills.list': true,
  'subagents.answer': true,
  'subagents.cancel': true,
  'subagents.get': true,
  'subagents.list': true,
  'subagents.listAll': true,
  'subagents.message': true,
  'subagents.messages': true,
  'subagents.questions': true,
  'threads.approve': true,
  'threads.context': true,
  'threads.create': true,
  'threads.dashboard': true,
  'threads.events': true,
  'threads.get': true,
  'threads.interrupt': true,
  'threads.list': true,
  'threads.search': true,
  'threads.send': true,
  'threads.update': true,
  'todos.get': true,
  'usage.get': true,
};

/**
 * Methods the phone surfaces can invoke, kept beside the allowlist so a control added
 * to a phone panel is checked against what a paired device may call. Reads and turn
 * controls only; no write method belongs here.
 */
export const PHONE_SURFACE_METHODS: readonly string[] = [
  'app.health',
  'checkpoints.list',
  'commands.list',
  'council.latest',
  'council.status',
  'diff.get',
  'messages.list',
  'models.list',
  'providers.list',
  'subagents.get',
  'subagents.list',
  'subagents.questions',
  'threads.approve',
  'threads.events',
  'threads.get',
  'threads.interrupt',
  'threads.send',
  'todos.get',
];

/**
 * Server events a paired device may receive. `terminal.data` carries a shell stream and
 * `provider.login.*` carries provider sign-in output, so both stay on the desktop.
 */
export const REMOTE_ALLOWED_EVENTS: Readonly<Record<string, true>> = {
  'approval.requested': true,
  'commands.updated': true,
  'context.updated': true,
  'council.updated': true,
  'providers.updated': true,
  'server.warning': true,
  'settings.updated': true,
  'skills.updated': true,
  'subagent.answered': true,
  'subagent.event': true,
  'subagent.finished': true,
  'subagent.message': true,
  'subagent.question': true,
  'subagent.started': true,
  'subagent.telemetry': true,
  'thread.event': true,
  'thread.updated': true,
  'todo.updated': true,
};

export interface PolicyDenial {
  readonly code: 'permission-denied';
  readonly message: string;
}

/** Ranked so a remote thread can never start wider than the desktop default. */
const PERMISSION_RANK: Readonly<Record<PermissionMode, number>> = {
  'read-only': 0,
  ask: 1,
  'accept-edits': 2,
  'full-auto': 3,
};

export function isRemoteMethodAllowed(method: string): boolean {
  return Object.hasOwn(REMOTE_ALLOWED_METHODS, method);
}

export function isRemoteEventAllowed(type: string): boolean {
  return Object.hasOwn(REMOTE_ALLOWED_EVENTS, type);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && value in PERMISSION_RANK;
}

/**
 * Per method parameter guards for the methods a phone may call. A method can be safe to
 * call and still carry a field that escalates: `threads.update` can rewrite the
 * permission mode, and `threads.create` can start a thread in full auto.
 */
export function remoteRequestViolation(
  method: string,
  params: unknown,
  settings: Pick<Settings, 'defaultPermissionMode'>,
): PolicyDenial | undefined {
  const record = asRecord(params);
  if (record === undefined) return undefined;

  if (method === 'threads.update') {
    if (record['permissionMode'] !== undefined) {
      return {
        code: 'permission-denied',
        message: 'a paired device cannot change a thread permission mode',
      };
    }
    if (record['executionMode'] === 'council') {
      return {
        code: 'permission-denied',
        message: 'a paired device cannot move a thread into council mode',
      };
    }
    return undefined;
  }

  if (method === 'threads.create') {
    if (record['executionMode'] === 'council') {
      return {
        code: 'permission-denied',
        message: 'a paired device cannot start a council goal',
      };
    }
    const requested = record['permissionMode'];
    if (!isPermissionMode(requested)) return undefined;
    if (PERMISSION_RANK[requested] > PERMISSION_RANK[settings.defaultPermissionMode]) {
      return {
        code: 'permission-denied',
        message:
          'a paired device cannot start a thread with more permission than the desktop default',
      };
    }
  }
  return undefined;
}

/**
 * True when a request over this connection may carry the session cookie. A plain HTTP
 * request that did not arrive over loopback is readable by anyone on the network, so the
 * cookie is only handed out there when the user has explicitly allowed it.
 */
export function remoteTransportAllowsCookie(
  loopbackPeer: boolean,
  secure: boolean,
  remote: RemoteSettings,
): boolean {
  return secure || loopbackPeer || remote.allowInsecureLan;
}

export interface PairingLinkError {
  readonly code: string;
  readonly message: string;
}

export interface PairingLinkResult {
  readonly url?: string;
  readonly error?: PairingLinkError;
}

/** The shape `os.networkInterfaces()` returns, narrowed to what discovery reads. */
export interface InterfaceAddress {
  readonly address: string;
  readonly family: string | number;
  readonly internal: boolean;
}

export type InterfaceTable = Readonly<Record<string, readonly InterfaceAddress[] | undefined>>;

const IPV4_HOST = /^\d{1,3}(\.\d{1,3}){3}$/;

function isPrivateIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4) return false;
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [first = 0, second = 0] = parts;
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

/** Bridges, container networks and similar are not reachable from a phone. */
function isVirtualInterfaceName(name: string): boolean {
  return /^(docker|podman|veth|virbr|br-|cni|flannel|kube)/i.test(name);
}

function compareIpv4(left: string, right: string): number {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 4; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

/**
 * The address to put in a pairing link when the user has not set one. Only RFC1918
 * IPv4 qualifies: a public address is not something this process should publish on its
 * own, and link-local is never dialable. The sort makes the pick stable across calls,
 * so pressing Refresh cannot flip the link between two interfaces.
 */
export function discoverLanAddress(
  interfaces: InterfaceTable = networkInterfaces(),
): string | undefined {
  const candidates: { name: string; address: string }[] = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.internal) continue;
      if (address.family !== 'IPv4' && address.family !== 4) continue;
      if (!isPrivateIpv4(address.address)) continue;
      candidates.push({ name, address: address.address });
    }
  }
  candidates.sort((left, right) => {
    const virtual =
      Number(isVirtualInterfaceName(left.name)) - Number(isVirtualInterfaceName(right.name));
    if (virtual !== 0) return virtual;
    if (left.name !== right.name) return left.name < right.name ? -1 : 1;
    return compareIpv4(left.address, right.address);
  });
  return candidates[0]?.address;
}

function hostnameOf(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(1, end);
  }
  const colon = host.lastIndexOf(':');
  return colon === -1 ? host : host.slice(0, colon);
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '::1' || hostname.startsWith('127.');
}

function isWildcardBind(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '[::]';
}

/**
 * The host half of `isAllowedHost` in `http.ts`, applied to a candidate URL before it
 * is published. Kept in step with that function on purpose: a link this resolver hands
 * out must be one the request handler accepts.
 */
function pairingHostAllowed(url: URL, remote: RemoteSettings): boolean {
  const hostname = hostnameOf(url.host).toLowerCase();
  if (isLoopbackHostname(hostname)) return true;
  if (!remote.enabled) return false;
  if (hostname === remote.bindHost.trim().toLowerCase()) return true;
  const wildcard = isWildcardBind(remote.bindHost.trim());
  if (wildcard && (IPV4_HOST.test(hostname) || hostname.includes(':'))) return true;
  const origin = `http://${url.host.toLowerCase()}`;
  return remote.allowedOrigins.some(
    (allowed) => allowed.trim().replace(/\/+$/, '').toLowerCase() === origin,
  );
}

/**
 * A plain HTTP link to a network address hands the session cookie to anyone who can
 * read that network, and the claim endpoint refuses it unless the user opted in.
 */
function transportRefusal(remote: RemoteSettings, url: URL): PairingLinkError | undefined {
  if (url.protocol !== 'http:') return undefined;
  if (isLoopbackHostname(hostnameOf(url.host).toLowerCase())) return undefined;
  if (remote.allowInsecureLan) return undefined;
  return {
    code: 'insecure-transport',
    message:
      `The pairing link would be ${url.origin}, which sends the session cookie over plain HTTP ` +
      'where anyone on that network can read it. Turn on "Allow plain HTTP on a network address" ' +
      'in Settings > Remote access, or set "Address phones use" to an HTTPS address.',
  };
}

function hostRefusal(remote: RemoteSettings, url: URL): PairingLinkError | undefined {
  if (pairingHostAllowed(url, remote)) return undefined;
  return {
    code: 'host-not-allowed',
    message:
      `The server would refuse requests for ${url.host} because it is not the bind address ` +
      'and is not listed in "Extra allowed origins" in Settings > Remote access. Add ' +
      `${url.origin} there, or set "Address phones use" to an address the host check accepts.`,
  };
}

/**
 * Why a direct pairing link would fail, or undefined when it would work. Exported so
 * the host-check guard has a test that does not depend on a machine's interfaces.
 */
export function pairingBaseRefusal(
  remote: RemoteSettings,
  candidate: string,
): PairingLinkError | undefined {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return {
      code: 'invalid-public-url',
      message: 'the pairing address is not an http or https URL',
    };
  }
  return transportRefusal(remote, url) ?? hostRefusal(remote, url);
}

/**
 * The link a phone opens. A loopback URL is useless to a phone, so the link comes from
 * the configured public address, a concrete bound address, or a private LAN address
 * discovered on this machine. A candidate is only published after the transport and
 * host preflight pass; otherwise the error names the setting that blocks pairing.
 */
export function resolvePairingBase(
  remote: RemoteSettings,
  requestOrigin: string | undefined,
  interfaces: InterfaceTable = networkInterfaces(),
): PairingLinkResult {
  const publicUrl = remote.publicUrl.trim().replace(/\/+$/, '');
  if (publicUrl.length > 0) {
    try {
      const parsed = new URL(publicUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { url: publicUrl };
      }
    } catch {
      // Fall through to the refusal below.
    }
    return {
      error: {
        code: 'invalid-public-url',
        message: 'the configured public address is not an http or https URL',
      },
    };
  }

  const bind = remote.bindHost.trim();
  const bareBind = bind.replace(/^\[|\]$/g, '');
  const loopbackBind =
    bareBind.toLowerCase() === 'localhost' ||
    bareBind === '::1' ||
    bareBind.startsWith('127.');
  const wildcardBind = isWildcardBind(bind);
  const concrete = bind.length > 0 && !wildcardBind;
  let refusal: PairingLinkError | undefined;

  if (concrete && !loopbackBind) {
    const host = bareBind.includes(':') ? `[${bareBind}]` : bareBind;
    const candidate = `http://${host}:${remote.port}`;
    refusal = pairingBaseRefusal(remote, candidate);
    if (refusal === undefined) return { url: candidate };
  }

  // A loopback listener cannot accept the address a phone dials, so discovery is only
  // consulted for a wildcard bind. A loopback bind is refused below with its own code.
  if (wildcardBind) {
    const discovered = discoverLanAddress(interfaces);
    if (discovered !== undefined) {
      const candidate = `http://${discovered}:${remote.port}`;
      const problem = pairingBaseRefusal(remote, candidate);
      if (problem === undefined) return { url: candidate };
      refusal ??= problem;
    }
  }

  if (requestOrigin !== undefined && requestOrigin.length > 0) {
    try {
      const parsed = new URL(requestOrigin);
      const hostname = hostnameOf(parsed.host).toLowerCase();
      if (hostname !== 'localhost' && !hostname.startsWith('127.')) {
        const candidate = requestOrigin.replace(/\/+$/, '');
        // The origin is where the desktop browser already connected, so only the
        // transport gate applies here; the host policy for it is tracked separately.
        const problem = transportRefusal(remote, parsed);
        if (problem === undefined) return { url: candidate };
        refusal ??= problem;
      }
    } catch {
      // Fall through to the refusal below.
    }
  }

  if (refusal !== undefined) return { error: refusal };
  if (loopbackBind) {
    return {
      error: {
        code: 'loopback-bind',
        message:
          `Remote access is bound to ${bind}, so only this machine can connect and a phone ` +
          'cannot reach the link. Set "Bind address" in Settings > Remote access to a LAN ' +
          'address or 0.0.0.0, or set "Address phones use" to an address a phone can ' +
          'reach, then create the link again.',
      },
    };
  }
  if (wildcardBind) {
    return {
      error: {
        code: 'no-lan-address',
        message:
          'No private LAN address was found on this machine, so there is no address to put ' +
          'in the pairing link. Set "Address phones use" in Settings > Remote access to an ' +
          'address a phone can reach.',
      },
    };
  }
  return {
    error: {
      code: 'no-public-url',
      message:
        'Set "Address phones use" to an address a phone can reach, or bind to a LAN or Tailscale address, before creating a pairing link',
    },
  };
}

/**
 * The origin the server publishes for pairing, from the settings alone: the configured
 * public address first, then a concrete bound address. The request origin is deliberately
 * not consulted, so the host policy cannot be steered by the client's Host header, and it
 * goes through `resolvePairingBase` so the link and the accepted host cannot drift.
 */
export function resolvePairingOrigin(remote: RemoteSettings): URL | undefined {
  const base = resolvePairingBase(remote, undefined);
  if (base.url === undefined) return undefined;
  try {
    return new URL(base.url);
  } catch {
    return undefined;
  }
}

/**
 * Rate limiter key for a source address. A single client usually owns a whole IPv6 /64,
 * so keying on the full address would hand it a fresh bucket per attempt. IPv4 and IPv6
 * are reduced to their network prefix.
 */
export function remoteAddressKey(address: string | undefined): string {
  if (address === undefined || address.length === 0) return 'unknown';
  const bare = address.startsWith('::ffff:') ? address.slice(7) : address;
  if (bare.includes('.')) {
    const parts = bare.split('.');
    if (parts.length === 4) return parts.slice(0, 3).join('.') + '.0/24';
    return bare;
  }
  const groups = bare.split(':').filter((group) => group.length > 0);
  if (groups.length < 3) return bare;
  return groups.slice(0, 4).join(':') + '::/64';
}
