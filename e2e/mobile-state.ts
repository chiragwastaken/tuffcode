import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from '@playwright/test';

/**
 * The mobile test server writes this file so the specs can pair without a secret in
 * the environment. The bearer token is the temporary test server's own, and the
 * seeded session keeps the turn tests from spending a pairing claim.
 */
export const STATE_PATH = join(tmpdir(), 'tuffcode-mobile-e2e.json');

export interface MobileState {
  token: string;
  port: number;
  remotePort: number;
  projectId: string;
  threadId: string;
  baseUrl: string;
  /** A pre-seeded session cookie, so turn tests do not spend a pairing claim. */
  session: string;
}

/** JSON from the server is unknown; the guard names the boundary once. */
export function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new Error(what + ' is not an object');
  return value as Record<string, unknown>;
}

export function state(): MobileState {
  const value = asRecord(JSON.parse(readFileSync(STATE_PATH, 'utf8')), 'state file');
  const text = (key: string): string => {
    const field = value[key];
    if (typeof field !== 'string') throw new Error('state file has no ' + key + ' string');
    return field;
  };
  const number = (key: string): number => {
    const field = value[key];
    if (typeof field !== 'number') throw new Error('state file has no ' + key + ' number');
    return field;
  };
  return {
    token: text('token'),
    port: number('port'),
    remotePort: number('remotePort'),
    projectId: text('projectId'),
    threadId: text('threadId'),
    baseUrl: text('baseUrl'),
    session: text('session'),
  };
}

export function base(): string {
  return state().baseUrl;
}

export function served(path: string): string {
  return new URL(path, base()).toString();
}

/** Desktop actions go to the loopback listener; a LAN peer may not create a code. */
export function desktop(path: string): string {
  return 'http://127.0.0.1:' + state().port + path;
}

export async function createCode(): Promise<string> {
  const response = await fetch(desktop('/pair/create'), {
    method: 'POST',
    headers: { authorization: `Bearer ${state().token}` },
  });
  expect(response.status, 'the desktop must be able to create a pairing code').toBe(201);
  const body: unknown = await response.json();
  if (typeof body !== 'object' || body === null || !('code' in body)) {
    throw new Error('pair/create did not return a code');
  }
  const code = body.code;
  if (typeof code !== 'string') throw new Error('pair/create returned a non string code');
  return code;
}
