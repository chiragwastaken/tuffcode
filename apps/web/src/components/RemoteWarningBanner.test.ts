import { describe, expect, it } from 'vitest';
import {
  INITIAL_REMOTE_WARNING_STATE,
  reduceRemoteWarning,
  type RemoteWarningState,
} from './RemoteWarningBanner';

function withWarning(code: string, message: string): RemoteWarningState {
  return reduceRemoteWarning(INITIAL_REMOTE_WARNING_STATE, {
    type: 'warning',
    payload: { code, message },
  });
}

describe('remote warning reducer', () => {
  it('keeps a bind failure with its address, port and errno', () => {
    const state = withWarning(
      'remote-bind-failed',
      'Remote access could not listen on 0.0.0.0:4310 (EADDRINUSE). The desktop stays on loopback.',
    );
    expect(state.warning?.code).toBe('remote-bind-failed');
    expect(state.warning?.message).toContain('0.0.0.0');
    expect(state.warning?.message).toContain('4310');
    expect(state.warning?.message).toContain('EADDRINUSE');
    expect(state.dismissed).toBe(false);
  });

  it('keeps a reconfigure failure with its address, port and errno', () => {
    const state = withWarning(
      'remote-reconfigure-failed',
      'Remote access could not be reconfigured for 192.168.1.20:4310 (EACCES). Permission denied.',
    );
    expect(state.warning?.code).toBe('remote-reconfigure-failed');
    expect(state.warning?.message).toContain('192.168.1.20');
    expect(state.warning?.message).toContain('4310');
    expect(state.warning?.message).toContain('EACCES');
  });

  it('shows a dismissed warning again when a later failure arrives', () => {
    const first = withWarning(
      'remote-bind-failed',
      'Remote access could not listen on 0.0.0.0:4310 (EADDRINUSE).',
    );
    const dismissed = reduceRemoteWarning(first, { type: 'dismiss' });
    expect(dismissed.dismissed).toBe(true);
    expect(dismissed.warning).toEqual(first.warning);

    const again = reduceRemoteWarning(dismissed, {
      type: 'warning',
      payload: {
        code: 'remote-reconfigure-failed',
        message: 'Remote access could not be reconfigured for 0.0.0.0:4311 (EADDRNOTAVAIL).',
      },
    });
    expect(again.dismissed).toBe(false);
    expect(again.warning?.code).toBe('remote-reconfigure-failed');
    expect(again.warning?.id).not.toBe(first.warning?.id);
  });

  it('keeps the firewall hint as an informational remote warning', () => {
    const state = withWarning(
      'remote-firewall-hint',
      'Remote access is listening on 0.0.0.0:4310, but box.ts.net is not an address of this machine.',
    );
    expect(state.warning?.code).toBe('remote-firewall-hint');
    expect(state.dismissed).toBe(false);
  });

  it('ignores warning codes owned by other features', () => {
    const state = withWarning('commands', 'Skipped a command file with bad frontmatter.');
    expect(state).toBe(INITIAL_REMOTE_WARNING_STATE);
  });
});
