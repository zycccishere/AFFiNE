import type { LocalAIEvent, LocalAIStartRequest } from '../../shared/local-ai';
import {
  allocateLocalAIAttemptEpoch,
  clearLocalAIChatTurns,
  getLocalAIChatGeneration,
} from './chat-storage';
import { LocalAgentRunner } from './runner';

type LocalAIEventListener = (
  target: Electron.WebContents,
  event: LocalAIEvent
) => void;

type OwnerState = {
  sender: Electron.WebContents;
  requestIds: Set<string>;
  onDestroyed: () => void;
};

const listeners = new Set<LocalAIEventListener>();
const requestOwners = new Map<string, Electron.WebContents>();
const ownerStates = new Map<number, OwnerState>();
const sessionLifecycleOperations = new Map<string, Promise<void>>();

function sessionLifecycleKey(workspaceId: string, sessionId: string) {
  return JSON.stringify([workspaceId, sessionId]);
}

function enqueueSessionLifecycle<T>(
  workspaceId: string,
  sessionId: string,
  operation: () => Promise<T>
) {
  const key = sessionLifecycleKey(workspaceId, sessionId);
  const previous = sessionLifecycleOperations.get(key) ?? Promise.resolve();
  const result = previous.then(operation, operation);
  const barrier = result.then(
    () => undefined,
    () => undefined
  );
  sessionLifecycleOperations.set(key, barrier);
  barrier
    .finally(() => {
      if (sessionLifecycleOperations.get(key) === barrier) {
        sessionLifecycleOperations.delete(key);
      }
    })
    .catch(() => {});
  return result;
}

function isTerminal(event: LocalAIEvent) {
  return ['finish', 'error', 'aborted'].includes(event.type);
}

function emit(target: Electron.WebContents, event: LocalAIEvent) {
  for (const listener of listeners) {
    try {
      listener(target, event);
    } catch {
      // A failing event subscriber must not interrupt the runner or prevent
      // ownership cleanup for a sensitive request.
    }
  }
}

function releaseOwnership(requestId: string) {
  const sender = requestOwners.get(requestId);
  if (!sender) return;
  requestOwners.delete(requestId);

  const state = ownerStates.get(sender.id);
  if (!state || state.sender !== sender) return;
  state.requestIds.delete(requestId);
  if (state.requestIds.size > 0) return;

  sender.removeListener('destroyed', state.onDestroyed);
  ownerStates.delete(sender.id);
}

function claimOwnership(sender: Electron.WebContents, requestId: string) {
  let state = ownerStates.get(sender.id);
  if (state && state.sender !== sender) {
    for (const staleRequestId of state.requestIds) {
      requestOwners.delete(staleRequestId);
      localAgentRunner.abort(staleRequestId);
    }
    state.sender.removeListener('destroyed', state.onDestroyed);
    ownerStates.delete(sender.id);
    state = undefined;
  }

  if (!state) {
    const onDestroyed = () => {
      const current = ownerStates.get(sender.id);
      if (!current || current.sender !== sender) return;
      ownerStates.delete(sender.id);
      for (const ownedRequestId of current.requestIds) {
        requestOwners.delete(ownedRequestId);
        localAgentRunner.abort(ownedRequestId);
      }
      current.requestIds.clear();
    };
    state = { sender, requestIds: new Set(), onDestroyed };
    ownerStates.set(sender.id, state);
    sender.once('destroyed', onDestroyed);
  }

  state.requestIds.add(requestId);
  requestOwners.set(requestId, sender);
}

function deliverOwnedEvent(requestId: string, event: LocalAIEvent) {
  const sender = requestOwners.get(requestId);
  if (!sender || sender.isDestroyed()) return;
  try {
    emit(sender, event);
  } finally {
    if (isTerminal(event)) releaseOwnership(requestId);
  }
}

export const localAgentRunner = new LocalAgentRunner();

export async function startLocalAI(
  sender: Electron.WebContents,
  request: LocalAIStartRequest
) {
  return enqueueSessionLifecycle(
    request.workspaceId,
    request.sessionId,
    async () => {
      if (sender.isDestroyed()) {
        throw new Error(
          'The renderer that started this request was destroyed.'
        );
      }

      const storageGeneration = await getLocalAIChatGeneration(
        request.workspaceId,
        request.sessionId
      );
      const attemptEpoch = request.turn
        ? await allocateLocalAIAttemptEpoch(
            request.workspaceId,
            request.sessionId,
            request.turn.id,
            request.turn.attemptEpoch ?? 0
          )
        : undefined;
      request = {
        ...request,
        turn: request.turn
          ? { ...request.turn, attemptEpoch, storageGeneration }
          : request.turn,
      };
      let requestId: string | undefined;
      const pendingEvents: LocalAIEvent[] = [];
      const result = localAgentRunner.start(request, event => {
        if (!requestId) {
          pendingEvents.push(event);
          return;
        }
        deliverOwnedEvent(requestId, event);
      });
      requestId = result.requestId;

      if (sender.isDestroyed()) {
        localAgentRunner.abort(requestId);
        throw new Error(
          'The renderer that started this request was destroyed.'
        );
      }
      claimOwnership(sender, requestId);
      for (const event of pendingEvents) {
        deliverOwnedEvent(requestId, event);
      }
      return { ...result, storageGeneration, attemptEpoch };
    }
  );
}

export function abortLocalAI(sender: Electron.WebContents, requestId: string) {
  if (requestOwners.get(requestId) !== sender) return false;
  const aborted = localAgentRunner.abort(requestId);
  if (!aborted) releaseOwnership(requestId);
  return aborted;
}

export function submitLocalAIClientToolResult(
  sender: Electron.WebContents,
  requestId: string,
  toolCallId: string,
  result: unknown
) {
  if (requestOwners.get(requestId) !== sender) return false;
  return localAgentRunner.submitClientToolResult(requestId, toolCallId, result);
}

export async function abortLocalAISession(
  workspaceId: string,
  sessionId: string
) {
  await localAgentRunner.abortSession(workspaceId, sessionId);
}

export function clearLocalAIChatSession(
  workspaceId: string,
  sessionId: string
) {
  return enqueueSessionLifecycle(workspaceId, sessionId, async () => {
    await localAgentRunner.abortSession(workspaceId, sessionId);
    await clearLocalAIChatTurns(workspaceId, sessionId);
  });
}

export function onLocalAIEvent(listener: LocalAIEventListener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
