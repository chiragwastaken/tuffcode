import { describe, expect, it } from 'vitest';
import { isRemoteMethodAllowed } from './remote-policy.js';

describe('remote usage access', () => {
  it('lets a paired device read usage but not write it', () => {
    expect(isRemoteMethodAllowed('usage.get')).toBe(true);
    expect(isRemoteMethodAllowed('usage.set')).toBe(false);
    expect(isRemoteMethodAllowed('git.commit')).toBe(false);
  });
});
