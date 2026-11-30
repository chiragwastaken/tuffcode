import {
  BootstrapHttpError,
  isBootstrapUnauthorized,
  readBridge,
  resolveBootstrap,
  type BootstrapSources,
  type ResolvedBootstrap,
} from './bootstrap';

/** What the shell should render before any RPC client exists. */
export type BootOutcome =
  | { kind: 'ready'; resolved: ResolvedBootstrap }
  | { kind: 'pair' }
  | { kind: 'fatal'; title: string; detail: string };

const SERVER_BRIDGE_FAILURE = 'Could not start the Tuffcode server bridge';
const PAIRING_INCOMPLETE = 'Pairing did not complete';

export interface BootSources extends BootstrapSources {
  /** True after a claim returned success, so a still-missing session is not a loop. */
  alreadyClaimed?: boolean;
}

/**
 * A served page is the only page without the Electron preload. When it also has no
 * session cookie, `/bootstrap` answers 401, which is the server saying this remote peer
 * still has to pair. Every other failure stays a fatal screen so a server error is not
 * mistaken for a missing pairing, and a page with a preload never asks for a code.
 */
export async function resolveBootOutcome(sources: BootSources = {}): Promise<BootOutcome> {
  const bridge = sources.bridge ?? readBridge();
  try {
    const resolved = await resolveBootstrap(sources);
    return { kind: 'ready', resolved };
  } catch (error) {
    if (error instanceof BootstrapHttpError && error.code === 'session-auth-unsupported') {
      return {
        kind: 'fatal',
        title: SERVER_BRIDGE_FAILURE,
        detail:
          'This address serves the desktop app, which does not accept browser sessions. Open the pairing link from Tuffcode desktop, or use the remote access address.',
      };
    }
    if (isBootstrapUnauthorized(error) && bridge === undefined) {
      if (sources.alreadyClaimed === true) {
        return {
          kind: 'fatal',
          title: PAIRING_INCOMPLETE,
          detail:
            'The code was accepted but this address still has no session. Allow cookies for this site, then create a new pairing code on the desktop.',
        };
      }
      return { kind: 'pair' };
    }
    return {
      kind: 'fatal',
      title: SERVER_BRIDGE_FAILURE,
      detail:
        error instanceof Error
          ? error.message
          : 'Open the pairing link from Tuffcode desktop, or run the desktop app.',
    };
  }
}
