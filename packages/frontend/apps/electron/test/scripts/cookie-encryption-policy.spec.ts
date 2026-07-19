import { describe, expect, test } from 'vitest';

import {
  assertCookieEncryptionFuseState,
  cookieEncryptionEnabled,
  expectedCookieEncryptionFuseState,
  signatureIndependentMacStorageEnabled,
} from '../../scripts/cookie-encryption-policy.ts';

describe('cookie encryption packaging policy', () => {
  test.each([
    ['darwin', undefined, false, true],
    ['darwin', '', false, true],
    ['darwin', 'false', false, true],
    ['darwin', '0', false, true],
    ['darwin', 'true', true, false],
    ['darwin', ' TRUE ', true, false],
    ['darwin', '1', true, false],
    ['win32', 'true', false, true],
    ['linux', '1', false, true],
  ])(
    '%s with AFFINE_LOCAL_AUTH_STORAGE=%s selects the expected policy',
    (platform, value, localStorage, cookieEncryption) => {
      const environment = {
        AFFINE_LOCAL_AUTH_STORAGE: value,
      } as NodeJS.ProcessEnv;
      expect(signatureIndependentMacStorageEnabled(platform, environment)).toBe(
        localStorage
      );
      expect(cookieEncryptionEnabled(platform, environment)).toBe(
        cookieEncryption
      );
    }
  );

  test.each([
    ['darwin', 'true', '0'],
    ['darwin', undefined, '1'],
    ['win32', 'true', '1'],
  ])('accepts the expected %s fuse state', (platform, value, expected) => {
    const environment = {
      AFFINE_LOCAL_AUTH_STORAGE: value,
    } as NodeJS.ProcessEnv;
    const expectedState = expected.charCodeAt(0);
    expect(expectedCookieEncryptionFuseState(platform, environment)).toBe(
      expectedState
    );
    expect(() =>
      assertCookieEncryptionFuseState(expectedState, platform, environment)
    ).not.toThrow();
    expect(() =>
      assertCookieEncryptionFuseState(
        (expected === '1' ? '0' : '1').charCodeAt(0),
        platform,
        environment
      )
    ).toThrow('Cookie encryption fuse does not match');
  });
});
