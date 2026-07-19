/**
 * @vitest-environment happy-dom
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { CopilotClient } from './copilot-client';
import {
  createLocalAITextStream,
  localAITransportTestUtils,
} from './local-ai-transport';

const bridge = vi.hoisted(() => {
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  return {
    listeners,
    emit(event: Record<string, unknown>) {
      for (const listener of listeners) listener(event);
    },
    getConfig: vi.fn(),
    hasMcpCredential: vi.fn(),
    storeMcpCredential: vi.fn(),
    clearMcpCredential: vi.fn(),
    storeChatTurn: vi.fn(),
    submitClientToolResult: vi.fn(),
    start: vi.fn(),
    abort: vi.fn(),
  };
});

vi.mock('@affine/electron-api', () => ({
  apis: {
    localAI: {
      getConfig: bridge.getConfig,
      hasMcpCredential: bridge.hasMcpCredential,
      storeMcpCredential: bridge.storeMcpCredential,
      clearMcpCredential: bridge.clearMcpCredential,
      storeChatTurn: bridge.storeChatTurn,
      submitClientToolResult: bridge.submitClientToolResult,
      start: bridge.start,
      abort: bridge.abort,
    },
  },
  events: {
    localAI: {
      onEvent: (listener: (event: Record<string, unknown>) => void) => {
        bridge.listeners.add(listener);
        return () => bridge.listeners.delete(listener);
      },
    },
  },
}));

vi.mock('@affine/graphql', () => ({
  McpAccessMode: { READ_WRITE: 'READ_WRITE' },
}));

const client = {
  baseUrl: 'https://cloud.example.test',
} as CopilotClient;

function event(
  requestId: string,
  sequence: number,
  value: Record<string, unknown>
) {
  bridge.emit({ requestId, sequence, ...value });
}

function startResult(
  request: { turn?: { attemptEpoch?: number } },
  requestId: string,
  storageGeneration = 0
) {
  return {
    requestId,
    storageGeneration,
    attemptEpoch: request.turn?.attemptEpoch,
  };
}

async function collect(stream: AsyncIterable<string> | null) {
  if (!stream) throw new Error('Expected the local AI transport.');
  const chunks: string[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

beforeEach(() => {
  vi.clearAllMocks();
  bridge.listeners.clear();
  vi.stubGlobal('BUILD_CONFIG', { isElectron: true });
  bridge.getConfig.mockResolvedValue({
    enabled: true,
    configured: true,
    defaultModel: 'gpt-5.6-luna',
    defaultReasoningEffort: 'high',
    models: ['gpt-5.6-luna'],
    reasoningEfforts: ['high'],
  });
  bridge.hasMcpCredential.mockResolvedValue(true);
  bridge.storeChatTurn.mockResolvedValue(true);
  bridge.abort.mockResolvedValue(true);
});

describe('local AI response checkpoints', () => {
  test('sends images on the latest user turn and disables restored retry', async () => {
    const image = 'data:image/png;base64,aGVsbG8=';
    let startRequest: Record<string, unknown> | undefined;
    bridge.start.mockImplementation(async request => {
      startRequest = request;
      const requestId = request.requestId as string;
      event(requestId, 1, {
        type: 'finish',
        responseId: 'vision-response',
        persisted: false,
      });
      return startResult(request, requestId);
    });

    await collect(
      await createLocalAITextStream({
        client,
        workspaceId: 'workspace-1',
        sessionId: 'session-vision',
        content: 'describe the image',
        conversation: [
          { role: 'user', content: 'earlier question' },
          { role: 'assistant', content: 'earlier answer' },
          { role: 'user', content: 'describe the image' },
        ],
        imageAttachments: [image],
      })
    );

    expect(startRequest?.messages).toEqual([
      { role: 'user', content: 'earlier question' },
      { role: 'assistant', content: 'earlier answer' },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'describe the image' },
          { type: 'input_image', image_url: image },
        ],
      },
    ]);
    expect(startRequest?.turn).toMatchObject({ retryable: false });
    expect(bridge.storeChatTurn).toHaveBeenLastCalledWith(
      'workspace-1',
      'session-vision',
      expect.objectContaining({
        userContent: 'describe the image',
        retryable: false,
      })
    );
  });

  test('keeps regenerated local workspace context retryable and persists its request settings', async () => {
    let startRequest: Record<string, unknown> | undefined;
    bridge.start.mockImplementation(async request => {
      startRequest = request;
      const requestId = request.requestId as string;
      event(requestId, 1, { type: 'finish', persisted: false });
      return startResult(request, requestId);
    });

    await collect(
      await createLocalAITextStream({
        client,
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        sessionId: 'session-retryable',
        content: 'question',
        modelId: 'gpt-5.6-sol',
        reasoningEffort: 'xhigh',
        updateDocumentSafety: 'compatible',
        toolsConfig: { searchWorkspace: false, readingDocs: true },
        params: {
          currentDocId: 'doc-1',
          docs: [],
          files: [],
          localWorkspace: {
            currentDocument: { docId: 'doc-1', markdown: 'current text' },
          },
        },
      })
    );

    expect(startRequest?.turn).toMatchObject({ retryable: true });
    expect(bridge.storeChatTurn).toHaveBeenLastCalledWith(
      'workspace-1',
      'session-retryable',
      expect.objectContaining({
        retryable: true,
        model: 'gpt-5.6-sol',
        reasoningEffort: 'xhigh',
        updateDocumentSafety: 'compatible',
        workspaceToolPolicy: {
          searchWorkspace: false,
          readingDocs: true,
        },
      })
    );
  });

  test('disables restored retry when params contain non-regenerable action context', async () => {
    let startRequest: Record<string, unknown> | undefined;
    bridge.start.mockImplementation(async request => {
      startRequest = request;
      const requestId = request.requestId as string;
      event(requestId, 1, { type: 'finish', persisted: false });
      return startResult(request, requestId);
    });

    await collect(
      await createLocalAITextStream({
        client,
        workspaceId: 'workspace-1',
        sessionId: 'session-action-context',
        content: 'question',
        params: {
          localWorkspace: { documents: [] },
          selectedMarkdown: 'must not be regenerated',
        },
      })
    );

    expect(startRequest?.turn).toMatchObject({ retryable: false });
  });

  test('disables restored retry when currentDocId cannot be regenerated from the active document', async () => {
    let startRequest: Record<string, unknown> | undefined;
    bridge.start.mockImplementation(async request => {
      startRequest = request;
      const requestId = request.requestId as string;
      event(requestId, 1, { type: 'finish', persisted: false });
      return startResult(request, requestId);
    });

    await collect(
      await createLocalAITextStream({
        client,
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        sessionId: 'session-mismatched-doc',
        content: 'question',
        params: { currentDocId: 'doc-other' },
      })
    );

    expect(startRequest?.turn).toMatchObject({ retryable: false });
  });

  test('disables restored retry for non-empty explicit document context', async () => {
    let startRequest: Record<string, unknown> | undefined;
    bridge.start.mockImplementation(async request => {
      startRequest = request;
      const requestId = request.requestId as string;
      event(requestId, 1, { type: 'finish', persisted: false });
      return startResult(request, requestId);
    });

    await collect(
      await createLocalAITextStream({
        client,
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        sessionId: 'session-doc-context',
        content: 'question',
        params: {
          currentDocId: 'doc-1',
          docs: [{ docId: 'context-doc' }],
          files: [],
        },
      })
    );

    expect(startRequest?.turn).toMatchObject({ retryable: false });
  });

  test('executes local document tool calls in the active editor', async () => {
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: '{"matches":[]}' }],
    }));
    bridge.start.mockImplementation(async request => {
      const requestId = request.requestId as string;
      event(requestId, 1, {
        type: 'tool-call',
        toolCallId: 'find-1',
        toolName: 'find_text',
        args: { docId: 'doc-1', text: 'needle' },
      });
      return startResult(request, requestId);
    });
    bridge.submitClientToolResult.mockImplementation(
      async (requestId, toolCallId, result) => {
        event(requestId, 2, {
          type: 'tool-result',
          toolCallId,
          toolName: 'find_text',
          args: { docId: 'doc-1', text: 'needle' },
          result,
        });
        event(requestId, 3, {
          type: 'finish',
          responseId: 'response-1',
          persisted: false,
        });
        return true;
      }
    );

    const chunks = await collect(
      await createLocalAITextStream({
        client,
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        sessionId: 'session-1',
        content: 'find the text',
        localWorkspaceToolExecutor: execute,
      })
    );

    expect(execute).toHaveBeenCalledWith({
      workspaceId: 'workspace-1',
      toolName: 'find_text',
      args: { docId: 'doc-1', text: 'needle' },
    });
    expect(bridge.submitClientToolResult).toHaveBeenCalledWith(
      expect.any(String),
      'find-1',
      { content: [{ type: 'text', text: '{"matches":[]}' }] }
    );
    expect(chunks.map(chunk => JSON.parse(chunk).type)).toEqual([
      'tool-call',
      'tool-result',
    ]);
  });

  test('blocks local document tools outside the active document scope', async () => {
    const execute = vi.fn();
    bridge.start.mockImplementation(async request => {
      const requestId = request.requestId as string;
      event(requestId, 1, {
        type: 'tool-call',
        toolCallId: 'replace-1',
        toolName: 'replace_text',
        args: { docId: 'doc-other' },
      });
      return startResult(request, requestId);
    });
    bridge.submitClientToolResult.mockImplementation(
      async (requestId, toolCallId, result) => {
        event(requestId, 2, {
          type: 'tool-result',
          toolCallId,
          toolName: 'replace_text',
          args: { docId: 'doc-other' },
          result,
        });
        event(requestId, 3, { type: 'finish' });
        return true;
      }
    );

    await collect(
      await createLocalAITextStream({
        client,
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        sessionId: 'session-1',
        content: 'replace text',
        localWorkspaceToolExecutor: execute,
      })
    );

    expect(execute).not.toHaveBeenCalled();
    expect(bridge.submitClientToolResult).toHaveBeenCalledWith(
      expect.any(String),
      'replace-1',
      expect.objectContaining({ isError: true })
    );
  });

  test('allocates a distinct persisted identity for every normal send', async () => {
    const turnIds: string[] = [];
    bridge.start.mockImplementation(async request => {
      const requestId = request.requestId as string;
      turnIds.push(request.turn.id as string);
      event(requestId, 1, {
        type: 'finish',
        responseId: `response-${turnIds.length}`,
        persisted: false,
      });
      return startResult(request, requestId);
    });

    const options = {
      client,
      workspaceId: 'workspace-1',
      sessionId: 'same-session',
      content: 'question',
    };
    await collect(await createLocalAITextStream(options));
    await collect(await createLocalAITextStream(options));

    expect(turnIds).toHaveLength(2);
    expect(turnIds[0]).not.toBe(turnIds[1]);
    expect(bridge.storeChatTurn.mock.calls.map(call => call[2].id)).toEqual(
      turnIds
    );
  });

  test('throttles text checkpoints and force-flushes the final content', async () => {
    bridge.start.mockImplementation(async request => {
      const requestId = request.requestId as string;
      event(requestId, 1, { type: 'text-delta', textDelta: 'one' });
      event(requestId, 2, { type: 'text-delta', textDelta: ' two' });
      event(requestId, 3, { type: 'text-delta', textDelta: ' three' });
      event(requestId, 4, {
        type: 'finish',
        responseId: 'response-1',
        persisted: false,
      });
      return startResult(request, requestId);
    });

    await collect(
      await createLocalAITextStream({
        client,
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        messageId: 'turn-1',
        content: 'question',
        updateDocumentSafety: 'compatible',
      })
    );

    expect(bridge.storeChatTurn).toHaveBeenCalledTimes(2);
    expect(bridge.storeChatTurn).toHaveBeenNthCalledWith(
      1,
      'workspace-1',
      'session-1',
      expect.objectContaining({ id: 'turn-1', assistantContent: 'one' })
    );
    expect(bridge.storeChatTurn).toHaveBeenLastCalledWith(
      'workspace-1',
      'session-1',
      expect.objectContaining({
        userMessageId: 'turn-1',
        assistantMessageId: 'response-1',
        assistantContent: 'one two three',
        state: 'completed',
      })
    );
    expect(
      bridge.storeChatTurn.mock.calls.map(call => call[2].createdAt)
    ).toEqual([
      bridge.storeChatTurn.mock.calls[0][2].createdAt,
      bridge.storeChatTurn.mock.calls[0][2].createdAt,
    ]);
    expect(bridge.start).toHaveBeenCalledWith(
      expect.objectContaining({
        turn: expect.objectContaining({
          id: 'turn-1',
          userMessageId: 'turn-1',
        }),
        updateDocumentSafety: 'compatible',
      })
    );
  });

  test('force-flushes the latest partial response on a network error', async () => {
    bridge.start.mockImplementation(async request => {
      const requestId = request.requestId as string;
      event(requestId, 1, { type: 'text-delta', textDelta: 'par' });
      event(requestId, 2, { type: 'text-delta', textDelta: 'tial' });
      event(requestId, 3, {
        type: 'error',
        code: 'NETWORK_ERROR',
        message: 'Failed to fetch',
      });
      return startResult(request, requestId);
    });

    await expect(
      collect(
        await createLocalAITextStream({
          client,
          workspaceId: 'workspace-1',
          sessionId: 'session-1',
          content: 'question',
        })
      )
    ).rejects.toThrow('Failed to fetch');
    expect(bridge.storeChatTurn).toHaveBeenLastCalledWith(
      'workspace-1',
      'session-1',
      expect.objectContaining({ assistantContent: 'partial' })
    );
    expect(bridge.storeChatTurn.mock.lastCall?.[2]).toEqual(
      expect.objectContaining({
        state: 'error',
        failureMessage: 'Failed to fetch',
      })
    );
  });

  test('keeps checkpoint sequences monotonic across an MCP credential refresh', async () => {
    let starts = 0;
    bridge.start.mockImplementation(async request => {
      starts++;
      const requestId = request.requestId as string;
      const proposedAttempt = request.turn.attemptEpoch as number;
      if (starts === 1) {
        event(requestId, 1, {
          type: 'error',
          code: 'mcp-auth-invalid-preflight',
          message: 'Credential expired',
        });
        return {
          requestId,
          storageGeneration: 0,
          attemptEpoch: proposedAttempt,
        };
      }
      event(requestId, 1, {
        type: 'text-delta',
        textDelta: 'recovered answer',
      });
      event(requestId, 2, {
        type: 'finish',
        responseId: 'response-after-refresh',
        persisted: false,
      });
      return {
        requestId,
        storageGeneration: 0,
        attemptEpoch: proposedAttempt + 1,
      };
    });

    await collect(
      await createLocalAITextStream({
        client,
        workspaceId: 'workspace-1',
        sessionId: 'session-auth-refresh',
        content: 'question',
      })
    );

    expect(starts).toBe(2);
    expect(bridge.clearMcpCredential).toHaveBeenCalledWith('workspace-1');
    expect(
      bridge.storeChatTurn.mock.calls.map(call => call[2].checkpointSequence)
    ).toEqual([1, 2, 3]);
    expect(bridge.storeChatTurn.mock.lastCall?.[2]).toEqual(
      expect.objectContaining({
        assistantContent: 'recovered answer',
        state: 'completed',
      })
    );
  });

  test('force-flushes queued partial text when the request is aborted', async () => {
    const controller = new AbortController();
    let requestId = '';
    bridge.start.mockImplementation(async request => {
      requestId = request.requestId as string;
      event(requestId, 1, { type: 'text-delta', textDelta: 'draft' });
      return startResult(request, requestId);
    });
    const stream = await createLocalAITextStream({
      client,
      workspaceId: 'workspace-1',
      sessionId: 'session-1',
      content: 'question',
      signal: controller.signal,
    });
    if (!stream) throw new Error('Expected the local AI transport.');
    const iterator = stream[Symbol.asyncIterator]();

    await iterator.next();
    event(requestId, 2, { type: 'text-delta', textDelta: ' answer' });
    controller.abort();
    await iterator.next();
    await iterator.next();

    expect(bridge.abort).toHaveBeenCalledWith(requestId);
    expect(bridge.storeChatTurn).toHaveBeenLastCalledWith(
      'workspace-1',
      'session-1',
      expect.objectContaining({ assistantContent: 'draft answer' })
    );
    expect(bridge.storeChatTurn.mock.lastCall?.[2]).toEqual(
      expect.objectContaining({ state: 'aborted' })
    );
  });

  test('checkpoints a workspace write attempt before yielding its tool call', async () => {
    bridge.start.mockImplementation(async request => {
      const requestId = request.requestId as string;
      event(requestId, 1, {
        type: 'tool-call',
        toolCallId: 'call-1',
        toolName: 'update_document',
        args: { docId: 'doc-1', markdown: 'replacement' },
        workspaceWriteAuthorized: true,
      });
      event(requestId, 2, { type: 'finish', persisted: false });
      return startResult(request, requestId);
    });

    await collect(
      await createLocalAITextStream({
        client,
        workspaceId: 'workspace-1',
        sessionId: 'session-1',
        content: 'replace the page',
      })
    );

    expect(bridge.storeChatTurn).toHaveBeenCalledWith(
      'workspace-1',
      'session-1',
      expect.objectContaining({ workspaceWriteAttempted: true })
    );
  });

  test('does not mark a main-process-blocked workspace write as attempted', async () => {
    bridge.start.mockImplementation(async request => {
      const requestId = request.requestId as string;
      event(requestId, 1, {
        type: 'tool-call',
        toolCallId: 'blocked-call',
        toolName: 'update_document',
        args: { docId: 'doc-1', markdown: 'replacement' },
        workspaceWriteAuthorized: false,
      });
      event(requestId, 2, { type: 'finish', persisted: false });
      return startResult(request, requestId);
    });

    await collect(
      await createLocalAITextStream({
        client,
        workspaceId: 'workspace-1',
        sessionId: 'session-blocked-write',
        content: 'replace the page',
      })
    );

    expect(
      bridge.storeChatTurn.mock.calls.some(
        call => call[2].workspaceWriteAttempted === true
      )
    ).toBe(false);
  });

  test.each([false, null])(
    'surfaces an IPC persistence result of %s as a failure',
    async ipcResult => {
      bridge.storeChatTurn.mockResolvedValue(ipcResult);
      bridge.start.mockImplementation(async request => {
        const requestId = request.requestId as string;
        event(requestId, 1, { type: 'text-delta', textDelta: 'partial' });
        event(requestId, 2, { type: 'finish', persisted: false });
        return startResult(request, requestId);
      });

      await expect(
        collect(
          await createLocalAITextStream({
            client,
            workspaceId: 'workspace-1',
            sessionId: 'session-1',
            content: 'question',
          })
        )
      ).rejects.toThrow('Failed to persist the local AI response.');
    }
  );

  test('aborts the accepted main-process request when the consumer returns early', async () => {
    let requestId = '';
    bridge.start.mockImplementation(async request => {
      requestId = request.requestId as string;
      event(requestId, 1, {
        type: 'start',
        model: 'gpt-5.6-luna',
        reasoningEffort: 'high',
      });
      return startResult(request, requestId);
    });
    const stream = await createLocalAITextStream({
      client,
      workspaceId: 'workspace-1',
      sessionId: 'session-early-return',
      content: 'question',
    });
    if (!stream) throw new Error('Expected the local AI transport.');
    const iterator = stream[Symbol.asyncIterator]();

    await iterator.next();
    await iterator.return?.();

    expect(bridge.abort).toHaveBeenCalledWith(requestId);
    expect(bridge.storeChatTurn).toHaveBeenCalledWith(
      'workspace-1',
      'session-early-return',
      expect.objectContaining({ assistantContent: '' })
    );
  });

  test('aborts the main runner when a renderer checkpoint fails', async () => {
    let requestId = '';
    bridge.storeChatTurn.mockResolvedValue(false);
    bridge.start.mockImplementation(async request => {
      requestId = request.requestId as string;
      event(requestId, 1, { type: 'text-delta', textDelta: 'partial' });
      return startResult(request, requestId);
    });

    await expect(
      collect(
        await createLocalAITextStream({
          client,
          workspaceId: 'workspace-1',
          sessionId: 'session-persist-failure',
          content: 'question',
        })
      )
    ).rejects.toThrow('Failed to persist the local AI response.');
    expect(bridge.abort).toHaveBeenCalledWith(requestId);
  });
});

describe('workspace tool UI result normalization', () => {
  const envelope = (...texts: string[]) => ({
    content: texts.map(text => ({ type: 'text', text })),
  });

  test('accepts new JSON and legacy plain-text semantic search results', () => {
    expect(
      localAITransportTestUtils.uiToolResult(
        'semantic_search',
        { query: 'needle' },
        envelope(JSON.stringify([{ docId: 'doc-1', content: 'match' }]))
      )
    ).toEqual([{ docId: 'doc-1', content: 'match' }]);
    expect(
      localAITransportTestUtils.uiToolResult(
        'semantic_search',
        { query: 'needle' },
        envelope('legacy match')
      )
    ).toEqual([{ docId: '', content: 'legacy match' }]);
  });

  test('normalizes old and new empty search responses', () => {
    expect(
      localAITransportTestUtils.uiToolResult(
        'keyword_search',
        { query: 'missing' },
        envelope('No matching documents found.')
      )
    ).toEqual([]);
    expect(
      localAITransportTestUtils.uiToolResult(
        'semantic_search',
        { query: 'missing' },
        envelope('[]')
      )
    ).toEqual([]);
  });

  test('accepts a structured read result and adapts legacy markdown', () => {
    expect(
      localAITransportTestUtils.uiToolResult(
        'read_document',
        { docId: 'doc-1' },
        envelope(
          JSON.stringify({
            docId: 'doc-1',
            title: 'Page',
            markdown: '# Body',
          })
        )
      )
    ).toEqual({ docId: 'doc-1', title: 'Page', markdown: '# Body' });
    expect(
      localAITransportTestUtils.uiToolResult(
        'read_document',
        { docId: 'doc-old' },
        envelope('# Legacy body')
      )
    ).toEqual({
      docId: 'doc-old',
      title: 'Document',
      markdown: '# Legacy body',
    });
  });

  test('unwraps write JSON and maps MCP errors to the UI error shape', () => {
    expect(
      localAITransportTestUtils.uiToolResult(
        'update_document',
        { docId: 'doc-1' },
        envelope(JSON.stringify({ docId: 'doc-1', updated: true }))
      )
    ).toEqual({ docId: 'doc-1', updated: true });
    expect(
      localAITransportTestUtils.uiToolResult(
        'read_document',
        { docId: 'doc-1' },
        { isError: true, content: [{ type: 'text', text: 'Denied' }] }
      )
    ).toEqual({
      type: 'error',
      name: 'Workspace tool failed',
      message: 'Denied',
    });
  });
});
