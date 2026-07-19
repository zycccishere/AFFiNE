import { beforeEach, describe, expect, test, vi } from 'vitest';

type BeforeSendHeadersDetails = {
  url: string;
  method: string;
  requestHeaders: Record<string, string>;
  webContentsId?: number;
  resourceType?: string;
  frame?: { url: string; parent: unknown | null } | null;
};

type BeforeRequestDetails = Omit<BeforeSendHeadersDetails, 'requestHeaders'>;

const runtime = vi.hoisted(() => ({
  beforeRequest: undefined as
    | ((
        details: BeforeRequestDetails,
        callback: (result: { cancel: boolean }) => void
      ) => void)
    | undefined,
  beforeSendHeaders: undefined as
    | ((
        details: BeforeSendHeadersDetails,
        callback: (result: {
          cancel: boolean;
          requestHeaders: Record<string, string>;
        }) => void
      ) => void)
    | undefined,
  managedOrigins: new Set<string>(),
  protocolHandle: vi.fn(),
  onHeadersReceived: vi.fn(),
  onBeforeRequest: vi.fn(),
  onBeforeSendHeaders: vi.fn(),
  getAccessTokenForUrl: vi.fn(),
  registerManagedAuthEndpoint: vi.fn(),
  registerPersistedManagedAuthEndpoints: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => `/test/${name}`,
  },
  net: { fetch: vi.fn() },
  protocol: { handle: runtime.protocolHandle },
  session: {
    defaultSession: {
      webRequest: {
        onBeforeRequest: runtime.onBeforeRequest,
        onHeadersReceived: runtime.onHeadersReceived,
        onBeforeSendHeaders: runtime.onBeforeSendHeaders,
      },
    },
  },
}));

vi.mock('../../src/main/config', () => ({
  buildType: 'canary',
  isDev: false,
}));

vi.mock('../../src/main/logger', () => ({
  logger: { error: vi.fn() },
}));

vi.mock('../../src/main/auth/auth-session', () => ({
  executeAuthSessionRequest: vi.fn(),
  getAccessTokenForUrl: runtime.getAccessTokenForUrl,
  isManagedAuthEndpoint: (url: string) => {
    const parsed = new URL(url);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    return runtime.managedOrigins.has(parsed.origin);
  },
  registerManagedAuthEndpoint: runtime.registerManagedAuthEndpoint,
  registerPersistedManagedAuthEndpoints:
    runtime.registerPersistedManagedAuthEndpoints,
}));

import { registerProtocol } from '../../src/main/protocol';

async function dispatch(details: BeforeSendHeadersDetails) {
  if (!runtime.beforeSendHeaders) throw new Error('Handler is not registered');
  return await new Promise<{
    cancel: boolean;
    requestHeaders: Record<string, string>;
  }>(resolve => runtime.beforeSendHeaders?.(details, resolve));
}

async function dispatchBeforeRequest(details: BeforeRequestDetails) {
  if (!runtime.beforeRequest) throw new Error('Handler is not registered');
  return await new Promise<{ cancel: boolean }>(resolve =>
    runtime.beforeRequest?.(details, resolve)
  );
}

beforeEach(() => {
  runtime.beforeRequest = undefined;
  runtime.beforeSendHeaders = undefined;
  runtime.managedOrigins.clear();
  runtime.protocolHandle.mockReset();
  runtime.onHeadersReceived.mockReset();
  runtime.onBeforeRequest.mockReset();
  runtime.onBeforeSendHeaders.mockReset();
  runtime.getAccessTokenForUrl.mockReset();
  runtime.registerManagedAuthEndpoint.mockReset();
  runtime.registerPersistedManagedAuthEndpoints.mockReset();

  runtime.registerManagedAuthEndpoint.mockImplementation((endpoint: string) => {
    runtime.managedOrigins.add(new URL(endpoint).origin);
    return true;
  });
  runtime.registerPersistedManagedAuthEndpoints.mockImplementation(async () => {
    runtime.managedOrigins.add('https://custom.example');
    return 1;
  });
  runtime.getAccessTokenForUrl.mockImplementation(async (url: string) =>
    new URL(url).hostname === 'custom.example'
      ? 'custom-token'
      : 'built-in-token'
  );
  runtime.onBeforeSendHeaders.mockImplementation(
    (handler: typeof runtime.beforeSendHeaders) => {
      runtime.beforeSendHeaders = handler;
    }
  );
  runtime.onBeforeRequest.mockImplementation(
    (handler: typeof runtime.beforeRequest) => {
      runtime.beforeRequest = handler;
    }
  );
});

