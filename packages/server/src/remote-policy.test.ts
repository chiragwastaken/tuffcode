import { DEFAULT_REMOTE_SETTINGS, type RemoteSettings } from '@tuffcode/contracts';
import { describe, expect, it } from 'vitest';
import { isAllowedHost } from './http.js';
import type { InterfaceMap } from './interfaces.js';
import {
  discoverLanAddress,
  isRemoteMethodAllowed,
  pairingBaseRefusal,
  resolvePairingBase,
} from './remote-policy.js';

const LAN = '192.168.1.5';
const PUBLIC = '208.99.4.40';

function remote(patch: Partial<RemoteSettings> = {}): RemoteSettings {
  return { ...DEFAULT_REMOTE_SETTINGS, enabled: true, port: 4310, ...patch };
}

function address(value: string, internal = false): { address: string; family: string; internal: boolean } {
  return { address: value, family: 'IPv4', internal };
}

const LOOPBACK_ONLY: InterfaceMap = {
  lo: [address('127.0.0.1', true)],
};

describe('remote usage access', () => {
  it('lets a paired device read usage but not write it', () => {
    expect(isRemoteMethodAllowed('usage.get')).toBe(true);
    expect(isRemoteMethodAllowed('usage.set')).toBe(false);
    expect(isRemoteMethodAllowed('git.commit')).toBe(false);
  });
});

describe('pairing address discovery', () => {
  it('picks the private IPv4 when the machine also has a public one', () => {
    const interfaces: InterfaceMap = {
      eth0: [address(PUBLIC)],
      eth1: [address(LAN)],
    };
    expect(discoverLanAddress(interfaces)).toBe(LAN);
    expect(resolvePairingBase(remote({ bindHost: '0.0.0.0', allowInsecureLan: true }), undefined, interfaces)).toEqual({
      url: `http://${LAN}:4310`,
    });
  });

  it('prefers a real interface over a container bridge', () => {
    const interfaces: InterfaceMap = {
      docker0: [address('172.17.0.1')],
      eth0: [address(LAN)],
    };
    expect(discoverLanAddress(interfaces)).toBe(LAN);
    expect(
      resolvePairingBase(
        remote({ bindHost: '0.0.0.0', allowInsecureLan: true }),
        undefined,
        interfaces,
      ),
    ).toEqual({ url: `http://${LAN}:4310` });
  });

  it('follows the shared interface classes instead of a second list', () => {
    expect(discoverLanAddress({ tun0: [address('10.20.0.1')] })).toBeUndefined();
    expect(discoverLanAddress({ tailscale9: [address('10.99.0.2')] })).toBeUndefined();
    expect(
      discoverLanAddress({
        tun0: [address('10.20.0.1')],
        tailscale9: [address('10.99.0.2')],
        eth0: [address(LAN)],
      }),
    ).toBe(LAN);
  });

  it('breaks a tie on the same interface numerically, not lexicographically', () => {
    expect(
      discoverLanAddress({ eth0: [address('192.168.1.20'), address('192.168.1.5')] }),
    ).toBe('192.168.1.5');
  });

  it('refuses a wildcard bind when the only address is a container bridge', () => {
    const result = resolvePairingBase(
      remote({ bindHost: '0.0.0.0', allowInsecureLan: true }),
      undefined,
      { podman0: [address('10.88.0.1')] },
    );
    expect(result.url).toBeUndefined();
    expect(result.error?.code).toBe('no-lan-address');
  });

  it('never offers a public or link-local address', () => {
    expect(discoverLanAddress({ eth0: [address(PUBLIC)] })).toBeUndefined();
    expect(discoverLanAddress({ eth0: [address('169.254.10.2')] })).toBeUndefined();
  });

  it('is stable across calls so Refresh cannot flip the address', () => {
    const interfaces: InterfaceMap = {
      eth1: [address('10.0.0.9')],
      eth0: [address(LAN)],
    };
    const first = resolvePairingBase(remote({ bindHost: '0.0.0.0', allowInsecureLan: true }), undefined, interfaces);
    const second = resolvePairingBase(remote({ bindHost: '0.0.0.0', allowInsecureLan: true }), undefined, interfaces);
    expect(first.url).toBe(`http://${LAN}:4310`);
    expect(second.url).toBe(first.url);
  });

  it('does not consult discovery when a public address is set', () => {
    const trap = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('discovery was consulted');
        },
      },
    ) as InterfaceMap;
    const result = resolvePairingBase(
      remote({ publicUrl: 'https://box.ts.net', bindHost: '0.0.0.0' }),
      undefined,
      trap,
    );
    expect(result.url).toBe('https://box.ts.net');
  });
});

