import { beforeEach, expect, test, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  defaultRemove: vi.fn(),
  getValidAccessTokenForSocket: vi.fn(),
  transportRemove: vi.fn(),
  revokeAuthSession: vi.fn(),
}));

vi.mock('electron', () => ({
  session: {
    defaultSession: {
      cookies: { remove: runtime.defaultRemove },
    },
  },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn() },
}));

vi.mock('../../src/main/auth/auth-session', () => ({
  clearAuthSession: vi.fn(),
  getInstallationId: vi.fn(),
  getValidAccessTokenForSocket: runtime.getValidAccessTokenForSocket,
  revokeAuthSession: runtime.revokeAuthSession,
  setAuthSession: vi.fn(),
}));

vi.mock('../../src/main/auth/transport', () => ({
  authFetch: vi.fn(),
  getAuthTransportSession: () => ({
    cookies: { remove: runtime.transportRemove },
  }),
}));

import { authHandlers } from '../../src/main/auth/handlers';

const authCookieNames = [
  'affine_session',
  'affine_user_id',
  'affine_csrf_token',
];

beforeEach(() => {
  runtime.defaultRemove.mockReset().mockResolvedValue(undefined);
  runtime.getValidAccessTokenForSocket
    .mockReset()
    .mockResolvedValue({ token: null });
  runtime.transportRemove.mockReset().mockResolvedValue(undefined);
  runtime.revokeAuthSession.mockReset().mockResolvedValue(undefined);
});

test('sign-out clears auth cookies from both sessions', async () => {
  const endpoint = 'https://app.affine.pro';

  await authHandlers.signOut(undefined, endpoint);

  expect(runtime.revokeAuthSession).toHaveBeenCalledWith(endpoint);
  for (const name of authCookieNames) {
    expect(runtime.defaultRemove).toHaveBeenCalledWith(endpoint, name);
    expect(runtime.transportRemove).toHaveBeenCalledWith(endpoint, name);
  }
});

test('sign-out clears both cookie jars even when token revocation fails', async () => {
  const endpoint = 'https://self-hosted.example';
  const error = new Error('revoke failed');
  runtime.revokeAuthSession.mockRejectedValueOnce(error);

  await expect(authHandlers.signOut(undefined, endpoint)).rejects.toBe(error);
  expect(runtime.defaultRemove).toHaveBeenCalledTimes(authCookieNames.length);
  expect(runtime.transportRemove).toHaveBeenCalledTimes(authCookieNames.length);
});

test('returns a sanitized transient code when access-token refresh fails', async () => {
  runtime.getValidAccessTokenForSocket.mockResolvedValueOnce({
    error: 'AUTH_SESSION_TEMPORARILY_UNAVAILABLE',
  });

  await expect(
    authHandlers.getValidAccessToken(undefined, 'https://app.affine.pro')
  ).resolves.toEqual({ error: 'AUTH_SESSION_TEMPORARILY_UNAVAILABLE' });
});

test('preserves a safe terminal code for realtime reauthentication', async () => {
  runtime.getValidAccessTokenForSocket.mockResolvedValueOnce({
    error: 'REFRESH_TOKEN_INVALID',
  });

  await expect(
    authHandlers.getValidAccessToken(undefined, 'https://app.affine.pro')
  ).resolves.toEqual({ error: 'REFRESH_TOKEN_INVALID' });
});
