import type { DatabaseSync } from 'node:sqlite';
import { asRow, text, type SqlRow } from '../rows.js';

export interface PeerRecord {
  id: string;
  label: string;
  baseUrl: string;
  deviceId: string;
  platform: string;
  /** Secret-store key that holds the peer session token. Never the token itself. */
  secretRef: string;
  createdAt: string;
}

export interface CreatePeerInput {
  id: string;
  label: string;
  baseUrl: string;
  deviceId: string;
  platform: string;
  secretRef: string;
  createdAt: string;
}

export interface UpdatePeerInput {
  label: string;
  baseUrl: string;
  deviceId: string;
  platform: string;
  secretRef: string;
}

export interface PeersRepo {
  create(input: CreatePeerInput): PeerRecord;
  update(id: string, input: UpdatePeerInput): PeerRecord;
  list(): PeerRecord[];
  get(id: string): PeerRecord | undefined;
  byDeviceId(deviceId: string): PeerRecord | undefined;
  byBaseUrl(baseUrl: string): PeerRecord | undefined;
  remove(id: string): boolean;
}

const PEER_COLUMNS = 'id, label, base_url, device_id, platform, secret_ref, created_at';

function mapPeer(row: SqlRow): PeerRecord {
  return {
    id: text(row, 'id'),
    label: text(row, 'label'),
    baseUrl: text(row, 'base_url'),
    deviceId: text(row, 'device_id'),
    platform: text(row, 'platform'),
    secretRef: text(row, 'secret_ref'),
    createdAt: text(row, 'created_at'),
  };
}

function toPeer(raw: unknown): PeerRecord | undefined {
  return raw === undefined ? undefined : mapPeer(asRow(raw));
}

/** Paired servers. The row is the durable link; the credential lives elsewhere. */
export function createPeersRepo(db: DatabaseSync): PeersRepo {
  const insert = db.prepare(
    'INSERT INTO peers (id, label, base_url, device_id, platform, secret_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const updateRow = db.prepare(
    'UPDATE peers SET label = ?, base_url = ?, device_id = ?, platform = ?, secret_ref = ? WHERE id = ?',
  );
  const selectOne = db.prepare(`SELECT ${PEER_COLUMNS} FROM peers WHERE id = ?`);
  const selectByDevice = db.prepare(`SELECT ${PEER_COLUMNS} FROM peers WHERE device_id = ?`);
  const selectByUrl = db.prepare(`SELECT ${PEER_COLUMNS} FROM peers WHERE base_url = ?`);
  const selectAll = db.prepare(
    `SELECT ${PEER_COLUMNS} FROM peers ORDER BY created_at ASC, rowid ASC`,
  );
  const deleteRow = db.prepare('DELETE FROM peers WHERE id = ?');

  return {
    create: (input) => {
      insert.run(
        input.id,
        input.label,
        input.baseUrl,
        input.deviceId,
        input.platform,
        input.secretRef,
        input.createdAt,
      );
      const row = toPeer(selectOne.get(input.id));
      if (row === undefined) throw new Error('peer insert did not persist');
      return row;
    },
    update: (id, input) => {
      updateRow.run(
        input.label,
        input.baseUrl,
        input.deviceId,
        input.platform,
        input.secretRef,
        id,
      );
      const row = toPeer(selectOne.get(id));
      if (row === undefined) throw new Error('peer update did not persist');
      return row;
    },
    list: () => selectAll.all().map((raw) => mapPeer(asRow(raw))),
    get: (id) => toPeer(selectOne.get(id)),
    byDeviceId: (deviceId) => toPeer(selectByDevice.get(deviceId)),
    byBaseUrl: (baseUrl) => toPeer(selectByUrl.get(baseUrl)),
    remove: (id) => Number(deleteRow.run(id).changes) > 0,
  };
}
