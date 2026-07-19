import type { NbstoreService } from '@affine/core/modules/storage';
import {
  apis,
  type LocalAIChatReadResult,
  type LocalAIStoredTurn,
} from '@affine/electron-api';
import {
  ContextCategories,
  type CopilotChatHistoryFragment,
  type getCopilotHistoriesQuery,
  type GraphQLQuery,
  type QueryChatSessionsInput,
  type QueryOptions,
  type QueryResponse,
  type RequestOptions,
  type UpdateChatSessionInput,
} from '@affine/graphql';
import { Subject } from 'rxjs';

import type { ActionEventType } from '../../provider';
import {
  type AIActionId,
  type AIActionOptions,
  getActionDefinition,
  resolveDefinitionValue,
} from './action-definitions';
import {
  CopilotClient,
  type CopilotClient as CopilotClientType,
} from './copilot-client';
import { isLocalAIModel } from './local-ai-transport';
import type { LocalWorkspaceToolExecutor } from './local-workspace-tools';
import { textToText, toImage } from './message-transport';

export type { LocalWorkspaceToolExecutor } from './local-workspace-tools';

type CreateSessionOptions = BlockSuitePresets.AICreateSessionOptions;

export type LocalWorkspaceContext = {
  documents: Array<{
    docId: string;
    title: string;
    createdAt?: string;
    updatedAt?: string;
  }>;
  documentsTruncated?: boolean;
  currentDocument?: {
    docId: string;
    title: string;
    markdown: string;
    truncated?: boolean;
    markdownReplacementCompatible?: boolean;
    markdownReplacementIncompatibilities?: string[];
  };
};

export type LocalWorkspaceContextProvider = (input: {
  workspaceId: string;
  docId?: string;
  toolsConfig?: {
    searchWorkspace?: boolean;
    readingDocs?: boolean;
  };
}) => Promise<LocalWorkspaceContext>;

function normalizeLocalWorkspaceToolsConfig(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const config = value as Record<string, unknown>;
  return {
    searchWorkspace:
      typeof config.searchWorkspace === 'boolean'
        ? config.searchWorkspace
        : undefined,
    readingDocs:
      typeof config.readingDocs === 'boolean' ? config.readingDocs : undefined,
  };
}

function isElectronBuild() {
  return BUILD_CONFIG.isElectron;
}

function localTurnUserMessage(turn: LocalAIStoredTurn) {
  return {
    id: turn.userMessageId ?? turn.id,
    role: 'user' as const,
    content: turn.userContent,
    attachments: null,
    createdAt: turn.createdAt,
    streamObjects: null,
  };
}

function localTurnAssistantMessage(turn: LocalAIStoredTurn) {
  const timestamp = Date.parse(turn.createdAt);
  const completed = turn.state === 'completed';
  const marker = turn.workspaceWriteAttempted
    ? 'local-write'
    : completed && turn.retryable
      ? 'local-retry'
      : 'local';
  const recoveryNotice =
    turn.state === undefined
      ? 'This response was restored from legacy history without a completion state.'
      : turn.state === 'streaming'
        ? 'Recovered unfinished local response.'
        : turn.state === 'aborted'
          ? 'This local response was stopped before completion.'
          : turn.state === 'error'
            ? `This local response failed${turn.failureMessage ? `: ${turn.failureMessage}` : '.'}`
            : '';
  return {
    // The marker keeps the body in the normal text renderer and communicates
    // whether a restored response has enough context for a safe retry.
    id: `${marker}:${turn.id}:assistant`,
    role: 'assistant' as const,
    content: recoveryNotice
      ? `${turn.assistantContent}${turn.assistantContent ? '\n\n' : ''}[${recoveryNotice}]`
      : turn.assistantContent,
    attachments: null,
    createdAt: new Date(timestamp + 1).toISOString(),
    streamObjects: null,
    ...(marker === 'local-retry'
      ? {
          localRetryConfig: {
            modelId: turn.model,
            reasoningEffort: turn.reasoningEffort,
            updateDocumentSafety: turn.updateDocumentSafety,
            toolsConfig: turn.workspaceToolPolicy,
          },
        }
      : {}),
  };
}

