/**
 * @vitest-environment happy-dom
 */
import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { describe, expect, test, vi } from 'vitest';

import type { AIRequestService } from '../request';
import { AIChatRuntime } from './runtime';
import {
  DocAIChatSessionStrategy,
  ForkAIChatSessionStrategy,
  PlaygroundAIChatSessionStrategy,
} from './session-strategy';
import type { AIChatScope } from './state';

const docScope: AIChatScope = {
  kind: 'doc',
  workspaceId: 'workspace-1',
  docId: 'doc-1',
};

function session(
  overrides: Partial<CopilotChatHistoryFragment> = {}
): CopilotChatHistoryFragment {
  return {
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    docId: 'doc-1',
    title: 'Session 1',
    pinned: false,
    messages: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    parentSessionId: null,
    promptName: 'Chat With AFFiNE AI',
    action: null,
    optionalModels: null,
    tokens: 0,
    ...overrides,
  } as CopilotChatHistoryFragment;
}

async function* stream(chunks: string[]) {
  for (const chunk of chunks) {
    yield chunk;
  }
}

async function waitUntil(assertion: () => void) {
  for (let i = 0; i < 10; i++) {
    try {
      assertion();
      return;
    } catch {
      await Promise.resolve();
    }
  }
  assertion();
}

function createRequest(
  overrides: Partial<AIRequestService> = {}
): AIRequestService {
  return {
    getSessions: vi.fn().mockResolvedValue([]),
    getRecentSessions: vi.fn().mockResolvedValue([]),
    getSession: vi.fn().mockResolvedValue(null),
    createSessionWithHistory: vi.fn().mockResolvedValue(session()),
    updateSession: vi.fn().mockResolvedValue(undefined),
    cleanupSessions: vi.fn().mockResolvedValue(undefined),
    executeAction: vi.fn().mockResolvedValue(stream(['hello'])),
    histories: {
      ids: vi.fn().mockResolvedValue([]),
    },
    context: {
      createContext: vi.fn().mockResolvedValue('context-1'),
      getContextId: vi.fn().mockResolvedValue(undefined),
      addContextDoc: vi.fn().mockResolvedValue(undefined),
      removeContextDoc: vi.fn().mockResolvedValue(undefined),
      addContextFile: vi
        .fn()
        .mockResolvedValue({ id: 'file-1', status: 'processing' }),
      removeContextFile: vi.fn().mockResolvedValue(undefined),
      addContextTag: vi.fn().mockResolvedValue(undefined),
      removeContextTag: vi.fn().mockResolvedValue(undefined),
      addContextCollection: vi.fn().mockResolvedValue(undefined),
      removeContextCollection: vi.fn().mockResolvedValue(undefined),
      getContextDocsAndFiles: vi.fn().mockResolvedValue(undefined),
      matchContext: vi.fn().mockResolvedValue({ files: [], docs: [] }),
      addContextBlob: vi
        .fn()
        .mockResolvedValue({ id: 'blob-1', status: 'processing' }),
      removeContextBlob: vi.fn().mockResolvedValue(undefined),
      pollContextDocsAndFiles: vi.fn(),
      pollEmbeddingStatus: vi.fn(),
    },
    ...overrides,
  } as unknown as AIRequestService;
}

function createRuntime(request = createRequest()) {
  return new AIChatRuntime({
    request,
    scope: docScope,
    strategy: new DocAIChatSessionStrategy(),
  });
}

