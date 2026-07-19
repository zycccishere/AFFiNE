import path from 'node:path';

import type { _AsyncVersionOf } from 'async-call-rpc';
import { AsyncCall } from 'async-call-rpc';
import type {
  BaseWindow,
  OpenDialogOptions,
  SaveDialogOptions,
  UtilityProcess,
  WebContents,
} from 'electron';
import {
  app,
  dialog,
  MessageChannelMain,
  shell,
  utilityProcess,
} from 'electron';

import type { HelperToMain, MainToHelper } from '../shared/type';
import { MessageEventChannel } from '../shared/utils';
import { beforeAppQuit } from './cleanup';
import { logger } from './logger';
import { openExternalSafely } from './security/open-external';

const HELPER_PROCESS_PATH = path.join(__dirname, './helper.js');
const HELPER_PROCESS_SPAWN_TIMEOUT = 10_000;

const isDev = process.env.NODE_ENV === 'development';

function pickAndBind<T extends object, U extends keyof T>(
  obj: T,
  keys: U[]
): { [K in U]: T[K] } {
  return keys.reduce((acc, key) => {
    const prop = obj[key];
    acc[key] = typeof prop === 'function' ? prop.bind(obj) : prop;
    return acc;
  }, {} as any);
}

class HelperProcessManager {
  ready: Promise<void>;
  readonly #process: UtilityProcess;

  // a rpc server for the main process -> helper process
  rpc?: _AsyncVersionOf<HelperToMain>;

  static _instance: HelperProcessManager | null = null;

  static get instance() {
    if (!this._instance) {
      this._instance = new HelperProcessManager();
    }
    return this._instance;
  }

  private constructor() {
    const helperProcess = utilityProcess.fork(HELPER_PROCESS_PATH, [], {
      // todo: port number should not being used
      execArgv: isDev ? ['--inspect=40894'] : [],
      serviceName: 'affine-helper',
    });
    this.#process = helperProcess;
    const clearInstanceIfCurrent = () => {
      if (HelperProcessManager._instance === this) {
        HelperProcessManager._instance = null;
      }
    };
    this.ready = new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearInstanceIfCurrent();
        try {
          helperProcess.kill();
        } catch {
          // The process may already have disappeared. The timeout remains the
          // authoritative startup failure either way.
        }
        reject(new Error('AFFiNE helper process spawn timed out.'));
      }, HELPER_PROCESS_SPAWN_TIMEOUT);
      timeout.unref?.();

      const rejectBeforeSpawn = (error: Error, terminate = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearInstanceIfCurrent();
        if (terminate) {
          try {
            helperProcess.kill();
          } catch {
            // A failed child may already be gone.
          }
        }
        reject(error);
      };

      helperProcess.once('spawn', () => {
        if (settled) return;
        try {
          logger.info('[helper] forked', helperProcess.pid);
          settled = true;
          clearTimeout(timeout);
          resolve();
        } catch (err) {
          logger.error('[helper] connectMain error', err);
          rejectBeforeSpawn(
            err instanceof Error ? err : new Error(String(err))
          );
        }
      });

      helperProcess.on('exit', code => {
        rejectBeforeSpawn(
          new Error(`AFFiNE helper process exited before spawn (${code}).`)
        );
      });
      helperProcess.on('error', err => {
        rejectBeforeSpawn(new Error(err), true);
      });
    });

    beforeAppQuit(() => {
      this.#process.kill();
    });

    this.#process.on('exit', code => {
      logger.error('[helper] process exited', { code });
      clearInstanceIfCurrent();
    });

    this.#process.on('error', err => {
      logger.error('[helper] process error', err);
      clearInstanceIfCurrent();
    });
  }

  // bridge renderer <-> helper process
  connectRenderer(renderer: WebContents) {
    // connect to the helper process
    const { port1: helperPort, port2: rendererPort } = new MessageChannelMain();
    this.#process.postMessage({ channel: 'renderer-connect' }, [helperPort]);
    renderer.postMessage('helper-connection', null, [rendererPort]);

    return () => {
      try {
        helperPort.close();
        rendererPort.close();
      } catch (err) {
        logger.error('[helper] close port error', err);
      }
    };
  }

  // bridge main <-> helper process
  // also set up the RPC to the helper process
  connectMain(window: BaseWindow) {
    const dialogMethods = {
      showOpenDialog: async (opts: OpenDialogOptions) => {
        return dialog.showOpenDialog(window, opts);
      },
      showSaveDialog: async (opts: SaveDialogOptions) => {
        return dialog.showSaveDialog(window, opts);
      },
    };
    const shellMethods = {
      openExternal: openExternalSafely as typeof shell.openExternal,
      showItemInFolder: shell.showItemInFolder.bind(shell),
    };
    const appMethods = pickAndBind(app, ['getPath']);

    const mainToHelperServer: MainToHelper = {
      ...dialogMethods,
      ...shellMethods,
      ...appMethods,
    };

    this.rpc = AsyncCall<HelperToMain>(mainToHelperServer, {
      strict: {
        // the channel is shared for other purposes as well so that we do not want to
        // restrict to only JSONRPC messages
        unknownMessage: false,
      },
      channel: new MessageEventChannel(this.#process),
      log: false,
    });
  }
}

export async function ensureHelperProcess() {
  const helperProcessManager = HelperProcessManager.instance;
  await helperProcessManager.ready;
  return helperProcessManager;
}