function mergeLocalMessages(
  cloudMessages: CopilotChatHistoryFragment['messages'],
  turns: LocalAIStoredTurn[]
) {
  const cloudMessageIds = new Set(
    cloudMessages
      .map(message => message.id)
      .filter((id): id is string => typeof id === 'string')
  );
  const turnsByUserId = new Map<string, LocalAIStoredTurn[]>();
  for (const turn of turns) {
    const userId = turn.userMessageId ?? turn.id;
    const grouped = turnsByUserId.get(userId) ?? [];
    grouped.push(turn);
    turnsByUserId.set(userId, grouped);
  }

  const merged: CopilotChatHistoryFragment['messages'] = [];
  const placed = new Set<string>();
  for (const message of cloudMessages) {
    merged.push(message);
    if (message.role !== 'user' || typeof message.id !== 'string') continue;
    for (const turn of turnsByUserId.get(message.id) ?? []) {
      placed.add(turn.id);
      if (
        !turn.assistantMessageId ||
        !cloudMessageIds.has(turn.assistantMessageId)
      ) {
        merged.push(localTurnAssistantMessage(turn));
      }
    }
  }

  for (const turn of turns) {
    if (placed.has(turn.id)) continue;
    const userId = turn.userMessageId ?? turn.id;
    if (!cloudMessageIds.has(userId)) {
      merged.push(localTurnUserMessage(turn));
    }
    if (
      !turn.assistantMessageId ||
      !cloudMessageIds.has(turn.assistantMessageId)
    ) {
      merged.push(localTurnAssistantMessage(turn));
    }
  }
  return merged;
}

async function mergeLocalChatTurns(
  session: CopilotChatHistoryFragment | null,
  workspaceId: string
) {
  if (!session || !isElectronBuild() || !apis?.localAI) return session;
  let storedTurns: LocalAIChatReadResult;
  try {
    storedTurns = await apis.localAI.readChatTurns(
      workspaceId,
      session.sessionId
    );
  } catch (error) {
    console.warn(
      'Failed to read encrypted local AI history; using cloud history.',
      {
        sessionId: session.sessionId,
        error,
      }
    );
    return session;
  }
  if (storedTurns.status === 'unavailable') {
    console.warn(
      'Encrypted local AI history is unavailable; using cloud history.',
      {
        sessionId: session.sessionId,
        reason: storedTurns.reason,
      }
    );
    return session;
  }
  if (storedTurns.status === 'corrupt') {
    console.warn(
      'Encrypted local AI history is corrupt; using cloud history.',
      {
        sessionId: session.sessionId,
        reason: storedTurns.reason,
      }
    );
    return session;
  }
  const turns = storedTurns.turns;
  if (!turns.length) return session;
  return {
    ...session,
    messages: mergeLocalMessages(session.messages, turns),
  } as CopilotChatHistoryFragment;
}

async function mergeLocalChatSessions(
  sessions: CopilotChatHistoryFragment[] | null | undefined,
  workspaceId: string
) {
  if (!sessions) return sessions;
  const merged = await Promise.all(
    sessions.map(session => mergeLocalChatTurns(session, workspaceId))
  );
  return merged.filter(
    (session): session is CopilotChatHistoryFragment => session !== null
  );
}

export type AIRequestActionEvent = {
  action: AIActionId;
  options: AIActionOptions;
  event: ActionEventType;
};

export class AIRequestService {
  private lastActionSessionId = '';
  private readonly actionHistory: {
    action: AIActionId;
    options: AIActionOptions;
  }[] = [];
  readonly actionEvents$ = new Subject<AIRequestActionEvent>();

  constructor(
    readonly client: CopilotClientType,
    private readonly localWorkspaceContextProvider?: LocalWorkspaceContextProvider,
    private readonly localWorkspaceToolExecutor?: LocalWorkspaceToolExecutor
  ) {}

  isReady() {
    return true;
  }

