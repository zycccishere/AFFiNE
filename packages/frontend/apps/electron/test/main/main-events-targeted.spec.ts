import { EventEmitter } from 'node:events';

import { expect, test, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  activeWebContentsId: 0,
  subscribe: undefined as
    | ((
        event: Electron.IpcMainEvent,
        action: 'subscribe' | 'unsubscribe',
        channel: string
      ) => void)
    | undefined,
  emitLocalAI: undefined as
    | ((target: Electron.WebContents, event: unknown) => void)
    | undefined,
  emitAuthentication: undefined as ((request: unknown) => void) | undefined,
}));

vi.mock('electron', () => ({
  ipcMain: {
    on: vi.fn((_channel, listener) => {
      harness.subscribe = listener;
    }),
    removeListener: vi.fn(),
  },
  powerMonitor: { isOnBatteryPower: vi.fn(() => false) },
  webContents: { fromId: vi.fn(() => null) },
}));

vi.mock('../../src/main/application-menu', () => ({
  applicationMenuEvents: {},
}));
vi.mock('../../src/main/cleanup', () => ({ beforeAppQuit: vi.fn() }));
vi.mock('../../src/main/local-ai', () => ({
  localAIEvents: {
    onEvent: {
      delivery: 'targeted',
      register: vi.fn(
        (emit: (target: Electron.WebContents, event: unknown) => void) => {
          harness.emitLocalAI = emit;
          return vi.fn();
        }
      ),
    },
  },
}));
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn() },
}));
vi.mock('../../src/main/power', () => ({ powerEvents: {} }));
vi.mock('../../src/main/recording', () => ({ recordingEvents: {} }));
vi.mock('../../src/main/security-restrictions', () => ({
  checkSource: vi.fn(() => true),
}));
vi.mock('../../src/main/shared-storage', () => ({ sharedStorageEvents: {} }));
vi.mock('../../src/main/ui/events', () => ({
  uiEvents: {
    onAuthenticationRequest: vi.fn((emit: (request: unknown) => void) => {
      harness.emitAuthentication = emit;
      return vi.fn();
    }),
  },
}));
vi.mock('../../src/main/updater/event', () => ({ updaterEvents: {} }));
vi.mock('../../src/main/windows-manager/popup', () => ({ popupEvents: {} }));
vi.mock('../../src/main/windows-manager/tab-views', () => ({
  isActiveTab: (contents: Electron.WebContents) =>
    contents.id === harness.activeWebContentsId,
}));

import { registerEvents } from '../../src/main/events';

class FakeWebContents extends EventEmitter {
  destroyed = false;
  readonly send = vi.fn();

  constructor(readonly id: number) {
    super();
  }

  isDestroyed() {
    return this.destroyed;
  }
}

function asWebContents(value: FakeWebContents) {
  return value as unknown as Electron.WebContents;
}

test('targeted main events never enter the subscribed-window broadcast path', () => {
  const owner = new FakeWebContents(1);
  const otherSubscribedWindow = new FakeWebContents(2);
  registerEvents();

  harness.subscribe?.(
    { sender: asWebContents(owner) } as Electron.IpcMainEvent,
    'subscribe',
    'localAI:onEvent'
  );
  harness.subscribe?.(
    { sender: asWebContents(otherSubscribedWindow) } as Electron.IpcMainEvent,
    'subscribe',
    'localAI:onEvent'
  );

  const privateEvent = {
    type: 'text-delta',
    requestId: 'private-request',
    sequence: 1,
    textDelta: 'secret model output',
  };
  harness.emitLocalAI?.(asWebContents(owner), privateEvent);

  expect(owner.send).toHaveBeenCalledWith(
    'affine-ipc-event',
    'localAI:onEvent',
    privateEvent
  );
  expect(otherSubscribedWindow.send).not.toHaveBeenCalled();
});

test('a cold-start authentication request is delivered once after the renderer subscribes', () => {
  const shell = new FakeWebContents(10);
  const activeApp = new FakeWebContents(11);
  const laterView = new FakeWebContents(12);
  harness.activeWebContentsId = activeApp.id;
  registerEvents();

  const request = {
    method: 'oauth',
    payload: { code: 'one-shot' },
  };
  harness.subscribe?.(
    { sender: asWebContents(shell) } as Electron.IpcMainEvent,
    'subscribe',
    'ui:onAuthenticationRequest'
  );
  harness.emitAuthentication?.(request);
  expect(shell.send).not.toHaveBeenCalled();

  harness.subscribe?.(
    { sender: asWebContents(activeApp) } as Electron.IpcMainEvent,
    'subscribe',
    'ui:onAuthenticationRequest'
  );
  expect(activeApp.send).toHaveBeenCalledWith(
    'affine-ipc-event',
    'ui:onAuthenticationRequest',
    request
  );

  harness.subscribe?.(
    { sender: asWebContents(laterView) } as Electron.IpcMainEvent,
    'subscribe',
    'ui:onAuthenticationRequest'
  );
  expect(laterView.send).not.toHaveBeenCalled();
});
