import { BindCandidateListSchema } from '@tuffcode/contracts';
import { describe, expect, it } from 'vitest';
import { discoverInterfaces, type InterfaceMap } from './interfaces.js';

/**
 * The real interfaces of this host (`lo` and `eth0`, from `ip -br addr`) plus the names
 * the issue calls out. The host has no container or VM bridge right now, so docker0,
 * virbr0 and tailscale0 carry the documented addresses a user would see elsewhere.
 */
const FIXTURE: InterfaceMap = {
  lo: [
    { address: '127.0.0.1', family: 'IPv4' },
    { address: '::1', family: 'IPv6' },
  ],
  eth0: [
    { address: '208.99.4.40', family: 'IPv4' },
    { address: '2604:fbc0:1000:1a::40', family: 'IPv6' },
    { address: 'fe80::be24:11ff:fee4:aae6', family: 'IPv6' },
  ],
  docker0: [{ address: '172.17.0.1', family: 'IPv4' }],
  virbr0: [{ address: '192.168.122.1', family: 'IPv4' }],
  tailscale0: [
    { address: '100.101.102.103', family: 'IPv4' },
    { address: 'fd7a:115c:a1e0::1', family: 'IPv6' },
  ],
};

describe('bind interface discovery', () => {
  it('classifies the real host interfaces and the documented virtual names', () => {
    const candidates = discoverInterfaces(FIXTURE);
    const byAddress = new Map(candidates.map((candidate) => [candidate.address, candidate]));

    expect(byAddress.get('127.0.0.1')).toMatchObject({
      name: 'lo',
      family: 'IPv4',
      class: 'loopback',
    });
    expect(byAddress.get('::1')).toMatchObject({ name: 'lo', family: 'IPv6', class: 'loopback' });
    expect(byAddress.get('208.99.4.40')).toMatchObject({
      name: 'eth0',
      family: 'IPv4',
      class: 'lan',
    });
    expect(byAddress.get('2604:fbc0:1000:1a::40')).toMatchObject({
      name: 'eth0',
      family: 'IPv6',
      class: 'lan',
    });
    expect(byAddress.get('172.17.0.1')).toMatchObject({ name: 'docker0', class: 'virtual' });
    expect(byAddress.get('192.168.122.1')).toMatchObject({ name: 'virbr0', class: 'virtual' });
    expect(byAddress.get('100.101.102.103')).toMatchObject({
      name: 'tailscale0',
      class: 'tailscale',
    });
    expect(byAddress.get('fd7a:115c:a1e0::1')).toMatchObject({
      name: 'tailscale0',
      family: 'IPv6',
      class: 'tailscale',
    });

    const classes = new Set(candidates.map((candidate) => candidate.class));
    expect([...classes].toSorted()).toEqual(['lan', 'loopback', 'tailscale', 'virtual']);
  });

  it('drops link-local addresses a phone cannot route to', () => {
    const addresses = discoverInterfaces(FIXTURE).map((candidate) => candidate.address);
    expect(addresses).not.toContain('fe80::be24:11ff:fee4:aae6');
    expect(discoverInterfaces({ eth1: [{ address: '169.254.10.20', family: 'IPv4' }] })).toEqual(
      [],
    );
  });

  it('classifies container, bridge and tunnel names as virtual', () => {
    const cases: InterfaceMap[] = [
      { veth1234: [{ address: '10.20.0.1', family: 'IPv4' }] },
      { 'br-abcd1234': [{ address: '10.20.0.1', family: 'IPv4' }] },
      { podman0: [{ address: '10.88.0.1', family: 'IPv4' }] },
      { cni0: [{ address: '10.88.1.1', family: 'IPv4' }] },
      { 'flannel.1': [{ address: '10.244.0.1', family: 'IPv4' }] },
      { 'kube-ipvs0': [{ address: '10.96.0.1', family: 'IPv4' }] },
      { tun0: [{ address: '10.20.0.1', family: 'IPv4' }] },
    ];
    for (const map of cases) expect(discoverInterfaces(map)[0]?.class).toBe('virtual');
  });

  it('recognises Tailscale by name and by its CGNAT range', () => {
    const cases: Array<[InterfaceMap, string]> = [
      [{ tailscale1: [{ address: '192.0.2.5', family: 'IPv4' }] }, 'tailscale'],
      [{ eth9: [{ address: '100.64.0.9', family: 'IPv4' }] }, 'tailscale'],
      [{ eth9: [{ address: '100.127.255.9', family: 'IPv4' }] }, 'tailscale'],
      [{ eth9: [{ address: '100.128.0.9', family: 'IPv4' }] }, 'lan'],
    ];
    for (const [map, expected] of cases) {
      expect(discoverInterfaces(map)[0]?.class).toBe(expected);
    }
  });

  it('returns a schema-valid, deterministic list', () => {
    const candidates = discoverInterfaces(FIXTURE);
    expect(BindCandidateListSchema.parse({ candidates }).candidates).toEqual(candidates);
    const names = candidates.map((candidate) => candidate.name);
    expect(names).toEqual(names.toSorted());
    expect(discoverInterfaces({})).toEqual([]);
  });
});