  async createSession(options: CreateSessionOptions) {
    if (options.sessionId) return options.sessionId;
    if (options.retry) return this.lastActionSessionId;
    return this.client.createSession({
      workspaceId: options.workspaceId,
      docId: options.docId,
      promptName: options.promptName,
      pinned: options.pinned,
      reuseLatestChat: options.reuseLatestChat,
    });
  }

  async createSessionWithHistory(options: CreateSessionOptions) {
    if (!options.sessionId && !options.retry) {
      return this.client.createSessionWithHistory({
        workspaceId: options.workspaceId,
        docId: options.docId,
        promptName: options.promptName,
        pinned: options.pinned,
        reuseLatestChat: options.reuseLatestChat,
      });
    }

    const sessionId = await this.createSession(options);
    if (!sessionId) return undefined;
    return this.getSession(options.workspaceId, sessionId);
  }

  getSession(workspaceId: string, sessionId: string) {
    return this.client
      .getHistories(workspaceId, {}, undefined, {
        sessionId,
        withMessages: true,
      } as RequestOptions<
        typeof getCopilotHistoriesQuery
      >['variables']['options'])
      .then(
        histories =>
          (histories?.[0] ?? null) as CopilotChatHistoryFragment | null
      )
      .then(session => mergeLocalChatTurns(session, workspaceId));
  }

  getSessions(
    workspaceId: string,
    docId?: string,
    options?: QueryChatSessionsInput,
    signal?: AbortSignal
  ) {
    return this.client
      .getSessions(
        workspaceId,
        {},
        docId,
        { ...options, withMessages: true },
        signal
      )
      .then(sessions =>
        mergeLocalChatSessions(
          sessions as CopilotChatHistoryFragment[] | null | undefined,
          workspaceId
        )
      );
  }

  getRecentSessions(workspaceId: string, limit?: number, offset?: number) {
    return this.client
      .getHistories(workspaceId, { first: limit, offset }, undefined, {
        action: false,
        fork: false,
        sessionOrder: 'desc',
        withMessages: true,
      } as RequestOptions<
        typeof getCopilotHistoriesQuery
      >['variables']['options'])
      .then(sessions =>
        mergeLocalChatSessions(
          sessions as CopilotChatHistoryFragment[] | null | undefined,
          workspaceId
        )
      );
  }

  updateSession(options: UpdateChatSessionInput) {
    return this.client.updateSession(options);
  }

  async cleanupSessions(input: {
    workspaceId: string;
    docId: string | undefined;
    sessionIds: string[];
  }) {
    const localAI = apis?.localAI;
    if (
      isElectronBuild() &&
      localAI &&
      typeof localAI.abortChatSession === 'function'
    ) {
      await Promise.all(
        input.sessionIds.map(sessionId =>
          localAI.abortChatSession(input.workspaceId, sessionId)
        )
      );
    }
    const result = await this.client.cleanupSessions(input);
    if (isElectronBuild() && localAI) {
      await Promise.all(
        input.sessionIds.map(sessionId =>
          localAI.clearChatTurns(input.workspaceId, sessionId).then(cleared => {
            if (!cleared) {
              throw new Error('Failed to clear local AI chat history.');
            }
          })
        )
      );
    }
    return result;
  }

  histories = {
    actions: async (
      workspaceId: string,
      docId: string
    ): Promise<BlockSuitePresets.AIHistory[]> => {
      return ((await this.client.getHistories(workspaceId, {}, docId, {
        action: true,
        withPrompt: true,
        withMessages: true,
      } as RequestOptions<
        typeof getCopilotHistoriesQuery
      >['variables']['options'])) ?? []) as BlockSuitePresets.AIHistory[];
    },
    chats: async (
      workspaceId: string,
      sessionId: string,
      _docId?: string
    ): Promise<BlockSuitePresets.AIHistory[]> => {
      const session = await this.getSession(workspaceId, sessionId);
      return (session ? [session] : []) as BlockSuitePresets.AIHistory[];
    },
    cleanup: async (
      workspaceId: string,
      docId: string | undefined,
      sessionIds: string[]
    ) => {
      await this.cleanupSessions({ workspaceId, docId, sessionIds });
    },
    ids: async (
      workspaceId: string,
      docId?: string,
      options?: RequestOptions<
        typeof getCopilotHistoriesQuery
      >['variables']['options']
    ): Promise<BlockSuitePresets.AIHistoryIds[]> => {
      return (await this.client.getHistoryIds(
        workspaceId,
        {},
        docId,
        options
      )) as unknown as BlockSuitePresets.AIHistoryIds[];
    },
  };

