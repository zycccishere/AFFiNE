import type { App } from 'electron';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  showMainWindow: vi.fn(),
  addTabWithUrl: vi.fn(),
  getMainWindow: vi.fn(),
  loadUrlInActiveTab: vi.fn(),
  openUrlInHiddenWindow: vi.fn(),
}));

vi.mock('../../src/main/config', () => ({
  buildType: 'canary',
  isDev: false,
}));

vi.mock('../../src/main/logger', () => ({
  logger: { log: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/main/ui', () => ({
  uiSubjects: {
    // eslint-disable-next-line rxjs/finnish -- mirrors the production subject API
    authenticationRequest$: { next: vi.fn() },
  },
}));

vi.mock('../../src/main/windows-manager', () => ({
  showMainWindow: runtime.showMainWindow,
  addTabWithUrl: runtime.addTabWithUrl,
  getMainWindow: runtime.getMainWindow,
  loadUrlInActiveTab: runtime.loadUrlInActiveTab,
  openUrlInHiddenWindow: runtime.openUrlInHiddenWindow,
}));

import { setupDeepLink } from '../../src/main/deep-link';

const originalArgv = [...process.argv];

function fakeApp() {
  const listeners = new Map<string, (...args: any[]) => void>();
  const app = {
    setAsDefaultProtocolClient: vi.fn(),
    whenReady: vi.fn(async () => {}),
    on: vi.fn((event: string, listener: (...args: any[]) => void) => {
      listeners.set(event, listener);
      return app;
    }),
  };
  return { app: app as unknown as App, listeners };
}

beforeEach(() => {
  runtime.showMainWindow.mockReset().mockResolvedValue(undefined);
  runtime.addTabWithUrl.mockReset().mockResolvedValue(undefined);
  runtime.getMainWindow.mockReset().mockResolvedValue(undefined);
  runtime.loadUrlInActiveTab.mockReset().mockResolvedValue(undefined);
  runtime.openUrlInHiddenWindow.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  process.argv = [...originalArgv];
});

test('a ready-time deep link cannot create a renderer before startup is complete', async () => {
  process.argv = [
    'electron',
    'app',
    'affine-canary://open/workspace/workspace-id?new-tab=1',
  ];
  let releaseStartup!: () => void;
  const startupReady = new Promise<void>(resolve => {
    releaseStartup = resolve;
  });
  const { app, listeners } = fakeApp();
  setupDeepLink(app, startupReady);

  listeners.get('ready')?.();
  await Promise.resolve();
  expect(runtime.showMainWindow).not.toHaveBeenCalled();

  releaseStartup();
  await vi.waitFor(() => {
    expect(runtime.showMainWindow).toHaveBeenCalledTimes(1);
    expect(runtime.addTabWithUrl).toHaveBeenCalledTimes(1);
  });
});

test('an open-url event waits on the same startup barrier', async () => {
  let releaseStartup!: () => void;
  const startupReady = new Promise<void>(resolve => {
    releaseStartup = resolve;
  });
  const { app, listeners } = fakeApp();
  setupDeepLink(app, startupReady);
  const event = { preventDefault: vi.fn() };

  listeners.get('open-url')?.(
    event,
    'affine-canary://open/workspace/workspace-id?new-tab=1'
  );
  await Promise.resolve();
  expect(event.preventDefault).toHaveBeenCalledTimes(1);
  expect(runtime.showMainWindow).not.toHaveBeenCalled();

  releaseStartup();
  await vi.waitFor(() => {
    expect(runtime.showMainWindow).toHaveBeenCalledTimes(1);
  });
});
