/**
 * @vitest-environment happy-dom
 */
import { UserFriendlyError } from '@affine/error';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { actionDefinitions } from './action-definitions';
import { type CopilotClient, Endpoint } from './copilot-client';
import { textToText, toImage } from './message-transport';
import { AIRequestService } from './service';

Object.defineProperty(globalThis, 'EventSource', {
  configurable: true,
  value: {
    CLOSED: 2,
  },
});

const electronApis = vi.hoisted(() => ({
  byokStorage: undefined as
    | {
        isSupported: () => Promise<boolean>;
        getWorkspaceLeaseProviders: (workspaceId: string) => Promise<
          Array<{
            provider: string;
            name: string;
            apiKey: string;
            description?: string | null;
            endpoint?: string | null;
            sortOrder?: number | null;
            enabled?: boolean | null;
          }>
        >;
      }
    | undefined,
  localAI: undefined as
    | {
        readChatTurns: ReturnType<typeof vi.fn>;
        abortChatSession: ReturnType<typeof vi.fn>;
        clearChatTurns: ReturnType<typeof vi.fn>;
      }
    | undefined,
}));

const createWorkspaceByokLocalLeaseMutation = vi.hoisted(() =>
  Symbol('createWorkspaceByokLocalLeaseMutation')
);

vi.mock('@affine/electron-api', () => ({
  apis: electronApis,
}));

vi.mock('@affine/core/components/affine/auth/ai-login-required', () => ({
  showAILoginRequiredAtom: Symbol('showAILoginRequiredAtom'),
}));

vi.mock('@affine/graphql', () => ({
  ByokProvider: {
    openai: 'openai',
    anthropic: 'anthropic',
    gemini: 'gemini',
    fal: 'fal',
  },
  ContextCategories: {
    Tag: 'tag',
    Collection: 'collection',
  },
  createWorkspaceByokLocalLeaseMutation,
}));

function createClosedEventSource(): EventSource {
  return {
    readyState: EventSource.CLOSED,
    addEventListener: vi.fn(),
    close: vi.fn(),
  } as unknown as EventSource;
}

function createClient(
  overrides: Partial<
    Pick<
      CopilotClient,
      | 'gql'
      | 'createSession'
      | 'createMessage'
      | 'getSessions'
      | 'getHistories'
      | 'cleanupSessions'
      | 'chatTextStream'
      | 'imagesStream'
    >
  > = {}
) {
  return {
    gql: vi.fn().mockResolvedValue({
      createWorkspaceByokLocalLease: { leaseId: 'lease-1' },
    }),
    createSession: vi.fn().mockImplementation(async options => {
      return `session:${options.promptName}`;
    }),
    createMessage: vi.fn().mockResolvedValue('message-1'),
    getSessions: vi.fn().mockResolvedValue([]),
    getHistories: vi.fn().mockResolvedValue([]),
    cleanupSessions: vi.fn().mockResolvedValue(undefined),
    chatTextStream: vi.fn(() => createClosedEventSource()),
    imagesStream: vi.fn(() => createClosedEventSource()),
    ...overrides,
  } as unknown as CopilotClient;
}

async function drain(stream: AsyncIterable<unknown>) {
  for await (const chunk of stream) {
    void chunk;
  }
}

async function drainActionResult(
  stream: string | AsyncIterable<unknown> | undefined
) {
  expect(stream).toBeDefined();
  expect(typeof stream).not.toBe('string');
  await drain(stream as AsyncIterable<unknown>);
}

