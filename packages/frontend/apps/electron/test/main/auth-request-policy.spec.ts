import { describe, expect, test } from 'vitest';

import {
  isManagedAuthSessionProbe,
  isPrivilegedAssetsApiRequest,
  isTrustedManagedAuthRequester,
  shouldInjectManagedAuth,
} from '../../src/main/auth/request-policy';

describe('isManagedAuthSessionProbe', () => {
  test('accepts only exact HTTP(S) GET session probes', () => {
    expect(
      isManagedAuthSessionProbe(
        'https://custom.example/api/auth/session',
        'GET'
      )
    ).toBe(true);
    expect(
      isManagedAuthSessionProbe(
        'https://custom.example/api/auth/session/refresh',
        'GET'
      )
    ).toBe(false);
    expect(
      isManagedAuthSessionProbe(
        'https://custom.example/api/auth/session',
        'POST'
      )
    ).toBe(false);
    expect(isManagedAuthSessionProbe('file:///api/auth/session', 'GET')).toBe(
      false
    );
  });
});

describe('isPrivilegedAssetsApiRequest', () => {
  test('identifies only internal assets API proxy routes', () => {
    expect(isPrivilegedAssetsApiRequest('assets://./api/auth/session')).toBe(
      true
    );
    expect(isPrivilegedAssetsApiRequest('assets://another-host/graphql')).toBe(
      true
    );
    expect(isPrivilegedAssetsApiRequest('assets://./workspace/id')).toBe(false);
    expect(isPrivilegedAssetsApiRequest('https://affine.fail/graphql')).toBe(
      false
    );
    expect(isPrivilegedAssetsApiRequest('assets://local-file/api/file')).toBe(
      false
    );
  });
});

describe('shouldInjectManagedAuth', () => {
  test('injects auth into managed HTTP and WebSocket requests', () => {
    expect(
      shouldInjectManagedAuth('https://affine.fail/graphql', 'POST', true)
    ).toBe(true);
    expect(
      shouldInjectManagedAuth('wss://affine.fail/socket.io', 'GET', true)
    ).toBe(true);
  });

  test('never authenticates a CORS preflight', () => {
    expect(
      shouldInjectManagedAuth('https://affine.fail/graphql', 'OPTIONS', true)
    ).toBe(false);
  });

  test('does not recursively authenticate token refresh', () => {
    expect(
      shouldInjectManagedAuth(
        'https://affine.fail/api/auth/session/refresh',
        'POST',
        true
      )
    ).toBe(false);
  });

  test('rejects unmanaged endpoints and unsupported protocols', () => {
    expect(
      shouldInjectManagedAuth('https://example.com/graphql', 'POST', false)
    ).toBe(false);
    expect(shouldInjectManagedAuth('file:///tmp/example', 'GET', true)).toBe(
      false
    );
  });
});

describe('isTrustedManagedAuthRequester', () => {
  test('allows trusted top-level app frames', () => {
    expect(
      isTrustedManagedAuthRequester({
        webContentsId: 10,
        frame: { url: 'assets://./workspace/id', parent: null },
      })
    ).toBe(true);
    expect(
      isTrustedManagedAuthRequester({
        webContentsId: 11,
        frame: { url: 'assets://another-host/popup.html', parent: null },
      })
    ).toBe(true);
    expect(
      isTrustedManagedAuthRequester(
        {
          webContentsId: 10,
          frame: { url: 'http://localhost:8080/workspace/id', parent: null },
        },
        'http://localhost:8080'
      )
    ).toBe(true);
  });

  test('rejects sandboxed subframes, missing or unknown frames, and foreign top frames', () => {
    expect(
      isTrustedManagedAuthRequester({
        webContentsId: 10,
        frame: { url: 'about:srcdoc', parent: {} },
      })
    ).toBe(false);
    expect(
      isTrustedManagedAuthRequester({ webContentsId: 10, frame: null })
    ).toBe(false);
    expect(isTrustedManagedAuthRequester({})).toBe(false);
    expect(
      isTrustedManagedAuthRequester({
        webContentsId: 10,
        frame: { url: 'https://attacker.example', parent: null },
      })
    ).toBe(false);
    expect(
      isTrustedManagedAuthRequester({
        webContentsId: 10,
        resourceType: 'mainFrame',
        frame: { url: 'assets://./workspace/id', parent: null },
      })
    ).toBe(false);
  });
});
