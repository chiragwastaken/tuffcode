import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openDb } from '../index.js';
import { createRemoteSessionsRepo } from './remote-sessions.js';

const ISO = '2026-11-29T10:00:00.000Z';
const roots: string[] = [];

/** A fresh database file per test, removed with its directory after the test. */
function databasePath(): string {
  const root = mkdtempSync(join(tmpdir(), 'tuffcode-device-id-'));
  roots.push(root);
  return join(root, 'tuffcode.db');
}

function open(file: string) {
  const db = openDb(file);
  migrate(db);
  return { db, repo: createRemoteSessionsRepo(db) };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('remote sessions repo device id', () => {
  it('returns one id for the life of the database, across a reopen', () => {
    const file = databasePath();
    const first = open(file);
    const id = first.repo.ensureDeviceId();
    expect(id).toMatch(/^dev_[0-9a-f]{16}$/);
    expect(first.repo.ensureDeviceId()).toBe(id);
    // The fingerprint shares `remote_state`; writing it must not disturb the id.
    expect(first.repo.syncTokenFingerprint('fingerprint-a', ISO)).toBe(false);
    expect(first.repo.ensureDeviceId()).toBe(id);
    first.db.close();

    const reopened = open(file);
    try {
      expect(reopened.repo.ensureDeviceId()).toBe(id);
    } finally {
      reopened.db.close();
    }
  });

  it('gives two databases different ids', () => {
    const one = open(databasePath());
    const two = open(databasePath());
    try {
      expect(one.repo.ensureDeviceId()).not.toBe(two.repo.ensureDeviceId());
    } finally {
      one.db.close();
      two.db.close();
    }
  });
});
