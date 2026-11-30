import { z } from 'zod';
import { IdSchema } from './entities.js';

/**
 * A paired Tuffcode server. The view never carries the session credential: the
 * database keeps a reference into the OS secret store, and the token itself only
 * lives in that store and in the open socket.
 */
export const PeerSchema = z.object({
  id: IdSchema,
  label: z.string(),
  /** Origin the local server dials, for example `http://192.168.1.20:4310`. */
  url: z.string(),
  /** Stable id the peer reports for its database, verified over the socket. */
  deviceId: z.string(),
  /** Node platform string the peer reports, for example `linux`. */
  platform: z.string(),
  /** True while the peer socket is open and its device id has been confirmed. */
  connected: z.boolean(),
});
export type PeerView = z.infer<typeof PeerSchema>;