  context = {
    createContext: (workspaceId: string, sessionId: string) =>
      this.client.createContext(workspaceId, sessionId),
    getContextId: (workspaceId: string, sessionId: string) =>
      this.client.getContextId(workspaceId, sessionId),
    addContextDoc: (options: { contextId: string; docId: string }) =>
      this.client.addContextDoc(options),
    removeContextDoc: (options: { contextId: string; docId: string }) =>
      this.client.removeContextDoc(options),
    addContextFile: (
      file: File,
      options: Parameters<CopilotClient['addContextFile']>[1]
    ) => this.client.addContextFile(file, options),
    removeContextFile: (options: { contextId: string; fileId: string }) =>
      this.client.removeContextFile(options),
    addContextTag: (options: {
      contextId: string;
      tagId: string;
      docIds: string[];
    }) =>
      this.client.addContextCategory({
        contextId: options.contextId,
        type: ContextCategories.Tag,
        categoryId: options.tagId,
        docs: options.docIds,
      }),
    removeContextTag: (options: { contextId: string; tagId: string }) =>
      this.client.removeContextCategory({
        contextId: options.contextId,
        type: ContextCategories.Tag,
        categoryId: options.tagId,
      }),
    addContextCollection: (options: {
      contextId: string;
      collectionId: string;
      docIds: string[];
    }) =>
      this.client.addContextCategory({
        contextId: options.contextId,
        type: ContextCategories.Collection,
        categoryId: options.collectionId,
        docs: options.docIds,
      }),
    removeContextCollection: (options: {
      contextId: string;
      collectionId: string;
    }) =>
      this.client.removeContextCategory({
        contextId: options.contextId,
        type: ContextCategories.Collection,
        categoryId: options.collectionId,
      }),
    getContextDocsAndFiles: (
      workspaceId: string,
      sessionId: string,
      contextId: string
    ) => this.client.getContextDocsAndFiles(workspaceId, sessionId, contextId),
    matchContext: (
      content: string,
      contextId?: string,
      workspaceId?: string,
      limit?: number,
      scopedThreshold?: number,
      threshold?: number
    ) =>
      this.client.matchContext(
        content,
        contextId,
        workspaceId,
        limit,
        scopedThreshold,
        threshold
      ),
    addContextBlob: (options: { blobId: string; contextId: string }) =>
      this.client.addContextBlob({
        contextId: options.contextId,
        blobId: options.blobId,
      }),
    removeContextBlob: (options: { blobId: string; contextId: string }) =>
      this.client.removeContextBlob({
        contextId: options.contextId,
        blobId: options.blobId,
      }),
    pollContextDocsAndFiles: async (
      workspaceId: string,
      sessionId: string,
      contextId: string,
      onPoll: (
        result: BlockSuitePresets.AIDocsAndFilesContext | undefined
      ) => void,
      abortSignal: AbortSignal
    ) => {
      let attempts = 0;
      const minInterval = 1000;
      const maxInterval = 30 * 1000;

      while (!abortSignal.aborted) {
        const result = await this.client.getContextDocsAndFiles(
          workspaceId,
          sessionId,
          contextId
        );
        onPoll(result);
        const interval = Math.min(
          minInterval * Math.pow(1.5, attempts),
          maxInterval
        );
        attempts++;
        await new Promise(resolve => setTimeout(resolve, interval));
      }
    },
    pollEmbeddingStatus: async (
      workspaceId: string,
      onPoll: (
        result: Awaited<ReturnType<CopilotClientType['getEmbeddingStatus']>>
      ) => void,
      abortSignal: AbortSignal
    ) => {
      const interval = 10 * 1000;
      while (!abortSignal.aborted) {
        onPoll(await this.client.getEmbeddingStatus(workspaceId));
        await new Promise(resolve => setTimeout(resolve, interval));
      }
    },
  };

