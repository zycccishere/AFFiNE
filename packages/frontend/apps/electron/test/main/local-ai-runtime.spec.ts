import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, test, vi } from 'vitest';

import type {
  LocalAIEvent,
  LocalAIStartRequest,
} from '../../src/shared/local-ai';

const runnerMocks = vi.hoisted(() => ({
  callbacks: new Map<string, (event: LocalAIEvent) => void>(),
  start: vi.fn(),
  abort: vi.fn(),
  abortSession: vi.fn(),
}));

const storageMocks = vi.hoisted(() => ({
  allocateAttemptEpoch: vi.fn(),
  getGeneration: vi.fn(),
  clearTurns: vi.fn(),
}));

vi.mock('../../src/main/local-ai/runner', () => ({
  LocalAgentRunner: class {
    start = runnerMocks.start;
    abort = runnerMocks.abort;
    abortSession = runnerMocks.abortSession;
  },
}));

vi.mock('../../src/main/local-ai/chat-storage', () => ({
  allocateLocalAIAttemptEpoch: storageMocks.allocateAttemptEpoch,
  getLocalAIChatGeneration: storageMocks.getGeneration,
  clearLocalAIChatTurns: storageMocks.clearTurns,
}));

import {
  abortLocalAI,
  clearLocalAIChatSession,
  onLocalAIEvent,
  startLocalAI,
} from '../../src/main/local-ai/runtime';

class FakeWebContents extends EventEmitter {
  destroyed = false;
  readonly send = vi.fn();

  constructor(readonly id: number) {
    super();
  }

  isDestroyed() {
    return this.destroyed;
  }

  destroy() {
    this.destroyed = true;
    this.emit('destroyed');
  }
}

function asWebContents(value: FakeWebContents) {
  return value as unknown as Electron.WebContents;
}

function request(requestId: string): LocalAIStartRequest {
  return {
    requestId,
    workspaceId: 'workspace-1',
    sessionId: 'session-1',
    mcpEndpoint: 'https://affine.example/mcp',
    messages: [{ role: 'user', content: 'secret prompt' }],
  };
}

function event(
  requestId: string,
  value:
    | { type: 'text-delta'; textDelta: string }
    | { type: 'finish'; persisted?: boolean }
): LocalAIEvent {
  return { ...value, requestId, sequence: 0 };
}

