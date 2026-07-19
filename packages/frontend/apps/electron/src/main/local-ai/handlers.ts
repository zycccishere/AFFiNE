import { safeStorage } from 'electron';

import type { LocalAIStartRequest } from '../../shared/local-ai';
import type { NamespaceHandlers } from '../type';
import { readLocalAIChatTurns, storeLocalAIChatTurn } from './chat-storage';
import { getLocalAIConfig } from './config';
import {
  clearMcpCredential,
  hasMcpCredential,
  type McpCredentialMetadata,
  storeMcpCredential,
} from './mcp-credential-storage';
import {
  abortLocalAI,
  abortLocalAISession,
  clearLocalAIChatSession,
  startLocalAI,
  submitLocalAIClientToolResult,
} from './runtime';

export const localAIHandlers = {
  getConfig: async () => ({
    ...getLocalAIConfig(),
    mcpCredentialStorageSupported: safeStorage.isEncryptionAvailable(),
  }),
  hasMcpCredential: async (_e, workspaceId: string, mcpEndpoint: string) =>
    hasMcpCredential(workspaceId, mcpEndpoint),
  storeMcpCredential: async (
    _e,
    workspaceId: string,
    mcpEndpoint: string,
    token: string,
    metadata: McpCredentialMetadata
  ) => {
    storeMcpCredential(workspaceId, mcpEndpoint, token, metadata);
    return true;
  },
  clearMcpCredential: async (_e, workspaceId: string) => {
    clearMcpCredential(workspaceId);
    return true;
  },
  readChatTurns: async (_e, workspaceId: string, sessionId: string) =>
    readLocalAIChatTurns(workspaceId, sessionId),
  storeChatTurn: async (
    _e,
    workspaceId: string,
    sessionId: string,
    turn: Parameters<typeof storeLocalAIChatTurn>[2]
  ) => {
    return storeLocalAIChatTurn(workspaceId, sessionId, turn);
  },
  abortChatSession: async (_e, workspaceId: string, sessionId: string) => {
    await abortLocalAISession(workspaceId, sessionId);
    return true;
  },
  clearChatTurns: async (_e, workspaceId: string, sessionId: string) => {
    await clearLocalAIChatSession(workspaceId, sessionId);
    return true;
  },
  start: async (e, request: LocalAIStartRequest) =>
    startLocalAI(e.sender, request),
  submitClientToolResult: async (
    e,
    requestId: string,
    toolCallId: string,
    result: unknown
  ) => submitLocalAIClientToolResult(e.sender, requestId, toolCallId, result),
  abort: async (e, requestId: string) => abortLocalAI(e.sender, requestId),
} satisfies NamespaceHandlers;