  forkChat(options: BlockSuitePresets.AIForkChatSessionOptions) {
    return this.client.forkSession(options);
  }

  reportLastAction(event: ActionEventType, host?: unknown) {
    const lastAction = host
      ? this.actionHistory.findLast(item => item.options.host === host)
      : this.actionHistory.at(-1);
    if (!lastAction) return;
    this.actionEvents$.next({
      action: lastAction.action,
      options: lastAction.options,
      event,
    });
  }

  private wrapTextStream(
    stream: AsyncIterable<string>,
    id: AIActionId,
    options: AIActionOptions
  ): AsyncIterable<string> {
    const actionEvents$ = this.actionEvents$;
    return {
      async *[Symbol.asyncIterator]() {
        try {
          yield* stream;
          actionEvents$.next({ action: id, options, event: 'finished' });
        } catch (error) {
          actionEvents$.next({ action: id, options, event: 'error' });
          throw error;
        }
      },
    };
  }

  async executeAction(id: AIActionId, options: AIActionOptions) {
    this.actionHistory.push({ action: id, options });
    if (this.actionHistory.length > 10) {
      this.actionHistory.shift();
    }
    this.actionEvents$.next({ action: id, options, event: 'started' });
    const definition = getActionDefinition(id);
    definition.validate?.(options);
    const promptName = resolveDefinitionValue(
      definition.promptName,
      options
    ) as CreateSessionOptions['promptName'];
    const sessionId = await this.createSession({
      promptName,
      ...options,
    } as CreateSessionOptions);
    this.lastActionSessionId = sessionId;

    const actionId = resolveDefinitionValue(definition.actionId, options);
    const actionVersion = resolveDefinitionValue(
      definition.actionVersion,
      options
    );
    let params = definition.buildParams?.(options);
    const localModelSelected =
      isElectronBuild() &&
      (typeof options.modelId !== 'string' || isLocalAIModel(options.modelId));
    if (
      id === 'chat' &&
      localModelSelected &&
      this.localWorkspaceContextProvider &&
      typeof options.workspaceId === 'string'
    ) {
      try {
        const localWorkspace = await this.localWorkspaceContextProvider({
          workspaceId: options.workspaceId,
          docId: typeof options.docId === 'string' ? options.docId : undefined,
          toolsConfig: normalizeLocalWorkspaceToolsConfig(options.toolsConfig),
        });
        params = { ...params, localWorkspace };
      } catch (error) {
        console.warn(
          'Failed to collect local workspace context for AI.',
          error
        );
      }
    }

    const transportOptions = {
      ...options,
      client: this.client,
      sessionId,
      promptName,
      content: definition.buildContent?.(options) ?? options.input,
      params,
      timeout: definition.timeout,
      endpoint: definition.endpoint,
      actionId,
      actionVersion,
      localWorkspaceToolExecutor: this.localWorkspaceToolExecutor,
    };

    const stream =
      definition.responseType === 'image'
        ? toImage(transportOptions)
        : textToText(transportOptions);
    return this.wrapTextStream(stream as AsyncIterable<string>, id, options);
  }
}

export function createAIRequestService(
  gql: <Query extends GraphQLQuery>(
    options: QueryOptions<Query>
  ) => Promise<QueryResponse<Query>>,
  eventSource: (
    url: string,
    eventSourceInitDict?: EventSourceInit
  ) => EventSource,
  realtime: Pick<NbstoreService['realtime'], 'request'>,
  baseUrl?: string,
  localWorkspaceContextProvider?: LocalWorkspaceContextProvider,
  localWorkspaceToolExecutor?: LocalWorkspaceToolExecutor
) {
  return new AIRequestService(
    new CopilotClient(gql, eventSource, realtime, baseUrl),
    localWorkspaceContextProvider,
    localWorkspaceToolExecutor
  );
}
