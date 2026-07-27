import { afterEach } from 'node:test';

import { Observable } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OpConsumer } from '../consumer';
import { type MessageHandlers, transfer } from '../message';
import type { OpSchema } from '../types';

interface TestOps extends OpSchema {
  add: [{ a: number; b: number }, number];
  any: [any, any];
}

declare module 'vitest' {
  interface TestContext {
    consumer: OpConsumer<TestOps>;
    handlers: MessageHandlers;
    postMessage: ReturnType<typeof vi.fn>;
  }
}

describe('op consumer', () => {
  beforeEach(ctx => {
    const { port2 } = new MessageChannel();
    // @ts-expect-error patch postMessage
    port2.postMessage = vi.fn(port2.postMessage);
    // @ts-expect-error patch postMessage
    ctx.postMessage = port2.postMessage;
    ctx.consumer = new OpConsumer(port2);
    // @ts-expect-error internal api
    ctx.handlers = ctx.consumer.handlers;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should throw if no handler registered', async ctx => {
    ctx.handlers.call({ type: 'call', id: 'add:1', name: 'add', payload: {} });
    await vi.advanceTimersToNextTimerAsync();
    expect(ctx.postMessage.mock.lastCall?.[0]).toMatchObject({
      type: 'return',
      id: 'add:1',
      error: {
        message: 'Handler for operation [add] is not registered.',
        name: 'Error',
      },
    });
  });

  it('should handle call message', async ctx => {
    ctx.consumer.register('add', ({ a, b }) => a + b);

    ctx.handlers.call({
      type: 'call',
      id: 'add:1',
      name: 'add',
      payload: { a: 1, b: 2 },
    });
    await vi.advanceTimersToNextTimerAsync();
    expect(ctx.postMessage.mock.calls[0][0]).toMatchInlineSnapshot(`
      {
        "data": 3,
        "id": "add:1",
        "type": "return",
      }
    `);
  });

  it('should serialize string errors with message', async ctx => {
    ctx.consumer.register('any', () => {
      throw 'worker panic';
    });

    ctx.handlers.call({ type: 'call', id: 'any:1', name: 'any', payload: {} });
    await vi.advanceTimersToNextTimerAsync();

    expect(ctx.postMessage.mock.calls[0][0]).toMatchObject({
      type: 'return',
      id: 'any:1',
      error: {
        name: 'Error',
        message: 'worker panic',
      },
    });
  });

  it('should serialize plain object errors with fallback message', async ctx => {
    ctx.consumer.register('any', () => {
      throw { reason: 'panic', code: 'E_PANIC' };
    });

    ctx.handlers.call({ type: 'call', id: 'any:1', name: 'any', payload: {} });
    await vi.advanceTimersToNextTimerAsync();

    const message = ctx.postMessage.mock.calls[0][0]?.error?.message;
    expect(typeof message).toBe('string');
    expect(message).toContain('"reason":"panic"');
    expect(message).toContain('"code":"E_PANIC"');
  });

  it('serializes worker stacks for calls and observables', async ctx => {
    for (const kind of ['call', 'observable'] as const) {
      ctx.postMessage.mockClear();
      const marker = 'WORKER_STACK_MARKER';
      const error = new TypeError(marker);
      error.stack = `TypeError: ${marker}\n    at workerTask (worker.ts:42:7)`;
      ctx.consumer.register('any', () => {
        if (kind === 'observable') {
          return new Observable(observer => observer.error(error));
        }
        throw error;
      });

      if (kind === 'observable') {
        ctx.handlers.subscribe({
          type: 'subscribe',
          id: 'any:1',
          name: 'any',
          payload: undefined,
        });
      } else {
        ctx.handlers.call({
          type: 'call',
          id: 'any:1',
          name: 'any',
          payload: undefined,
        });
      }
      await vi.advanceTimersToNextTimerAsync();

      expect(ctx.postMessage.mock.calls[0][0].error).toMatchObject({
        name: 'TypeError',
        message: marker,
        stacktrace: expect.stringContaining('worker.ts:42:7'),
      });
    }
  });

  it('should handle cancel message', async ctx => {
    ctx.consumer.register('add', ({ a, b }, { signal }) => {
      const { reject, resolve, promise } = Promise.withResolvers<number>();

      signal?.addEventListener('abort', () => {
        reject(new Error('canceled'));
      });

      setTimeout(() => {
        resolve(a + b);
      }, Number.MAX_SAFE_INTEGER);

      return promise;
    });

    ctx.handlers.call({
      type: 'call',
      id: 'add:1',
      name: 'add',
      payload: { a: 1, b: 2 },
    });
    ctx.handlers.cancel({ type: 'cancel', id: 'add:1' });

    await vi.advanceTimersByTimeAsync(1);

    expect(ctx.postMessage).not.toBeCalled();
  });

  it('should transfer transferables in return', async ctx => {
    const data = new Uint8Array([1, 2, 3]);
    const nonTransferred = new Uint8Array([4, 5, 6]);

    ctx.consumer.register('any', () => {
      return transfer({ data: { data, nonTransferred } }, [data.buffer]);
    });

    ctx.handlers.call({ type: 'call', id: 'any:1', name: 'any', payload: {} });
    await vi.advanceTimersToNextTimerAsync();
    expect(ctx.postMessage).toHaveBeenCalledOnce();

    expect(data.byteLength).toBe(0);
    expect(nonTransferred.byteLength).toBe(3);
  });

  it('should handle subscribe message', async ctx => {
    ctx.consumer.register('any', data => {
      return new Observable(observer => {
        data.forEach((v: number) => observer.next(v));
        observer.complete();
      });
    });

    ctx.handlers.subscribe({
      type: 'subscribe',
      id: 'any:1',
      name: 'any',
      payload: transfer(new Uint8Array([1, 2, 3]), [
        new Uint8Array([1, 2, 3]).buffer,
      ]),
    });
    await vi.advanceTimersToNextTimerAsync();
    expect(ctx.postMessage.mock.calls.map(call => call[0]))
      .toMatchInlineSnapshot(`
      [
        {
          "data": 1,
          "id": "any:1",
          "type": "next",
        },
        {
          "data": 2,
          "id": "any:1",
          "type": "next",
        },
        {
          "data": 3,
          "id": "any:1",
          "type": "next",
        },
        {
          "id": "any:1",
          "type": "complete",
        },
      ]
    `);
  });

  it('should handle an observable from another runtime instance', async ctx => {
    const source$ = new Observable<number>(observer => {
      observer.next(7);
      observer.complete();
    });
    const foreignObservable$ = {
      lift: source$.lift.bind(source$),
      pipe: source$.pipe.bind(source$),
      subscribe: source$.subscribe.bind(source$),
    } as Observable<number>;

    expect(foreignObservable$).not.toBeInstanceOf(Observable);
    ctx.consumer.register('any', () => foreignObservable$);

    ctx.handlers.subscribe({
      type: 'subscribe',
      id: 'any:foreign-observable',
      name: 'any',
      payload: null,
    });
    await vi.advanceTimersToNextTimerAsync();

    expect(ctx.postMessage.mock.calls.map(call => call[0])).toEqual([
      {
        type: 'next',
        id: 'any:foreign-observable',
        data: 7,
      },
      {
        type: 'complete',
        id: 'any:foreign-observable',
      },
    ]);
  });

  it('should handle a promise from another runtime instance', async ctx => {
    const source = Promise.resolve(9);
    const foreignPromise = {
      // oxlint-disable-next-line unicorn/no-thenable -- models a cross-realm promise without sharing its constructor
      then: source.then.bind(source),
    } as Promise<number>;

    expect(foreignPromise).not.toBeInstanceOf(Promise);
    ctx.consumer.register('any', () => foreignPromise);

    ctx.handlers.call({
      type: 'call',
      id: 'any:foreign-promise',
      name: 'any',
      payload: null,
    });
    await vi.advanceTimersToNextTimerAsync();

    expect(ctx.postMessage.mock.lastCall?.[0]).toEqual({
      type: 'return',
      id: 'any:foreign-promise',
      data: 9,
    });
  });

  it('should handle unsubscribe message', async ctx => {
    ctx.consumer.register('any', data => {
      return new Observable(observer => {
        data.forEach((v: number) => {
          setTimeout(() => {
            observer.next(v);
          }, 1);
        });
        setTimeout(() => {
          observer.complete();
        }, 1);
      });
    });

    ctx.handlers.subscribe({
      type: 'subscribe',
      id: 'any:1',
      name: 'any',
      payload: transfer(new Uint8Array([1, 2, 3]), [
        new Uint8Array([1, 2, 3]).buffer,
      ]),
    });

    ctx.handlers.unsubscribe({ type: 'unsubscribe', id: 'any:1' });

    await vi.advanceTimersToNextTimerAsync();
    expect(ctx.postMessage.mock.calls).toMatchInlineSnapshot(`
      [
        [
          {
            "id": "any:1",
            "type": "complete",
          },
        ],
      ]
    `);
  });
});