describe('runtime request transport BYOK local lease handling', () => {
  beforeEach(() => {
    vi.stubGlobal('BUILD_CONFIG', { isElectron: true });
    electronApis.localAI = undefined;
    electronApis.byokStorage = {
      isSupported: vi.fn().mockResolvedValue(true),
      getWorkspaceLeaseProviders: vi.fn().mockResolvedValue([
        {
          provider: 'openai',
          name: 'OpenAI',
          apiKey: 'sk-local',
        },
      ]),
    };
  });

  test('fails closed when local BYOK providers exist but lease creation fails', async () => {
    const client = createClient({
      gql: vi.fn().mockRejectedValue(new Error('mutation failed')),
    });

    const result = textToText({
      client,
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      content: 'hello',
      modelId: 'legacy-cloud-model',
    }) as Promise<string>;

    await expect(result).rejects.toThrow('mutation failed');
    await expect(result).rejects.toBeInstanceOf(UserFriendlyError);
    expect(client.chatTextStream).not.toHaveBeenCalled();
  });

  test('does not create stream local BYOK lease after cancellation', async () => {
    const controller = new AbortController();
    const client = createClient({
      createMessage: vi.fn().mockImplementation(async () => {
        controller.abort();
        return 'message-1';
      }),
    });

    await drain(
      textToText({
        client,
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        content: 'hello',
        modelId: 'legacy-cloud-model',
        stream: true,
        signal: controller.signal,
      }) as AsyncIterable<string>
    );

    expect(client.gql).not.toHaveBeenCalled();
    expect(client.chatTextStream).not.toHaveBeenCalled();
  });

  test('does not create image stream when cancelled while creating local BYOK lease', async () => {
    const controller = new AbortController();
    const client = createClient({
      gql: vi.fn().mockImplementation(async () => {
        controller.abort();
        return { createWorkspaceByokLocalLease: { leaseId: 'lease-1' } };
      }),
    });

    await drain(
      toImage({
        client,
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        content: 'image',
        endpoint: Endpoint.Images,
        signal: controller.signal,
      }) as AsyncIterable<string>
    );

    expect(client.gql).toHaveBeenCalled();
    expect(client.imagesStream).not.toHaveBeenCalled();
  });
});

