import { describe, expect, test } from 'vitest';

import { prepareSocketAuthData, SocketAuthState } from './socket';

describe('realtime socket auth failures', () => {
  test('keeps a safe local auth failure out of the server handshake', () => {
    const prepared = prepareSocketAuthData({
      error: 'REFRESH_TOKEN_INVALID',
    });

    expect(prepared.handshake).toEqual({});
    expect(prepared.failure).toMatchObject({
      message: 'REFRESH_TOKEN_INVALID',
    });
  });

  test('sanitizes an unknown local failure before propagation', () => {
    const prepared = prepareSocketAuthData({ error: 'private details' });

    expect(prepared.handshake).toEqual({});
    expect(prepared.failure).toMatchObject({
      message: 'AUTH_SESSION_TEMPORARILY_UNAVAILABLE',
    });
  });

  test('passes token auth data through unchanged', () => {
    const handshake = { token: 'safe-test-token', tokenType: 'jwt' };
    expect(prepareSocketAuthData(handshake)).toEqual({
      handshake,
      failure: undefined,
    });
  });

  test('lets every waiter observe one shared connection failure', () => {
    const state = new SocketAuthState();
    expect(state.update({ error: 'REFRESH_TOKEN_INVALID' })).toEqual({});

    expect(state.getFailure()?.message).toBe('REFRESH_TOKEN_INVALID');
    expect(state.getFailure()?.message).toBe('REFRESH_TOKEN_INVALID');
    state.clear();
    expect(state.getFailure()).toBeUndefined();
  });
});
