/**
 * @test REQ-DSH-016
 * @intent DelphiSetupError is the config-load error type; verify it is throwable
 *         and carries a message across both module locations.
 * @covers AC-DSH-016-02
 */
import { describe, it, expect } from 'vitest';
import { DelphiConfigError, DelphiSetupError } from './delphi-config-error.js';

describe('DelphiSetupError', () => {
  it('is an Error subclass carrying the message', () => {
    const err = new DelphiSetupError('bad config');
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('bad config');
  });

  it('DelphiConfigError is a DelphiSetupError so callers use one handler', () => {
    const err = new DelphiConfigError('bad seats');
    expect(err).toBeInstanceOf(DelphiSetupError);
    expect(err.message).toBe('bad seats');
  });
});
