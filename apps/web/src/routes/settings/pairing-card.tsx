import type { PairCreateResult } from '@tuffcode/contracts';
import { Button } from '@tuffcode/ui';
import { formatPairingCountdown, livePairing, pairingQr, pairingRemainingMs } from './pairing-view';

/** Minimum rendered size of one module. The card grows instead of the symbol shrinking. */
const MODULE_PX = 4;

export interface PairingCardProps {
  pairing: PairCreateResult | null;
  /** Clock in milliseconds, ticked by the section once per second while a code is live. */
  now: number;
  busy: boolean;
  /** Milliseconds until the server limiter accepts another code; zero when it will. */
  refreshWaitMs: number;
  onRefresh: () => void;
}

/**
 * The live pairing code, its QR, and its remaining lifetime. Returns nothing once
 * `expiresAt` has passed, so a dead code is gone from the DOM instead of greyed out.
 */
export function PairingCard({ pairing, now, busy, refreshWaitMs, onRefresh }: PairingCardProps) {
  const live = livePairing(pairing, now);
  if (live === null) return null;
  const qr = pairingQr(live.url);
  const qrPixels = qr === null ? 0 : qr.size * MODULE_PX;
  const remaining = pairingRemainingMs(live.expiresAt, now);
  const refreshSeconds = Math.ceil(refreshWaitMs / 1_000);

  return (
    <div className="flex flex-col gap-3 rounded-md bg-muted/40 p-3 text-xs leading-5 sm:flex-row sm:items-start">
      {qr === null ? null : (
        <div className="max-w-full shrink-0 self-center overflow-x-auto rounded-md bg-white p-2">
          <svg
            width={qrPixels}
            height={qrPixels}
            viewBox={`0 0 ${qr.size} ${qr.size}`}
            role="img"
            aria-label="Pairing QR code"
            shapeRendering="crispEdges"
          >
            <rect width={qr.size} height={qr.size} fill="#ffffff" />
            <path d={qr.path} fill="#000000" />
          </svg>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-muted-foreground">
          {qr === null
            ? 'This address is too long to show as a QR code. Use Copy link instead.'
            : 'Point the phone camera at the code, or open the link below.'}
        </span>
        <span className="font-mono text-sm tracking-widest text-foreground">{live.code}</span>
        <span className="break-all text-muted-foreground">{live.url}</span>
        <span data-testid="pairing-countdown" className="text-muted-foreground">
          Expires in {formatPairingCountdown(remaining)}. The code works once.
        </span>
        <div className="flex flex-wrap gap-2 pt-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || refreshWaitMs > 0}
            onClick={onRefresh}
          >
            {refreshWaitMs > 0 ? `Refresh in ${refreshSeconds}s` : 'Refresh'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void navigator.clipboard?.writeText(live.url)}
          >
            Copy link
          </Button>
        </div>
      </div>
    </div>
  );
}
