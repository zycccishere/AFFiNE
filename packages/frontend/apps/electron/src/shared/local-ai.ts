export const LOCAL_AI_MODELS = [
  'gpt-5.6-luna',
  'gpt-5.6-terra',
  'gpt-5.6-sol',
] as const;

export const LOCAL_AI_REASONING_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
] as const;

export const LOCAL_AI_UPDATE_DOCUMENT_SAFETY_LEVELS = [
  'strict',
  'compatible',
  'unrestricted',
] as const;

export type LocalAIModel = (typeof LOCAL_AI_MODELS)[number];
export type LocalAIReasoningEffort =
  (typeof LOCAL_AI_REASONING_EFFORTS)[number];
export type LocalAIUpdateDocumentSafety =
  (typeof LOCAL_AI_UPDATE_DOCUMENT_SAFETY_LEVELS)[number];

export type LocalAIInputContent =
  | { type: 'input_text'; text: string }
  | {
      type: 'input_image';
      image_url: string;
    };

export type LocalAIMessage = {
  role: 'system' | 'developer' | 'user' | 'assistant';
  content: string | LocalAIInputContent[];
};

export type LocalAIStoredTurn = {
  /** Stable local turn key. This is normally the createMessage submission ID. */
  id: string;
  /** Server-side submission ID, used only for explicit history de-duplication. */
  userMessageId?: string;
  /** Provider response ID, used only for explicit history de-duplication. */
  assistantMessageId?: string;
  userContent: string;
  assistantContent: string;
  /** Monotonic per-renderer attempt epoch; newer attempts supersede old flushes. */
  attemptEpoch?: number;
  /** Monotonic within an attempt; stale checkpoints are ignored. */
  checkpointSequence?: number;
  /** Storage generation returned by main when this request was accepted. */
  storageGeneration?: number;
  state?: 'streaming' | 'completed' | 'error' | 'aborted';
  failureMessage?: string;
  workspaceWriteAttempted?: boolean;
  /** Attempt epoch in which the first workspace mutation was authorized. */
  workspaceWriteAttemptEpoch?: number;
  /** Immutable generation settings used to retry this exact turn. */
  model?: LocalAIModel;
  reasoningEffort?: LocalAIReasoningEffort;
  updateDocumentSafety?: LocalAIUpdateDocumentSafety;
  workspaceToolPolicy?: {
    searchWorkspace?: boolean;
    readingDocs?: boolean;
  };
  /** True only when the original request had no attachment/action context. */
  retryable?: boolean;
  createdAt: string;
};

export type LocalAIChatReadResult =
  | { status: 'ok'; turns: LocalAIStoredTurn[] }
  | {
      status: 'unavailable';
      reason: 'encryption-unavailable' | 'read-failed' | 'too-large';
    }
  | { status: 'corrupt'; reason: 'decrypt-failed' };

export type LocalAITurnIdentity = {
  id: string;
  userMessageId?: string;
  createdAt: string;
  retryable?: boolean;
  attemptEpoch?: number;
  storageGeneration?: number;
};

export type LocalAIStartRequest = {
  /**
   * The renderer may allocate this before calling start so it can subscribe to
   * the event stream without racing the first event from the main process.
   */
  requestId?: string;
  /** Stable across checkpoints and safe retries of this exact user turn. */
  turn?: LocalAITurnIdentity;
  workspaceId: string;
  mcpEndpoint: string;
  sessionId: string;
  messageId?: string;
  retry?: boolean;
  contextId?: string;
  messages: LocalAIMessage[];
  model?: LocalAIModel;
  reasoningEffort?: LocalAIReasoningEffort;
  updateDocumentSafety?: LocalAIUpdateDocumentSafety;
  instructions?: string;
  promptName?: string;
  params?: Record<string, unknown>;
  useWorkspaceTools?: boolean;
  workspaceToolPolicy?: {
    searchWorkspace?: boolean;
    readingDocs?: boolean;
  };
};

export type LocalAIStartResult = {
  requestId: string;
  storageGeneration: number;
  /** Main-process allocated, durable attempt epoch for this turn. */
  attemptEpoch?: number;
};

export type LocalAIConfig = {
  enabled: boolean;
  configured: boolean;
  defaultModel: LocalAIModel;
  defaultReasoningEffort: LocalAIReasoningEffort;
  models: readonly LocalAIModel[];
  reasoningEfforts: readonly LocalAIReasoningEffort[];
};

type LocalAIEventBase = {
  requestId: string;
  sequence: number;
};

export type LocalAIEvent = LocalAIEventBase &
  (
    | {
        type: 'start';
        model: LocalAIModel;
        reasoningEffort: LocalAIReasoningEffort;
        serverPersistence?: boolean;
      }
    | { type: 'text-delta'; textDelta: string }
    | { type: 'reasoning-delta'; textDelta: string }
    | {
        type: 'tool-call';
        toolCallId: string;
        toolName: string;
        args: Record<string, unknown>;
        /** Main persisted and authorized this workspace mutation. */
        workspaceWriteAuthorized?: boolean;
      }
    | {
        type: 'tool-result';
        toolCallId: string;
        toolName: string;
        args: Record<string, unknown>;
        result: unknown;
      }
    | {
        type: 'finish';
        responseId?: string;
        usage?: Record<string, unknown>;
        persisted?: boolean;
      }
    | { type: 'aborted' }
    | { type: 'error'; message: string; code?: string }
  );
