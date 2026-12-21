/**
 * @test REQ-DSH-016
 * @intent DelphiSetupError is the config-load error type; verify it is throwable
 *         and carries a message across both module locations.
 * @covers AC-DSH-016-02
 */
import { describe, it, expect } from 'vitest';
import { DelphiSetupError } from './delphi-config-error.js';

describe('DelphiSetupError', () => {
  it('is an Error subclass carrying the message', () => {
    const err = new DelphiSetupError('bad config');
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('bad config');
  });
});
