import type { ChatContextValue } from '../components/ai-chat-content';

export type PendingWorkspaceChatRequest = {
  context: Partial<ChatContextValue>;
  input?: string;
  send: boolean;
};

const pendingWorkspaceContexts = new Map<string, PendingWorkspaceChatRequest>();

/** Carries an already-extracted editor selection across a virtual-page route. */
export function setPendingWorkspaceChatContext(
  workspaceId: string,
  request: PendingWorkspaceChatRequest
) {
  pendingWorkspaceContexts.set(workspaceId, request);
}

export function takePendingWorkspaceChatContext(workspaceId: string) {
  const context = pendingWorkspaceContexts.get(workspaceId);
  pendingWorkspaceContexts.delete(workspaceId);
  return context;
}
