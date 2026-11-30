/**
 * A store for session credentials a terminal keeps after pairing with a peer.
 * The key is a peer origin such as `http://192.168.1.20:4310`; the value is the
 * session token the peer issued. Neither side may log the value.
 */
export interface RemoteCredentialStore {
  get(origin: string): string | undefined;
  set(origin: string, token: string): void;
}