describe('protocol managed auth startup', () => {
  test('installs the request hook only after built-in and persisted origins are registered', async () => {
    let finishDiscovery!: () => void;
    runtime.registerPersistedManagedAuthEndpoints.mockImplementation(
      () =>
        new Promise<number>(resolve => {
          finishDiscovery = () => {
            runtime.managedOrigins.add('https://custom.example');
            resolve(1);
          };
        })
    );

    const registration = registerProtocol();
    expect(runtime.registerManagedAuthEndpoint).toHaveBeenCalledWith(
      'https://affine.fail'
    );
    expect(runtime.onBeforeSendHeaders).not.toHaveBeenCalled();

    finishDiscovery();
    await registration;
    expect(runtime.onBeforeSendHeaders).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['built-in', 'https://affine.fail/api/auth/session', 'built-in-token'],
    ['custom', 'https://custom.example/api/auth/session', 'custom-token'],
  ])(
    'injects the recovered token into the first %s request',
    async (_, url, token) => {
      await registerProtocol();
      const result = await dispatch({
        url,
        method: 'GET',
        requestHeaders: { Authorization: 'renderer-value' },
        webContentsId: 10,
        frame: { url: 'assets://./workspace/id', parent: null },
      });

      expect(result.cancel).toBe(false);
      expect(result.requestHeaders.Authorization).toBe(`Bearer ${token}`);
      expect(runtime.getAccessTokenForUrl).toHaveBeenCalledWith(url, 120_000);
    }
  );

  test('lazily recovers a custom origin from its trusted session probe when startup discovery missed it', async () => {
    runtime.registerPersistedManagedAuthEndpoints.mockResolvedValue(0);
    await registerProtocol();
    const url = 'https://late-custom.example/api/auth/session';
    runtime.getAccessTokenForUrl.mockResolvedValueOnce('late-custom-token');

    const result = await dispatch({
      url,
      method: 'GET',
      requestHeaders: {},
      webContentsId: 10,
      frame: { url: 'assets://./workspace/id', parent: null },
    });

    expect(runtime.registerManagedAuthEndpoint).toHaveBeenCalledWith(
      'https://late-custom.example'
    );
    expect(result.cancel).toBe(false);
    expect(result.requestHeaders.Authorization).toBe(
      'Bearer late-custom-token'
    );
  });

  test('does not lazily trust a custom session probe from an unknown frame', async () => {
    runtime.registerPersistedManagedAuthEndpoints.mockResolvedValue(0);
    await registerProtocol();
    runtime.registerManagedAuthEndpoint.mockClear();

    const result = await dispatch({
      url: 'https://late-custom.example/api/auth/session',
      method: 'GET',
      requestHeaders: {},
    });

    expect(runtime.registerManagedAuthEndpoint).not.toHaveBeenCalled();
    expect(result.cancel).toBe(false);
    expect(result.requestHeaders.Authorization).toBeUndefined();
  });

  test.each([
    [
      'third-party',
      'https://lookalike-affine.fail.example/api/auth/session',
      'GET',
    ],
    ['preflight', 'https://affine.fail/api/auth/session', 'OPTIONS'],
    ['refresh', 'https://affine.fail/api/auth/session/refresh', 'POST'],
  ])(
    'does not inject a native token into a %s request',
    async (_, url, method) => {
      await registerProtocol();
      const result = await dispatch({
        url,
        method,
        requestHeaders: {},
      });

      expect(result.cancel).toBe(false);
      expect(result.requestHeaders.Authorization).toBeUndefined();
      expect(runtime.getAccessTokenForUrl).not.toHaveBeenCalled();
    }
  );

  test('does not turn a sandboxed subframe into an authenticated deputy', async () => {
    await registerProtocol();
    const result = await dispatch({
      url: 'https://affine.fail/api/workspaces/delete',
      method: 'POST',
      requestHeaders: {},
      webContentsId: 10,
      frame: { url: 'about:srcdoc', parent: {} },
    });

    expect(result.cancel).toBe(false);
    expect(result.requestHeaders.Authorization).toBeUndefined();
    expect(runtime.getAccessTokenForUrl).not.toHaveBeenCalled();
  });

  test('fails closed when request frame metadata has disappeared', async () => {
    await registerProtocol();
    const result = await dispatch({
      url: 'https://affine.fail/api/workspaces/delete',
      method: 'POST',
      requestHeaders: {},
    });

    expect(result.cancel).toBe(false);
    expect(result.requestHeaders.Authorization).toBeUndefined();
    expect(runtime.getAccessTokenForUrl).not.toHaveBeenCalled();
  });

  test('does not strip an explicitly authorized main-process proxy request', async () => {
    await registerProtocol();
    const result = await dispatch({
      url: 'https://affine.fail/graphql',
      method: 'POST',
      requestHeaders: { Authorization: 'Bearer explicit-proxy-token' },
    });

    expect(result.cancel).toBe(false);
    expect(result.requestHeaders.Authorization).toBe(
      'Bearer explicit-proxy-token'
    );
    expect(runtime.getAccessTokenForUrl).not.toHaveBeenCalled();
  });

  test('allows only a trusted top-level app frame to enter the authenticated assets API proxy', async () => {
    await registerProtocol();

    await expect(
      dispatchBeforeRequest({
        url: 'assets://./graphql',
        method: 'POST',
        webContentsId: 10,
        frame: { url: 'assets://./workspace/id', parent: null },
      })
    ).resolves.toEqual({ cancel: false });
    await expect(
      dispatchBeforeRequest({
        url: 'assets://./api/workspaces/delete',
        method: 'POST',
        webContentsId: 10,
        frame: { url: 'about:srcdoc', parent: {} },
      })
    ).resolves.toEqual({ cancel: true });
    await expect(
      dispatchBeforeRequest({
        url: 'assets://./api/workspaces/delete',
        method: 'GET',
        resourceType: 'mainFrame',
        webContentsId: 10,
        frame: { url: 'assets://./workspace/id', parent: null },
      })
    ).resolves.toEqual({ cancel: true });
    await expect(
      dispatchBeforeRequest({
        url: 'assets://./api/workspaces/delete',
        method: 'POST',
      })
    ).resolves.toEqual({ cancel: true });
    await expect(
      dispatchBeforeRequest({
        url: 'assets://./workspace/id',
        method: 'GET',
      })
    ).resolves.toEqual({ cancel: false });
  });
});