describe('AIChatRuntime', () => {
  test('initializes doc scope with a draft tab when no session exists', async () => {
    const runtime = createRuntime();

    await runtime.dispatch({ type: 'initialize' });

    const snapshot = runtime.getSnapshot();
    expect(snapshot.readiness).toBe('ready');
    expect(snapshot.activeSessionId).toBeNull();
    expect(snapshot.tabs).toEqual([
      expect.objectContaining({ kind: 'draft', hasMessages: false }),
    ]);
    expect(snapshot.uiPolicy.showDraftTab).toBe(true);
  });

  test('initializes doc scope with full messages for the latest session', async () => {
    const listedSession = session({ sessionId: 'session-1', messages: [] });
    const fullSession = session({
      sessionId: 'session-1',
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'previous chat',
          attachments: [],
          streamObjects: [],
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const request = createRequest({
      getSessions: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([listedSession]),
      getSession: vi.fn().mockResolvedValue(fullSession),
    });
    const runtime = createRuntime(request);

    await runtime.dispatch({ type: 'initialize' });

    expect(request.getSession).toHaveBeenCalledWith('workspace-1', 'session-1');
    expect(runtime.getSnapshot().messages).toEqual(fullSession.messages);
  });

  test('send creates a session once and ignores duplicate sends while transmitting', async () => {
    let release!: () => void;
    const blockedStream = {
      async *[Symbol.asyncIterator]() {
        await new Promise<void>(resolve => {
          release = resolve;
        });
        yield 'done';
      },
    };
    const request = createRequest({
      executeAction: vi.fn().mockResolvedValue(blockedStream),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    const firstSend = runtime.dispatch({ type: 'send', input: 'hello' });
    await waitUntil(() => {
      expect(request.executeAction).toHaveBeenCalled();
    });
    await runtime.dispatch({ type: 'send', input: 'again' });
    release();
    await firstSend;

    expect(request.createSessionWithHistory).toHaveBeenCalledTimes(1);
    expect(request.executeAction).toHaveBeenCalledTimes(1);
    expect(runtime.getSnapshot().messages.at(-1)?.content).toBe('done');
    expect(runtime.getSnapshot().uiPolicy.canCreateNewSession).toBe(true);
  });

  test('send binds an unbound session to the active doc after success', async () => {
    const unboundSession = session({ docId: null });
    const boundSession = session({ docId: 'doc-1' });
    const request = createRequest({
      getSession: vi.fn().mockResolvedValue(boundSession),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: unboundSession,
    });

    await runtime.dispatch({ type: 'send', input: 'hello' });

    expect(request.updateSession).toHaveBeenCalledWith({
      sessionId: 'session-1',
      docId: 'doc-1',
    });
    expect(request.getSession).toHaveBeenCalledWith('workspace-1', 'session-1');
    expect(runtime.getSnapshot().sessions[0].docId).toBe('doc-1');
  });

  test('new session opens a draft tab and persists on first send', async () => {
    const request = createRequest({
      createSessionWithHistory: vi
        .fn()
        .mockResolvedValue(session({ sessionId: 'session-2', messages: [] })),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        sessionId: 'session-1',
        title: 'One',
        messages: [
          {
            id: 'message-1',
            role: 'user',
            content: 'existing chat',
            attachments: [],
            streamObjects: [],
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    });

    await runtime.dispatch({ type: 'createNewSession' });

    expect(request.createSessionWithHistory).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().activeSessionId).toBeNull();
    expect(runtime.getSnapshot().messages).toEqual([]);
    expect(runtime.getSnapshot().uiPolicy.showDraftTab).toBe(true);
    expect(runtime.getSnapshot().tabs).toEqual([
      expect.objectContaining({ kind: 'session', sessionId: 'session-1' }),
      expect.objectContaining({ kind: 'draft' }),
    ]);

    await runtime.dispatch({ type: 'send', input: 'hello' });

    expect(request.createSessionWithHistory).toHaveBeenCalledTimes(1);
    expect(runtime.getSnapshot().activeSessionId).toBe('session-2');
    expect(runtime.getSnapshot().uiPolicy.showDraftTab).toBe(false);
    expect(runtime.getSnapshot().tabs).toEqual([
      expect.objectContaining({ kind: 'session', sessionId: 'session-1' }),
      expect.objectContaining({ kind: 'session', sessionId: 'session-2' }),
    ]);
  });

  test('toggle pin updates tab and session snapshots', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ pinned: false }),
    });

    await runtime.dispatch({ type: 'togglePinActiveSession' });

    expect(request.updateSession).toHaveBeenCalledWith({
      sessionId: 'session-1',
      pinned: true,
    });
    expect(runtime.getSnapshot().tabs[0]).toEqual(
      expect.objectContaining({ pinned: true })
    );
    expect(runtime.getSnapshot().sessions[0]).toEqual(
      expect.objectContaining({ pinned: true })
    );
  });

  test('new session inserts the draft tab after the active tab', async () => {
    const runtime = createRuntime();
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        sessionId: 'session-1',
        messages: [
          {
            id: 'message-1',
            role: 'user',
            content: 'first chat',
            attachments: [],
            streamObjects: [],
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    });
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        sessionId: 'session-2',
        messages: [
          {
            id: 'message-2',
            role: 'user',
            content: 'second chat',
            attachments: [],
            streamObjects: [],
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    });
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        sessionId: 'session-1',
        messages: [
          {
            id: 'message-1',
            role: 'user',
            content: 'first chat',
            attachments: [],
            streamObjects: [],
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    });

    await runtime.dispatch({ type: 'createNewSession' });

    expect(runtime.getSnapshot().tabs.map(tab => tab.kind)).toEqual([
      'session',
      'draft',
      'session',
    ]);
    expect(runtime.getSnapshot().tabs.map(tab => tab.id)).toEqual([
      'session-1',
      expect.stringContaining('draft:'),
      'session-2',
    ]);
  });

  test('close active tab falls back to the previous session tab', async () => {
    const runtime = createRuntime();
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-1', title: 'One' }),
    });
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-2', title: 'Two' }),
    });

    await runtime.dispatch({ type: 'closeTab', tabId: 'session-2' });

    expect(runtime.getSnapshot().activeSessionId).toBe('session-1');
  });

  test('close active tab reloads fallback session messages', async () => {
    const fallbackSession = session({
      sessionId: 'session-1',
      title: 'One',
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'old chat',
          attachments: [],
          streamObjects: [],
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const request = createRequest({
      getSession: vi.fn().mockResolvedValue(fallbackSession),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-1', title: 'One', messages: [] }),
    });
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-2', title: 'Two', messages: [] }),
    });

    await runtime.dispatch({ type: 'closeTab', tabId: 'session-2' });

    expect(request.getSession).toHaveBeenCalledWith('workspace-1', 'session-1');
    expect(runtime.getSnapshot().activeSessionId).toBe('session-1');
    expect(runtime.getSnapshot().messages).toEqual(fallbackSession.messages);
  });

  test('closing the active tab aborts its in-flight local stream and resets status', async () => {
    let requestSignal: AbortSignal | undefined;
    const executeAction = vi.fn().mockImplementation((_id, options) => {
      requestSignal = options.signal as AbortSignal;
      return {
        // Intentionally models an empty stream that completes only on abort.
        async *[Symbol.asyncIterator]() {
          yield* [];
          await new Promise<void>(resolve => {
            if (requestSignal?.aborted) {
              resolve();
              return;
            }
            requestSignal?.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
        },
      };
    });
    const request = createRequest({ executeAction });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-1', title: 'One' }),
    });
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-2', title: 'Two' }),
    });
    const sending = runtime.dispatch({ type: 'send', input: 'question' });
    await waitUntil(() => expect(requestSignal).toBeDefined());

    await runtime.dispatch({ type: 'closeTab', tabId: 'session-2' });
    await sending;

    expect(requestSignal?.aborted).toBe(true);
    expect(runtime.getSnapshot().status).toBe('idle');
  });

  test('refreshHistory keeps current doc sessions separate from recent sessions', async () => {
    const currentDoc = [session({ sessionId: 'doc-session' })];
    const recent = [session({ sessionId: 'recent-session', docId: null })];
    const request = createRequest({
      getSessions: vi.fn().mockResolvedValue(currentDoc),
      getRecentSessions: vi.fn().mockResolvedValue(recent),
    });
    const runtime = createRuntime(request);

    await runtime.dispatch({ type: 'refreshHistory' });

    expect(runtime.getSnapshot().history.currentDoc).toEqual(currentDoc);
    expect(runtime.getSnapshot().history.recent).toEqual(recent);
  });

  test('other-doc session returns a navigation request instead of opening a tab', async () => {
    const runtime = createRuntime();

    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-2', docId: 'doc-2' }),
    });

    expect(runtime.getSnapshot().navigationRequest).toEqual({
      workspaceId: 'workspace-1',
      docId: 'doc-2',
      sessionId: 'session-2',
      resetTabs: true,
    });
    expect(runtime.getSnapshot().activeSessionId).toBeNull();
  });

  test('stale stream result does not commit after scope switch', async () => {
    let release!: () => void;
    const delayedStream = {
      async *[Symbol.asyncIterator]() {
        await new Promise<void>(resolve => {
          release = resolve;
        });
        yield 'late';
      },
    };
    const request = createRequest({
      executeAction: vi.fn().mockResolvedValue(delayedStream),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    const send = runtime.dispatch({ type: 'send', input: 'hello' });
    await waitUntil(() => {
      expect(request.executeAction).toHaveBeenCalled();
    });

    await runtime.dispatch({
      type: 'setScope',
      scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-2' },
    });
    release();
    await send;

    expect(runtime.getSnapshot().scope).toEqual({
      kind: 'doc',
      workspaceId: 'workspace-1',
      docId: 'doc-2',
    });
    expect(runtime.getSnapshot().messages).toEqual([]);
  });

  test('stale session creation does not open after scope switch', async () => {
    let releaseSession!: (value: CopilotChatHistoryFragment) => void;
    const request = createRequest({
      createSessionWithHistory: vi.fn().mockReturnValue(
        new Promise<CopilotChatHistoryFragment>(resolve => {
          releaseSession = resolve;
        })
      ),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    const send = runtime.dispatch({ type: 'send', input: 'hello' });
    await runtime.dispatch({
      type: 'setScope',
      scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-2' },
    });
    releaseSession(session({ sessionId: 'late-session' }));
    await send;

    expect(runtime.getSnapshot().activeSessionId).toBeNull();
    expect(runtime.getSnapshot().sessions).toEqual([]);
  });

  test('send failure commits error status without throwing', async () => {
    const error = new Error('network failed');
    const request = createRequest({
      executeAction: vi.fn().mockRejectedValue(error),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    await runtime.dispatch({ type: 'send', input: 'hello' });

    expect(runtime.getSnapshot().status).toBe('error');
    expect(runtime.getSnapshot().error).toBe(error);
    expect(runtime.getSnapshot().messages).toEqual([
      expect.objectContaining({ role: 'user', content: 'hello' }),
      expect.objectContaining({ role: 'assistant', content: '' }),
    ]);
  });

  test('send remains successful when refreshing the assistant message id fails', async () => {
    const error = new Error('history unavailable');
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const request = createRequest();
    (request.histories.ids as ReturnType<typeof vi.fn>).mockRejectedValue(
      error
    );
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    await runtime.dispatch({ type: 'send', input: 'hello' });

    expect(runtime.getSnapshot().status).toBe('success');
    expect(runtime.getSnapshot().error).toBeNull();
    expect(runtime.getSnapshot().messages.at(-1)).toEqual(
      expect.objectContaining({ role: 'assistant', content: 'hello' })
    );
    expect(consoleError).toHaveBeenCalledWith(error);
    consoleError.mockRestore();
  });

  test('stop marks the active assistant response as complete', async () => {
    let release!: () => void;
    const blockedStream = {
      async *[Symbol.asyncIterator]() {
        yield 'partial';
        await new Promise<void>(resolve => {
          release = resolve;
        });
        yield 'late';
      },
    };
    const request = createRequest({
      executeAction: vi.fn().mockResolvedValue(blockedStream),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    const send = runtime.dispatch({ type: 'send', input: 'hello' });
    await waitUntil(() => {
      expect(runtime.getSnapshot().status).toBe('transmitting');
    });

    await runtime.dispatch({ type: 'stop' });
    release();
    await send;

    expect(runtime.getSnapshot().status).toBe('success');
    expect(runtime.getSnapshot().messages.at(-1)).toEqual(
      expect.objectContaining({ role: 'assistant', content: 'partial' })
    );
  });

  test('clearError resets error status', async () => {
    const error = new Error('network failed');
    const runtime = createRuntime(
      createRequest({
        executeAction: vi.fn().mockRejectedValue(error),
      })
    );
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({ type: 'send', input: 'hello' });

    await runtime.dispatch({ type: 'clearError' });

    expect(runtime.getSnapshot().status).toBe('idle');
    expect(runtime.getSnapshot().error).toBeNull();
  });

  test('retry failure commits error status and keeps the retried assistant placeholder', async () => {
    const error = new Error('retry failed');
    const request = createRequest({
      executeAction: vi.fn().mockRejectedValue(error),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        messages: [
          {
            id: 'user-1',
            role: 'user',
            content: 'hello',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
          {
            id: 'assistant-1',
            role: 'assistant',
            content: 'old',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
        ],
      }),
    });

    await runtime.dispatch({ type: 'retry', messageId: 'assistant-1' });

    expect(runtime.getSnapshot().status).toBe('error');
    expect(runtime.getSnapshot().error).toBe(error);
    expect(runtime.getSnapshot().messages[1]).toEqual(
      expect.objectContaining({ role: 'assistant', content: '' })
    );
  });

  test('stale openSession result does not commit after scope switch', async () => {
    let release!: (value: CopilotChatHistoryFragment) => void;
    const request = createRequest({
      getSession: vi.fn().mockReturnValue(
        new Promise<CopilotChatHistoryFragment>(resolve => {
          release = resolve;
        })
      ),
    });
    const runtime = createRuntime(request);

    const open = runtime.dispatch({
      type: 'openSession',
      sessionId: 'session-2',
    });
    await runtime.dispatch({
      type: 'setScope',
      scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-2' },
    });
    release(session({ sessionId: 'session-2' }));
    await open;

    expect(runtime.getSnapshot().scope).toEqual({
      kind: 'doc',
      workspaceId: 'workspace-1',
      docId: 'doc-2',
    });
    expect(runtime.getSnapshot().activeSessionId).toBeNull();
  });

  test('retry uses existing session and preserves user messages', async () => {
    const request = createRequest({
      executeAction: vi.fn().mockResolvedValue(stream(['retry'])),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        messages: [
          {
            id: 'user-1',
            role: 'user',
            content: 'hello',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
          {
            id: 'assistant-1',
            role: 'assistant',
            content: 'old',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
        ],
      }),
    });

    await runtime.dispatch({ type: 'retry', messageId: 'assistant-1' });

    expect(runtime.getSnapshot().messages[0].content).toBe('hello');
    expect(runtime.getSnapshot().messages[1].content).toBe('retry');
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({ retry: true, sessionId: 'session-1' })
    );
  });

  test('same-runtime retry preserves the original model, effort, tools, attachments, and context', async () => {
    const executeAction = vi
      .fn()
      .mockResolvedValueOnce(stream(['first']))
      .mockResolvedValueOnce(stream(['retry']));
    const request = createRequest({ executeAction });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({
      type: 'addContextItem',
      item: { kind: 'doc', docId: 'context-doc' },
    });
    const contexts = { selectedMarkdown: 'selected text' };
    const toolsConfig = { searchWorkspace: false, readingDocs: true };

    await runtime.dispatch({
      type: 'send',
      input: 'hello',
      attachments: ['blob-1'],
      contexts,
      reasoning: true,
      modelId: 'gpt-5.6-sol',
      reasoningEffort: 'xhigh',
      updateDocumentSafety: 'compatible',
      toolsConfig,
      isRootSession: true,
    });
    await runtime.dispatch({ type: 'retry', messageId: '' });

    expect(executeAction).toHaveBeenNthCalledWith(
      2,
      'chat',
      expect.objectContaining({
        retry: true,
        input: 'hello',
        attachments: ['blob-1'],
        contexts,
        contextId: 'context-1',
        reasoning: true,
        modelId: 'gpt-5.6-sol',
        reasoningEffort: 'xhigh',
        updateDocumentSafety: 'compatible',
        toolsConfig,
        isRootSession: true,
      })
    );
  });

  test('same-runtime retry refuses to repeat a local replace_text write', async () => {
    const executeAction = vi.fn().mockResolvedValue(
      stream([
        JSON.stringify({
          type: 'tool-call',
          toolCallId: 'replace-call',
          toolName: 'replace_text',
          args: { docId: 'doc-1' },
          workspaceWriteAuthorized: true,
        }),
        JSON.stringify({
          type: 'tool-result',
          toolCallId: 'replace-call',
          toolName: 'replace_text',
          args: { docId: 'doc-1' },
          result: { changed: 1 },
        }),
        'Updated the text.',
      ])
    );
    const request = createRequest({ executeAction });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    await runtime.dispatch({ type: 'send', input: 'Replace the text.' });
    await runtime.dispatch({ type: 'retry', messageId: '' });

    expect(executeAction).toHaveBeenCalledTimes(1);
    expect(runtime.getSnapshot().status).toBe('error');
    expect(runtime.getSnapshot().error?.message).toContain(
      'already changed the workspace'
    );
  });

  test('same-runtime retry remains available when main blocked the write tool', async () => {
    const executeAction = vi
      .fn()
      .mockResolvedValueOnce(
        stream([
          JSON.stringify({
            type: 'tool-call',
            toolCallId: 'blocked-update',
            toolName: 'update_document',
            args: { docId: 'doc-1' },
            workspaceWriteAuthorized: false,
          }),
          JSON.stringify({
            type: 'tool-result',
            toolCallId: 'blocked-update',
            toolName: 'update_document',
            args: { docId: 'doc-1' },
            result: { type: 'error', message: 'blocked' },
          }),
          'The update was blocked.',
        ])
      )
      .mockResolvedValueOnce(stream(['retry answer']));
    const request = createRequest({ executeAction });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    await runtime.dispatch({ type: 'send', input: 'Replace the page.' });
    await runtime.dispatch({ type: 'retry', messageId: '' });

    expect(executeAction).toHaveBeenCalledTimes(2);
    expect(runtime.getSnapshot().status).toBe('success');
    expect(runtime.getSnapshot().messages.at(-1)?.content).toBe('retry answer');
  });

  test('tool-result cannot downgrade a legacy write call to retryable', async () => {
    const executeAction = vi.fn().mockResolvedValue(
      stream([
        JSON.stringify({
          type: 'tool-call',
          toolCallId: 'legacy-write',
          toolName: 'update_document',
          args: { docId: 'doc-1' },
        }),
        JSON.stringify({
          type: 'tool-result',
          toolCallId: 'legacy-write',
          toolName: 'update_document',
          workspaceWriteAuthorized: false,
          result: { changed: true },
        }),
      ])
    );
    const request = createRequest({ executeAction });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    await runtime.dispatch({ type: 'send', input: 'Replace the page.' });
    await runtime.dispatch({ type: 'retry', messageId: '' });

    expect(executeAction).toHaveBeenCalledTimes(1);
    expect(runtime.getSnapshot().error?.message).toContain(
      'already changed the workspace'
    );
  });

  test('restored workspace-write response keeps its text visible and refuses retry', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        messages: [
          {
            id: 'submission-1',
            role: 'user',
            content: 'replace the page',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
          {
            id: 'local-write:submission-1:assistant',
            role: 'assistant',
            content: 'The page was replaced.',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
        ],
      }),
    });

    await runtime.dispatch({ type: 'retry', messageId: '' });

    expect(request.executeAction).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().messages.at(-1)?.content).toBe(
      'The page was replaced.'
    );
    expect(runtime.getSnapshot().status).toBe('error');
    expect(runtime.getSnapshot().error?.message).toContain(
      'already changed the workspace'
    );
  });

  test('restored local response without in-memory context refuses retry', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        messages: [
          {
            id: 'submission-1',
            role: 'user',
            content: 'question',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
          {
            id: 'local:submission-1:assistant',
            role: 'assistant',
            content: 'answer',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
        ],
      }),
    });

    await runtime.dispatch({ type: 'retry', messageId: '' });

    expect(request.executeAction).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().messages.at(-1)?.content).toBe('answer');
    expect(runtime.getSnapshot().error?.message).toContain(
      'restored from history'
    );
  });

  test('restored context-free response retries with its stable persisted turn id', async () => {
    const executeAction = vi.fn().mockResolvedValue(stream(['new answer']));
    const request = createRequest({ executeAction });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        messages: [
          {
            id: 'submission-1',
            role: 'user',
            content: 'question',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
          {
            id: 'local-retry:stable-turn-1:assistant',
            role: 'assistant',
            content: 'old answer',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
            localRetryConfig: {
              modelId: 'gpt-5.6-terra',
              reasoningEffort: 'xhigh',
              updateDocumentSafety: 'compatible',
              toolsConfig: {
                searchWorkspace: false,
                readingDocs: true,
              },
            },
          } as any,
        ],
      }),
    });
    await runtime.dispatch({ type: 'setModel', modelId: 'gpt-5.6-sol' });

    await runtime.dispatch({ type: 'retry', messageId: '' });

    expect(executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({
        retry: true,
        localTurnId: 'stable-turn-1',
        docId: 'doc-1',
        contextId: undefined,
        reasoning: false,
        toolsConfig: {
          searchWorkspace: false,
          readingDocs: true,
        },
        modelId: 'gpt-5.6-terra',
        reasoningEffort: 'xhigh',
        updateDocumentSafety: 'compatible',
      })
    );
    expect(runtime.getSnapshot().messages.at(-1)?.content).toBe('new answer');
    expect(runtime.getSnapshot().status).toBe('success');
  });

  test('legacy restored retry defaults document updates to strict instead of inheriting composer state', async () => {
    const executeAction = vi.fn().mockResolvedValue(stream(['new answer']));
    const request = createRequest({ executeAction });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        messages: [
          {
            id: 'submission-1',
            role: 'user',
            content: 'question',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
          {
            id: 'local-retry:legacy-turn:assistant',
            role: 'assistant',
            content: 'old answer',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
        ],
      }),
    });
    await runtime.dispatch({ type: 'setModel', modelId: 'gpt-5.6-sol' });

    await runtime.dispatch({ type: 'retry', messageId: '' });

    expect(executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({
        localTurnId: 'legacy-turn',
        modelId: undefined,
        updateDocumentSafety: 'strict',
      })
    );
  });

  test('retry remains successful when refreshing the assistant message id fails', async () => {
    const error = new Error('history unavailable');
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const request = createRequest({
      executeAction: vi.fn().mockResolvedValue(stream(['retry'])),
    });
    (request.histories.ids as ReturnType<typeof vi.fn>).mockRejectedValue(
      error
    );
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        messages: [
          {
            id: 'user-1',
            role: 'user',
            content: 'hello',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
          {
            id: '',
            role: 'assistant',
            content: 'old',
            createdAt: new Date().toISOString(),
            attachments: null,
            streamObjects: null,
          },
        ],
      }),
    });

    await runtime.dispatch({ type: 'retry', messageId: '' });

    expect(runtime.getSnapshot().status).toBe('success');
    expect(runtime.getSnapshot().error).toBeNull();
    expect(runtime.getSnapshot().messages[1]).toEqual(
      expect.objectContaining({ role: 'assistant', content: 'retry' })
    );
    expect(consoleError).toHaveBeenCalledWith(error);
    consoleError.mockRestore();
  });

  test('retry reuses failed initial messages when no session was created', async () => {
    const error = new Error('create session failed');
    const request = createRequest({
      createSessionWithHistory: vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce(session({ sessionId: 'session-2' })),
      executeAction: vi.fn().mockResolvedValue(stream(['retry'])),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({ type: 'send', input: 'hello' });

    expect(runtime.getSnapshot().activeSessionId).toBeNull();
    expect(runtime.getSnapshot().status).toBe('error');

    await runtime.dispatch({ type: 'retry', messageId: '' });

    expect(runtime.getSnapshot().activeSessionId).toBe('session-2');
    expect(runtime.getSnapshot().status).toBe('success');
    expect(runtime.getSnapshot().messages).toEqual([
      expect.objectContaining({ role: 'user', content: 'hello' }),
      expect.objectContaining({ role: 'assistant', content: 'retry' }),
    ]);
  });

  test('history refresh does not stale an active stream', async () => {
    let release!: () => void;
    const delayedStream = {
      async *[Symbol.asyncIterator]() {
        await new Promise<void>(resolve => {
          release = resolve;
        });
        yield 'late';
      },
    };
    const request = createRequest({
      executeAction: vi.fn().mockResolvedValue(delayedStream),
      getRecentSessions: vi
        .fn()
        .mockResolvedValue([session({ sessionId: 'recent' })]),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    const send = runtime.dispatch({ type: 'send', input: 'hello' });
    await waitUntil(() => {
      expect(request.executeAction).toHaveBeenCalled();
    });
    await runtime.dispatch({ type: 'refreshHistory' });
    release();
    await send;

    expect(runtime.getSnapshot().messages.at(-1)?.content).toBe('late');
    expect(runtime.getSnapshot().history.recent[0].sessionId).toBe('recent');
  });

  test('context add remove and poll preserve operation order', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    await runtime.dispatch({
      type: 'addContextItem',
      item: { kind: 'doc', docId: 'doc-2' },
    });
    await runtime.dispatch({
      type: 'addContextItem',
      item: { kind: 'blob', blobId: 'blob-1' },
    });
    await runtime.dispatch({
      type: 'removeContextItem',
      item: { kind: 'doc', docId: 'doc-2' },
    });
    (
      request.context.getContextDocsAndFiles as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      blobs: [{ blobId: 'blob-1', status: 'finished' }],
    });
    await runtime.dispatch({ type: 'pollContext' });

    expect(request.context.createContext).toHaveBeenCalledTimes(1);
    expect(request.context.addContextDoc).toHaveBeenCalledWith({
      contextId: 'context-1',
      docId: 'doc-2',
    });
    expect(request.context.removeContextDoc).toHaveBeenCalledWith({
      contextId: 'context-1',
      docId: 'doc-2',
    });
    expect(runtime.getSnapshot().composer.context.items).toEqual([
      { kind: 'blob', blobId: 'blob-1', state: 'finished' },
    ]);
  });

  test('loadContext restores existing session context without creating a new context', async () => {
    const request = createRequest();
    (
      request.context.getContextId as ReturnType<typeof vi.fn>
    ).mockResolvedValue('context-1');
    (
      request.context.getContextDocsAndFiles as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      docs: [{ id: 'doc-2', status: 'finished', createdAt: 2 }],
      files: [
        {
          id: 'file-1',
          blobId: 'blob-file-1',
          name: 'note.pdf',
          status: 'processing',
          createdAt: 1,
        },
      ],
      tags: [
        {
          id: 'tag-1',
          docs: [{ id: 'tag-doc', status: 'failed' }],
          createdAt: 3,
        },
      ],
      collections: [],
      blobs: [],
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session(),
    });

    await runtime.dispatch({ type: 'loadContext' });

    expect(request.context.createContext).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().composer.context.contextId).toBe('context-1');
    expect(runtime.getSnapshot().composer.context.items).toEqual([
      expect.objectContaining({
        kind: 'file',
        fileId: 'file-1',
        blobId: 'blob-file-1',
        state: 'processing',
      }),
      { kind: 'doc', docId: 'doc-2', state: 'finished', createdAt: 2 },
      {
        kind: 'tag',
        tagId: 'tag-1',
        docIds: ['tag-doc'],
        state: 'finished',
        createdAt: 3,
        tooltip: undefined,
      },
    ]);
    expect(runtime.getSnapshot().composer.context.embeddingCount).toEqual({
      finished: 1,
      processing: 1,
      failed: 1,
    });
  });

  test('pollEmbeddingStatus updates composer embedding completion state', async () => {
    const request = createRequest();
    (request.context.pollEmbeddingStatus as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(async (_workspaceId, onPoll) => {
        onPoll({ embedded: 1, total: 2 });
      })
      .mockImplementationOnce(async (_workspaceId, onPoll) => {
        onPoll({ embedded: 2, total: 2 });
      });
    const runtime = createRuntime(request);

    await runtime.dispatch({ type: 'pollEmbeddingStatus' });
    expect(runtime.getSnapshot().composer.context.embeddingCompleted).toBe(
      false
    );

    await runtime.dispatch({ type: 'pollEmbeddingStatus' });
    expect(runtime.getSnapshot().composer.context.embeddingCompleted).toBe(
      true
    );
  });

  test('startContextPolling owns context polling lifecycle', async () => {
    const request = createRequest();
    (
      request.context.getContextDocsAndFiles as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      docs: [{ docId: 'doc-2', status: 'finished' }],
    });
    (
      request.context.getContextId as ReturnType<typeof vi.fn>
    ).mockResolvedValue('context-1');
    const runtime = createRuntime(request);

    await runtime.dispatch({
      type: 'openSessionObject',
      session: session(),
    });
    await runtime.dispatch({ type: 'loadContext' });
    await runtime.dispatch({ type: 'startContextPolling' });
    await waitUntil(() => {
      expect(request.context.getContextDocsAndFiles).toHaveBeenCalledTimes(2);
    });

    expect(runtime.getSnapshot().composer.context.polling).toBe(false);
    expect(runtime.getSnapshot().composer.context.embeddingCount).toEqual({
      finished: 1,
      processing: 0,
      failed: 0,
    });
  });

  test('fork strategy creates child session from parent without doc tab restrictions', async () => {
    const request = createRequest({
      forkChat: vi.fn().mockResolvedValue('fork-session'),
      getSession: vi.fn().mockResolvedValue(
        session({
          sessionId: 'fork-session',
          docId: 'another-doc',
          parentSessionId: 'parent-session',
        })
      ),
    });
    const runtime = new AIChatRuntime({
      request,
      scope: {
        kind: 'fork',
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        parentSessionId: 'parent-session',
        latestMessageId: 'message-1',
      },
      strategy: new ForkAIChatSessionStrategy(),
    });

    await runtime.dispatch({ type: 'send', input: 'hello' });

    expect(request.forkChat).toHaveBeenCalledWith({
      workspaceId: 'workspace-1',
      docId: 'doc-1',
      sessionId: 'parent-session',
      latestMessageId: 'message-1',
    });
    expect(runtime.getSnapshot().navigationRequest).toBeNull();
    expect(runtime.getSnapshot().activeSessionId).toBe('fork-session');
  });

  test('playground strategy creates fork sessions from parent scope', async () => {
    const request = createRequest({
      forkChat: vi.fn().mockResolvedValue('playground-fork'),
      getSession: vi.fn().mockResolvedValue(
        session({
          sessionId: 'playground-fork',
          docId: 'doc-1',
          parentSessionId: 'root-session',
        })
      ),
    });
    const runtime = new AIChatRuntime({
      request,
      scope: {
        kind: 'playground',
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        parentSessionId: 'root-session',
      },
      strategy: new PlaygroundAIChatSessionStrategy(),
    });

    const forkSession = await runtime.createSession();

    expect(request.forkChat).toHaveBeenCalledWith({
      workspaceId: 'workspace-1',
      docId: 'doc-1',
      sessionId: 'root-session',
    });
    expect(forkSession?.sessionId).toBe('playground-fork');
  });
});
