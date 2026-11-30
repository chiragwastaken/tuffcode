import { Button, Input } from '@tuffcode/ui';
import { useState, type FormEvent } from 'react';
import { PairingError, pairFromCode } from '../../pairing';

export interface PairingScreenProps {
  /** Called after the claim set the session cookie and cleared `/pair` from the URL. */
  onPaired: () => void;
}

/**
 * The served shell's first screen when no session exists. A phone that cannot scan the
 * QR or open the link can still type the eight characters the desktop shows; the claim
 * endpoint, its origin check and its rate limit stay the only gate.
 */
export function PairingScreen({ onPaired }: PairingScreenProps) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await pairFromCode(code);
      onPaired();
    } catch (failure) {
      setError(
        failure instanceof PairingError
          ? failure.message
          : 'The pairing code was not accepted. Create a new code on the desktop and try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6">
      <form
        onSubmit={(event) => void submit(event)}
        className="w-full max-w-sm rounded-lg border border-border bg-card p-6"
      >
        <h1 className="text-base font-semibold text-foreground">Pair this device</h1>
        <p className="mt-2 text-xs leading-5 text-muted-foreground">
          Enter the eight character code shown in Tuffcode on the desktop. It expires five minutes
          after it is created and works once.
        </p>
        <label htmlFor="pairing-code" className="mt-4 block text-xs font-medium text-foreground">
          Pairing code
        </label>
        <Input
          id="pairing-code"
          data-testid="pairing-code-input"
          className="mt-1 font-mono tracking-widest"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          placeholder="ABCD2345"
          autoComplete="one-time-code"
          autoCapitalize="characters"
          spellCheck={false}
          autoFocus
        />
        {error === null ? null : (
          <p role="alert" data-testid="pairing-error" className="mt-2 text-xs leading-5 text-error">
            {error}
          </p>
        )}
        <Button
          type="submit"
          variant="primary"
          className="mt-4 w-full"
          data-testid="pairing-submit"
          disabled={busy || code.trim().length === 0}
        >
          {busy ? 'Pairing...' : 'Pair device'}
        </Button>
        <p className="mt-3 text-xs leading-5 text-muted-foreground">
          No code? Create a new pairing link in Settings &gt; Remote access on the desktop.
        </p>
      </form>
    </div>
  );
}
