import { ipcMain, powerMonitor, webContents } from 'electron';

import {
  AFFINE_EVENT_CHANNEL_NAME,
  AFFINE_EVENT_SUBSCRIBE_CHANNEL_NAME,
} from '../shared/type';
import { applicationMenuEvents } from './application-menu';
import { beforeAppQuit } from './cleanup';
import { localAIEvents } from './local-ai';
import { logger } from './logger';
import { powerEvents } from './power';
import { recordingEvents } from './recording';
import { checkSource } from './security-restrictions';
import { sharedStorageEvents } from './shared-storage';
import { isTargetedMainEventRegister } from './type';
import { uiEvents } from './ui/events';
import { updaterEvents } from './updater/event';
import { popupEvents } from './windows-manager/popup';
import { isActiveTab } from './windows-manager/tab-views';

export const allEvents = {
  applicationMenu: applicationMenuEvents,
  updater: updaterEvents,
  ui: uiEvents,
  sharedStorage: sharedStorageEvents,
  recording: recordingEvents,
  popup: popupEvents,
  power: powerEvents,
  localAI: localAIEvents,
};

const subscriptions = new Map<number, Set<string>>();
const AUTHENTICATION_EVENT_CHANNEL = 'ui:onAuthenticationRequest';
let pendingAuthenticationEvent: unknown[] | undefined;

function flushPendingAuthenticationEvent() {
  if (!pendingAuthenticationEvent) return false;
  const target = getTargetContents(AUTHENTICATION_EVENT_CHANNEL).find(wc =>
    isActiveTab(wc)
  );
  if (!target) return false;
  const pending = pendingAuthenticationEvent;
  pendingAuthenticationEvent = undefined;
  sendTargetedEvent(target, AUTHENTICATION_EVENT_CHANNEL, pending);
  return true;
}

function getTargetContents(channel: string) {
  const targets: Electron.WebContents[] = [];
  subscriptions.forEach((channels, id) => {
    if (!channels.has(channel)) return;
    const wc = webContents.fromId(id);
    if (wc && !wc.isDestroyed()) {
      targets.push(wc);
    }
  });
  return targets;
}

function addSubscription(sender: Electron.WebContents, channel: string) {
  const id = sender.id;
  const set = subscriptions.get(id) ?? new Set<string>();
  set.add(channel);
  if (!subscriptions.has(id)) {
    sender.once('destroyed', () => {
      subscriptions.delete(id);
    });
  }
  subscriptions.set(id, set);
}

function removeSubscription(sender: Electron.WebContents, channel: string) {
  const id = sender.id;
  const set = subscriptions.get(id);
  if (!set) return;
  set.delete(channel);
  if (set.size === 0) {
    subscriptions.delete(id);
  } else {
    subscriptions.set(id, set);
  }
}

function logEvent(channel: string, args: unknown[]) {
  logger.debug(
    '[ipc-event]',
    channel,
    args.filter(
      a => a !== undefined && typeof a !== 'function' && typeof a !== 'object'
    )
  );
}

function sendTargetedEvent(
  target: Electron.WebContents,
  channel: string,
  args: unknown[]
) {
  if (target.isDestroyed()) return;
  if (!subscriptions.get(target.id)?.has(channel)) return;
  logEvent(channel, args);
  target.send(AFFINE_EVENT_CHANNEL_NAME, channel, ...args);
}

export function registerEvents() {
  const unsubs: (() => void)[] = [];

  const onSubscribe = (
    event: Electron.IpcMainEvent,
    action: 'subscribe' | 'unsubscribe',
    channel: string
  ) => {
    if (!checkSource(event) || typeof channel !== 'string') return;
    if (action === 'subscribe') {
      addSubscription(event.sender, channel);
      if (
        channel === AUTHENTICATION_EVENT_CHANNEL &&
        pendingAuthenticationEvent &&
        isActiveTab(event.sender)
      ) {
        // A cold-start auth deep link can arrive after BrowserWindow creation
        // but before the app renderer has installed its IPC subscription. Keep
        // exactly the latest one-shot request and hand it to the first trusted
        // subscriber instead of silently dropping the login callback.
        const pending = pendingAuthenticationEvent;
        pendingAuthenticationEvent = undefined;
        sendTargetedEvent(event.sender, channel, pending);
      }
      if (channel === 'power:power-source') {
        event.sender.send(
          AFFINE_EVENT_CHANNEL_NAME,
          channel,
          powerMonitor.isOnBatteryPower()
        );
      }
    } else {
      removeSubscription(event.sender, channel);
    }
  };

  ipcMain.on(AFFINE_EVENT_SUBSCRIBE_CHANNEL_NAME, onSubscribe);
  unsubs.push(() =>
    ipcMain.removeListener(AFFINE_EVENT_SUBSCRIBE_CHANNEL_NAME, onSubscribe)
  );
  // register events
  for (const [namespace, namespaceEvents] of Object.entries(allEvents)) {
    for (const [key, eventRegister] of Object.entries(namespaceEvents)) {
      const chan = `${namespace}:${key}`;
      const unsubscribe = isTargetedMainEventRegister(eventRegister)
        ? eventRegister.register((target, ...args) => {
            sendTargetedEvent(target, chan, args);
          })
        : eventRegister((...args: any[]) => {
            logEvent(chan, args);
            const targets = getTargetContents(chan);
            if (chan === AUTHENTICATION_EVENT_CHANNEL) {
              const activeTarget = targets.find(wc => isActiveTab(wc));
              if (!activeTarget) {
                pendingAuthenticationEvent = args;
                return;
              }
              pendingAuthenticationEvent = undefined;
              sendTargetedEvent(activeTarget, chan, args);
            } else {
              targets.forEach(wc => {
                if (!wc.isDestroyed()) {
                  wc.send(AFFINE_EVENT_CHANNEL_NAME, chan, ...args);
                }
              });
            }
            if (chan === 'ui:onActiveTabChanged') {
              flushPendingAuthenticationEvent();
            }
          });
      unsubs.push(unsubscribe);
    }
  }

  unsubs.forEach(unsub => {
    beforeAppQuit(() => {
      unsub();
    });
  });
  beforeAppQuit(() => {
    pendingAuthenticationEvent = undefined;
  });
}
