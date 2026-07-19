import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, test, vi } from 'vitest';

class FakeUtilityProcess extends EventEmitter {
  pid = 1234;
  kill = vi.fn(() => true);
  postMessage = vi.fn();
}

const runtime = vi.hoisted(() => ({
  current: undefined as FakeUtilityProcess | undefined,
  fork: vi.fn(),
}));

vi.mock('async-call-rpc', () => ({ AsyncCall: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: vi.fn() },
  dialog: {},
  MessageChannelMain: vi.fn(),
  shell: {},
  utilityProcess: { fork: runtime.fork },
}));
vi.mock('../../src/shared/utils', () => ({
  MessageEventChannel: vi.fn(),
}));
vi.mock('../../src/main/cleanup', () => ({ beforeAppQuit: vi.fn() }));
vi.mock('../../src/main/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn() },
}));
vi.mock('../../src/main/security/open-external', () => ({
  openExternalSafely: vi.fn(),
}));

async function loadManager() {
  return await import('../../src/main/helper-process');
}

beforeEach(() => {
  vi.resetModules();
  runtime.fork.mockReset();
  runtime.fork.mockImplementation(() => {
    const process = new FakeUtilityProcess();
    runtime.current = process;
    return process;
  });
});

describe('helper process startup', () => {
  test('rejects a pre-spawn error and permits a fresh retry', async () => {
    const { ensureHelperProcess } = await loadManager();
    const first = ensureHelperProcess();
    const firstProcess = runtime.current;
    firstProcess?.emit('error', 'fork denied');
    await expect(first).rejects.toThrow('fork denied');

    const second = ensureHelperProcess();
    expect(runtime.fork).toHaveBeenCalledTimes(2);
    runtime.current?.emit('spawn');
    await expect(second).resolves.toBeDefined();

    // A late event from the failed child must not clear the newer singleton.
    firstProcess?.emit('exit', 1);
    await expect(ensureHelperProcess()).resolves.toBeDefined();
    expect(runtime.fork).toHaveBeenCalledTimes(2);
  });

  test('rejects a pre-spawn exit and permits a fresh retry', async () => {
    const { ensureHelperProcess } = await loadManager();
    const first = ensureHelperProcess();
    runtime.current?.emit('exit', 9);
    await expect(first).rejects.toThrow('exited before spawn (9)');

    const second = ensureHelperProcess();
    expect(runtime.fork).toHaveBeenCalledTimes(2);
    runtime.current?.emit('spawn');
    await expect(second).resolves.toBeDefined();
  });

  test('times out a helper that emits no lifecycle event', async () => {
    vi.useFakeTimers();
    try {
      const { ensureHelperProcess } = await loadManager();
      const pending = ensureHelperProcess();
      const rejection = expect(pending).rejects.toThrow('spawn timed out');
      await vi.advanceTimersByTimeAsync(10_001);
      await rejection;
      expect(runtime.current?.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test('runtime exit after spawn does not reject readiness and recreates the helper', async () => {
    const { ensureHelperProcess } = await loadManager();
    const first = ensureHelperProcess();
    const firstProcess = runtime.current;
    firstProcess?.emit('spawn');
    await expect(first).resolves.toBeDefined();

    firstProcess?.emit('exit', 0);
    const second = ensureHelperProcess();
    expect(runtime.fork).toHaveBeenCalledTimes(2);
    runtime.current?.emit('spawn');
    await expect(second).resolves.toBeDefined();
  });
});