describe('AIRequestService action definitions', () => {
  beforeEach(() => {
    vi.stubGlobal('BUILD_CONFIG', { isElectron: false });
    electronApis.byokStorage = undefined;
    electronApis.localAI = undefined;
  });

  test('normalizes empty chat context arrays before selecting the transport', () => {
    expect(
      actionDefinitions.chat.buildParams?.({
        input: 'hello',
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        contexts: { docs: [], files: [] },
      })
    ).toEqual({
      docs: undefined,
      files: undefined,
      selectedSnapshot: undefined,
      selectedMarkdown: undefined,
      html: undefined,
      currentDocId: 'doc-1',
    });
  });

  test('routes action-stream requests through action endpoint', async () => {
    const client = createClient();
    const service = new AIRequestService(client);

    await drainActionResult(
      (await service.executeAction('brainstormMindmap', {
        workspaceId: 'workspace-1',
        input: 'make a map',
        stream: true,
      })) as AsyncIterable<unknown>
    );
    await drainActionResult(
      (await service.executeAction('createSlides', {
        workspaceId: 'workspace-1',
        input: 'make slides',
        stream: true,
      })) as AsyncIterable<unknown>
    );
    await drainActionResult(
      (await service.executeAction('filterImage', {
        workspaceId: 'workspace-1',
        input: 'convert',
        attachments: ['blob-1'],
        style: 'Sketch style',
      })) as AsyncIterable<unknown>
    );

    expect(client.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ promptName: 'mindmap.generate' })
    );
    expect(client.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ promptName: 'slides.outline' })
    );
    expect(client.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ promptName: 'image.filter.sketch' })
    );
    expect(client.chatTextStream).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: 'mindmap.generate' }),
      Endpoint.Action
    );
    expect(client.chatTextStream).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: 'slides.outline' }),
      Endpoint.Action
    );
    expect(client.chatTextStream).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: 'image.filter.sketch' }),
      Endpoint.Action
    );
    expect(client.imagesStream).not.toHaveBeenCalled();
  });

  test('reuses the last action session for retry', async () => {
    const client = createClient();
    const service = new AIRequestService(client);

    await drainActionResult(
      (await service.executeAction('summary', {
        workspaceId: 'workspace-1',
        input: 'summarize',
        stream: true,
      })) as AsyncIterable<unknown>
    );
    await drainActionResult(
      (await service.executeAction('summary', {
        workspaceId: 'workspace-1',
        input: 'summarize again',
        retry: true,
        stream: true,
      })) as AsyncIterable<unknown>
    );

    expect(client.createSession).toHaveBeenCalledTimes(1);
    expect(client.createMessage).toHaveBeenCalledTimes(1);
    expect(client.chatTextStream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: 'session:Summary',
        retry: true,
      }),
      Endpoint.StreamObject
    );
  });

  test('reports action result against the matching host action', async () => {
    const client = createClient();
    const service = new AIRequestService(client);
    const events: string[] = [];
    const hostOne = {} as NonNullable<
      BlockSuitePresets.AITextActionOptions['host']
    >;
    const hostTwo = {} as NonNullable<
      BlockSuitePresets.AITextActionOptions['host']
    >;
    const subscription = service.actionEvents$.subscribe(event => {
      events.push(
        `${event.options.host === hostOne ? 'one' : 'two'}:${event.event}`
      );
    });

    await drainActionResult(
      (await service.executeAction('summary', {
        workspaceId: 'workspace-1',
        input: 'first',
        host: hostOne,
        stream: true,
      })) as AsyncIterable<unknown>
    );
    await drainActionResult(
      (await service.executeAction('translate', {
        workspaceId: 'workspace-1',
        input: 'second',
        lang: 'French',
        host: hostTwo,
        stream: true,
      })) as AsyncIterable<unknown>
    );

    service.reportLastAction('result:insert', hostOne);
    subscription.unsubscribe();

    expect(events).toContain('one:result:insert');
  });

  test('loads sessions through history query with messages', async () => {
    const history = {
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      docId: 'doc-1',
      messages: [{ id: 'message-1', role: 'user', content: 'hello' }],
    };
    const client = createClient({
      getHistories: vi.fn().mockResolvedValue([history]),
    });
    const service = new AIRequestService(client);

    const session = await service.getSession('workspace-1', 'session-1');

    expect(client.getHistories).toHaveBeenCalledWith(
      'workspace-1',
      {},
      undefined,
      expect.objectContaining({
        sessionId: 'session-1',
        withMessages: true,
      })
    );
    expect(session?.messages).toEqual(history.messages);
  });

  test('loads chat history lists with messages for title derivation', async () => {
    const client = createClient();
    const service = new AIRequestService(client);

    await service.getSessions('workspace-1', 'doc-1', {
      action: false,
      fork: false,
    });
    await service.getRecentSessions('workspace-1', 10, 20);

    expect(client.getSessions).toHaveBeenCalledWith(
      'workspace-1',
      {},
      'doc-1',
      expect.objectContaining({
        action: false,
        fork: false,
        withMessages: true,
      }),
      undefined
    );
    expect(client.getHistories).toHaveBeenCalledWith(
      'workspace-1',
      { first: 10, offset: 20 },
      undefined,
      expect.objectContaining({
        action: false,
        fork: false,
        sessionOrder: 'desc',
        withMessages: true,
      })
    );
  });
});