describe('pairing preflight', () => {
  it('refuses a loopback bind with the bind setting named', () => {
    const result = resolvePairingBase(remote(), undefined, LOOPBACK_ONLY);
    expect(result.url).toBeUndefined();
    expect(result.error?.code).toBe('loopback-bind');
    expect(result.error?.message).toContain('127.0.0.1');
    expect(result.error?.message).toContain('"Bind address"');
  });

  it('refuses a wildcard bind when only loopback interfaces exist', () => {
    const result = resolvePairingBase(remote({ bindHost: '0.0.0.0' }), undefined, LOOPBACK_ONLY);
    expect(result.url).toBeUndefined();
    expect(result.error?.code).toBe('no-lan-address');
    expect(result.error?.message).toContain('"Address phones use"');
  });

  it('refuses plain HTTP to a LAN peer unless the user opted in', () => {
    const interfaces: InterfaceMap = { eth0: [address(LAN)] };
    const refused = resolvePairingBase(remote({ bindHost: '0.0.0.0' }), undefined, interfaces);
    expect(refused.url).toBeUndefined();
    expect(refused.error?.code).toBe('insecure-transport');
    expect(refused.error?.message).toContain('"Allow plain HTTP on a network address"');
    expect(refused.error?.message).toContain('plain HTTP');

    const handBound = resolvePairingBase(
      remote({ bindHost: LAN }),
      undefined,
      interfaces,
    );
    expect(handBound.error?.code).toBe('insecure-transport');

    const allowed = resolvePairingBase(
      remote({ bindHost: '0.0.0.0', allowInsecureLan: true }),
      undefined,
      interfaces,
    );
    expect(allowed.url).toBe(`http://${LAN}:4310`);
  });

  it('publishes a wildcard discovery URL the host check accepts', () => {
    const settings = remote({ bindHost: '0.0.0.0', allowInsecureLan: true });
    const result = resolvePairingBase(settings, undefined, { eth0: [address(LAN)] });
    expect(result.url).toBeDefined();
    const url = new URL(result.url ?? 'http://invalid');
    expect(url.hostname).toBe(LAN);
    expect(isAllowedHost(url.host, settings)).toBe(true);
  });

  it('refuses a derived host the host check would reject', () => {
    const refusal = pairingBaseRefusal(
      remote({ bindHost: '127.0.0.1', allowInsecureLan: true }),
      `http://${LAN}:4310`,
    );
    expect(refusal?.code).toBe('host-not-allowed');
    expect(refusal?.message).toContain('"Extra allowed origins"');
  });

  it('mutates no security setting while resolving', () => {
    const settings = Object.freeze(
      remote({
        bindHost: '0.0.0.0',
        allowInsecureLan: true,
        allowedOrigins: Object.freeze([]) as unknown as string[],
      }),
    );
    const result = resolvePairingBase(settings, undefined, { eth0: [address(LAN)] });
    expect(result.url).toBe(`http://${LAN}:4310`);
    expect(settings.allowInsecureLan).toBe(true);
    expect(settings.allowedOrigins).toEqual([]);
    expect(settings.bindHost).toBe('0.0.0.0');
  });
});