describe('local AI renderer ownership', () => {
  beforeEach(() => {
    runnerMocks.callbacks.clear();
    runnerMocks.start.mockReset();
    runnerMocks.abort.mockReset();
    runnerMocks.abortSession.mockReset();
    storageMocks.getGeneration.mockReset();
    storageMocks.allocateAttemptEpoch.mockReset();
    storageMocks.clearTurns.mockReset();
    runnerMocks.start.mockImplementation(
      (value: LocalAIStartRequest, callback: (event: LocalAIEvent) => void) => {
        const requestId = value.requestId ?? 'generated-id';
        runnerMocks.callbacks.set(requestId, callback);
        return { requestId };
      }
    );
    runnerMocks.abort.mockReturnValue(true);
    runnerMocks.abortSession.mockResolvedValue(undefined);
    storageMocks.getGeneration.mockResolvedValue(0);
    storageMocks.allocateAttemptEpoch.mockImplementation(
      async (
        _workspaceId: string,
        _sessionId: string,
        _turnId: string,
        proposed: number
      ) => proposed
    );
    storageMocks.clearTurns.mockResolvedValue(undefined);
  });

  test('delivers sensitive events only to the renderer that started the request', async () => {
    const owner = new FakeWebContents(1);
    const otherSubscribedWindow = new FakeWebContents(2);
    const unsubscribe = onLocalAIEvent((target, value) => {
      target.send('localAI:onEvent', value);
    });

    await startLocalAI(asWebContents(owner), request('request-owner'));
    runnerMocks.callbacks.get('request-owner')?.(
      event('request-owner', {
        type: 'text-delta',
        textDelta: 'private response',
      })
    );

    expect(owner.send).toHaveBeenCalledWith(
      'localAI:onEvent',
      expect.objectContaining({
        requestId: 'request-owner',
        textDelta: 'private response',
      })
    );
    expect(otherSubscribedWindow.send).not.toHaveBeenCalled();
    runnerMocks.callbacks.get('request-owner')?.(
      event('request-owner', { type: 'finish', persisted: false })
    );
    unsubscribe();
  });

  test('only the owner may abort and terminal events release ownership', async () => {
    const owner = new FakeWebContents(11);
    const otherWindow = new FakeWebContents(12);

    await startLocalAI(asWebContents(owner), request('request-abort'));

    expect(abortLocalAI(asWebContents(otherWindow), 'request-abort')).toBe(
      false
    );
    expect(runnerMocks.abort).not.toHaveBeenCalled();
    expect(abortLocalAI(asWebContents(owner), 'request-abort')).toBe(true);
    expect(runnerMocks.abort).toHaveBeenCalledWith('request-abort');

    runnerMocks.callbacks.get('request-abort')?.(
      event('request-abort', { type: 'finish', persisted: false })
    );
    expect(abortLocalAI(asWebContents(owner), 'request-abort')).toBe(false);
  });

  test('destroying a renderer aborts all of its requests and suppresses late events', async () => {
    const owner = new FakeWebContents(21);
    const listener = vi.fn();
    const unsubscribe = onLocalAIEvent(listener);

    await startLocalAI(asWebContents(owner), request('request-one'));
    await startLocalAI(asWebContents(owner), request('request-two'));
    owner.destroy();

    expect(runnerMocks.abort).toHaveBeenCalledTimes(2);
    expect(runnerMocks.abort).toHaveBeenCalledWith('request-one');
    expect(runnerMocks.abort).toHaveBeenCalledWith('request-two');

    runnerMocks.callbacks.get('request-one')?.(
      event('request-one', { type: 'text-delta', textDelta: 'late secret' })
    );
    expect(listener).not.toHaveBeenCalled();
    expect(abortLocalAI(asWebContents(owner), 'request-one')).toBe(false);
    unsubscribe();
  });

  test('serializes clear with a new start for the same chat session', async () => {
    let releaseAbort!: () => void;
    runnerMocks.abortSession.mockReturnValue(
      new Promise<void>(resolve => {
        releaseAbort = resolve;
      })
    );
    const owner = new FakeWebContents(31);

    const clearing = clearLocalAIChatSession('workspace-1', 'session-1');
    await vi.waitFor(() => {
      expect(runnerMocks.abortSession).toHaveBeenCalledWith(
        'workspace-1',
        'session-1'
      );
    });
    const starting = startLocalAI(
      asWebContents(owner),
      request('request-after-clear')
    );

    expect(runnerMocks.start).not.toHaveBeenCalled();
    expect(storageMocks.getGeneration).not.toHaveBeenCalled();

    releaseAbort();
    await clearing;
    await starting;

    expect(storageMocks.clearTurns).toHaveBeenCalledWith(
      'workspace-1',
      'session-1'
    );
    expect(storageMocks.clearTurns.mock.invocationCallOrder[0]).toBeLessThan(
      runnerMocks.start.mock.invocationCallOrder[0]
    );
  });

  test('uses distinct main-process epochs for simultaneous cross-renderer starts', async () => {
    const first = new FakeWebContents(41);
    const second = new FakeWebContents(42);
    storageMocks.allocateAttemptEpoch
      .mockResolvedValueOnce(1001)
      .mockResolvedValueOnce(1002);
    const firstRequest = {
      ...request('request-window-one'),
      turn: {
        id: 'same-restored-turn',
        createdAt: new Date().toISOString(),
        attemptEpoch: 1000,
      },
    };
    const secondRequest = {
      ...request('request-window-two'),
      turn: {
        id: 'same-restored-turn',
        createdAt: new Date().toISOString(),
        attemptEpoch: 1000,
      },
    };

    const [firstResult, secondResult] = await Promise.all([
      startLocalAI(asWebContents(first), firstRequest),
      startLocalAI(asWebContents(second), secondRequest),
    ]);

    expect(firstResult.attemptEpoch).toBe(1001);
    expect(secondResult.attemptEpoch).toBe(1002);
    expect(runnerMocks.start.mock.calls.map(call => call[0].turn)).toEqual([
      expect.objectContaining({ attemptEpoch: 1001 }),
      expect.objectContaining({ attemptEpoch: 1002 }),
    ]);
  });
});