describe('AIRequestService local response history', () => {
  beforeEach(() => {
    vi.stubGlobal('BUILD_CONFIG', { isElectron: true });
    electronApis.byokStorage = undefined;
    electronApis.localAI = {
      readChatTurns: vi.fn().mockResolvedValue({ status: 'ok', turns: [] }),
      abortChatSession: vi.fn().mockResolvedValue(true),
      clearChatTurns: vi.fn().mockResolvedValue(true),
    };
  });

  test('restores both sides of a local turn and keeps write-marked text visible', async () => {
    electronApis.localAI?.readChatTurns.mockResolvedValue({
      status: 'ok',
      turns: [
        {
          id: 'submission-1',
          userMessageId: 'submission-1',
          assistantMessageId: 'response-1',
          userContent: 'replace the page',
          assistantContent: 'The page was replaced.',
          workspaceWriteAttempted: true,
          state: 'completed',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const history = {
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      docId: 'doc-1',
      messages: [],
    };
    const service = new AIRequestService(
      createClient({
        getHistories: vi.fn().mockResolvedValue([history]),
      })
    );

    const restored = await service.getSession('workspace-1', 'session-1');

    expect(restored?.messages).toEqual([
      expect.objectContaining({
        id: 'submission-1',
        role: 'user',
        content: 'replace the page',
      }),
      expect.objectContaining({
        id: 'local-write:submission-1:assistant',
        role: 'assistant',
        content: 'The page was replaced.',
        streamObjects: null,
      }),
    ]);
  });

  test('restores immutable model, effort, and document safety for a retryable local turn', async () => {
    electronApis.localAI?.readChatTurns.mockResolvedValue({
      status: 'ok',
      turns: [
        {
          id: 'turn-1',
          userContent: 'question',
          assistantContent: 'answer',
          state: 'completed',
          retryable: true,
          model: 'gpt-5.6-terra',
          reasoningEffort: 'xhigh',
          updateDocumentSafety: 'compatible',
          workspaceToolPolicy: {
            searchWorkspace: false,
            readingDocs: true,
          },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const service = new AIRequestService(
      createClient({
        getHistories: vi.fn().mockResolvedValue([
          {
            sessionId: 'session-1',
            workspaceId: 'workspace-1',
            docId: 'doc-1',
            messages: [],
          },
        ]),
      })
    );

    const restored = await service.getSession('workspace-1', 'session-1');

    expect(restored?.messages.at(-1)).toEqual(
      expect.objectContaining({
        id: 'local-retry:turn-1:assistant',
        localRetryConfig: {
          modelId: 'gpt-5.6-terra',
          reasoningEffort: 'xhigh',
          updateDocumentSafety: 'compatible',
          toolsConfig: {
            searchWorkspace: false,
            readingDocs: true,
          },
        },
      })
    );
  });

  test('deduplicates by explicit message IDs and gives cloud messages priority', async () => {
    electronApis.localAI?.readChatTurns.mockResolvedValue({
      status: 'ok',
      turns: [
        {
          id: 'submission-1',
          userMessageId: 'submission-1',
          assistantMessageId: 'response-1',
          userContent: 'local user copy',
          assistantContent: 'local assistant copy',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const cloudMessages = [
      {
        id: 'submission-1',
        role: 'user',
        content: 'cloud user copy',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'response-1',
        role: 'assistant',
        content: 'cloud assistant copy',
        createdAt: '2026-01-01T00:00:01.000Z',
      },
    ];
    const service = new AIRequestService(
      createClient({
        getHistories: vi.fn().mockResolvedValue([
          {
            sessionId: 'session-1',
            workspaceId: 'workspace-1',
            docId: 'doc-1',
            messages: cloudMessages,
          },
        ]),
      })
    );

    const restored = await service.getSession('workspace-1', 'session-1');

    expect(restored?.messages).toEqual(cloudMessages);
  });

  test('places a local assistant next to its cloud user without clock-based reordering', async () => {
    electronApis.localAI?.readChatTurns.mockResolvedValue({
      status: 'ok',
      turns: [
        {
          id: 'submission-1',
          userMessageId: 'submission-1',
          userContent: 'question one',
          assistantContent: 'local answer one',
          createdAt: '2099-01-01T00:00:00.000Z',
        },
      ],
    });
    const cloudMessages = [
      {
        id: 'submission-1',
        role: 'user',
        content: 'cloud question one',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'submission-2',
        role: 'user',
        content: 'cloud question two',
        createdAt: '2026-01-01T00:00:01.000Z',
      },
    ];
    const service = new AIRequestService(
      createClient({
        getHistories: vi.fn().mockResolvedValue([
          {
            sessionId: 'session-1',
            workspaceId: 'workspace-1',
            docId: 'doc-1',
            messages: cloudMessages,
          },
        ]),
      })
    );

    const restored = await service.getSession('workspace-1', 'session-1');

    expect(restored?.messages.map(message => message.id)).toEqual([
      'submission-1',
      'local:submission-1:assistant',
      'submission-2',
    ]);
  });

  test.each([
    {
      state: 'streaming',
      failureMessage: undefined,
      notice: '[Recovered unfinished local response.]',
    },
    {
      state: 'error',
      failureMessage: 'Network failed',
      notice: '[This local response failed: Network failed]',
    },
    {
      state: 'aborted',
      failureMessage: undefined,
      notice: '[This local response was stopped before completion.]',
    },
  ] as const)(
    'marks a restored $state response as non-completed',
    async ({ state, failureMessage, notice }) => {
      electronApis.localAI?.readChatTurns.mockResolvedValue({
        status: 'ok',
        turns: [
          {
            id: `turn-${state}`,
            userContent: 'question',
            assistantContent: 'partial',
            state,
            failureMessage,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      });
      const service = new AIRequestService(
        createClient({
          getHistories: vi.fn().mockResolvedValue([
            {
              sessionId: 'session-1',
              workspaceId: 'workspace-1',
              messages: [],
            },
          ]),
        })
      );

      const restored = await service.getSession('workspace-1', 'session-1');
      expect(restored?.messages.at(-1)).toEqual(
        expect.objectContaining({
          id: `local:turn-${state}:assistant`,
          content: `partial\n\n${notice}`,
        })
      );
    }
  );

  test.each([
    {
      result: { status: 'unavailable', reason: 'encryption-unavailable' },
    },
    {
      result: { status: 'corrupt', reason: 'decrypt-failed' },
    },
    {
      result: { status: 'unavailable', reason: 'too-large' },
    },
  ])(
    'keeps cloud history when local history is $result.status/$result.reason',
    async ({ result }) => {
      electronApis.localAI?.readChatTurns.mockResolvedValue(result);
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const cloudSession = {
        sessionId: 'session-1',
        workspaceId: 'workspace-1',
        messages: [],
      };
      const service = new AIRequestService(
        createClient({
          getHistories: vi.fn().mockResolvedValue([cloudSession]),
        })
      );

      await expect(
        service.getSession('workspace-1', 'session-1')
      ).resolves.toBe(cloudSession);
      expect(warning).toHaveBeenCalled();
      warning.mockRestore();
    }
  );

  test('degrades a throwing local read per session without dropping the cloud list', async () => {
    electronApis.localAI?.readChatTurns
      .mockRejectedValueOnce(new Error('IPC failed'))
      .mockResolvedValueOnce({ status: 'ok', turns: [] });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sessions = [
      { sessionId: 'session-1', workspaceId: 'workspace-1', messages: [] },
      { sessionId: 'session-2', workspaceId: 'workspace-1', messages: [] },
    ];
    const service = new AIRequestService(
      createClient({ getSessions: vi.fn().mockResolvedValue(sessions) })
    );

    await expect(service.getSessions('workspace-1')).resolves.toEqual(sessions);
    expect(warning).toHaveBeenCalledOnce();
    warning.mockRestore();
  });

  test('aborts and flushes the session before cloud and local deletion', async () => {
    const order: string[] = [];
    electronApis.localAI?.abortChatSession.mockImplementation(async () => {
      order.push('abort');
      return true;
    });
    electronApis.localAI?.clearChatTurns.mockImplementation(async () => {
      order.push('clear');
      return true;
    });
    const service = new AIRequestService(
      createClient({
        cleanupSessions: vi.fn().mockImplementation(async () => {
          order.push('cloud');
        }),
      })
    );

    await service.cleanupSessions({
      workspaceId: 'workspace-1',
      docId: 'doc-1',
      sessionIds: ['session-1'],
    });
    expect(order).toEqual(['abort', 'cloud', 'clear']);
  });

  test.each([false, null])(
    'fails cleanup when encrypted history deletion returns %s',
    async clearResult => {
      electronApis.localAI?.clearChatTurns.mockResolvedValue(clearResult);
      const service = new AIRequestService(createClient());

      await expect(
        service.cleanupSessions({
          workspaceId: 'workspace-1',
          docId: 'doc-1',
          sessionIds: ['session-1'],
        })
      ).rejects.toThrow('Failed to clear local AI chat history.');
    }
  );
});
