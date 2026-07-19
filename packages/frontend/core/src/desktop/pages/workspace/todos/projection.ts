import {
  type WorkspaceTodoDocumentQueryResult,
  type WorkspaceTodoItem,
  type WorkspaceTodosCompleteness,
} from '@affine/core/modules/workspace-todos';

import { sortWorkspaceTodos } from '../../../../modules/workspace-todos/query';

/** A recovered document can make an incomplete full projection authoritative. */
export const workspaceTodoNeedsRecoveryReload = (
  completeness: WorkspaceTodosCompleteness | undefined
) => completeness === 'stale' || completeness === 'failed';

type WorkspaceTodoRecoveryReloadCoordinatorOptions = {
  isActive: () => boolean;
  getCompleteness: () => WorkspaceTodosCompleteness | undefined;
  getFullReload: () => Promise<WorkspaceTodosCompleteness | undefined> | null;
  requestFreshReload: () => Promise<WorkspaceTodosCompleteness | undefined>;
};

/**
 * Coalesce recovery notifications without losing one that arrives while a
 * trailing full scan is still running. Each drain iteration consumes every
 * recovery observed before that iteration; a later recovery gets one more
 * convergence check, but only scans again if the projection remains stale.
 */
export const createWorkspaceTodoRecoveryReloadCoordinator = ({
  isActive,
  getCompleteness,
  getFullReload,
  requestFreshReload,
}: WorkspaceTodoRecoveryReloadCoordinatorOptions) => {
  let requested = 0;
  let completed = 0;
  let generation = 0;
  let drain: Promise<void> | null = null;

  const request = () => {
    requested++;
    if (drain) return drain;

    const currentGeneration = generation;
    let pending!: Promise<void>;
    pending = (async () => {
      while (
        isActive() &&
        currentGeneration === generation &&
        completed < requested
      ) {
        const requestedRevision = requested;
        const fullReload = getFullReload();
        if (fullReload) await fullReload;
        if (!isActive() || currentGeneration !== generation) break;
        if (workspaceTodoNeedsRecoveryReload(getCompleteness())) {
          await requestFreshReload();
        }
        if (currentGeneration !== generation) break;
        completed = requestedRevision;
      }
    })().finally(() => {
      if (drain === pending) drain = null;
    });
    drain = pending;
    return pending;
  };

  return {
    request,
    reset() {
      generation++;
      requested = 0;
      completed = 0;
      drain = null;
    },
  };
};

/** Merge a full scan without overwriting documents changed or unreadable in-flight. */
export const mergeWorkspaceTodoSnapshot = (
  current: WorkspaceTodoItem[],
  scanned: readonly WorkspaceTodoItem[],
  preserveDocIds: ReadonlySet<string>
) =>
  sortWorkspaceTodos([
    ...scanned.filter(item => !preserveDocIds.has(item.ref.docId)),
    ...current.filter(item => preserveDocIds.has(item.ref.docId)),
  ]);

/**
 * Resolve documents whose live projection changed after a full scan began.
 * Those documents must be kept from the live projection when the older full
 * snapshot arrives. Mutation outcomes are intentionally tracked alongside
 * per-document refresh outcomes so correctness does not depend on a later
 * updated-date notification.
 */
export const workspaceTodoSnapshotPreserveDocIds = (
  startingDocumentRevision: number,
  startingDocumentOutcomeRevision: number,
  dirtyDocumentRevisions: ReadonlyMap<string, number>,
  documentOutcomeRevisions: ReadonlyMap<string, number>,
  pendingDocumentIds: ReadonlySet<string>,
  resultPreserveDocIds: readonly string[] = []
) => {
  const preserveDocIds = new Set<string>(resultPreserveDocIds);
  for (const [docId, revision] of dirtyDocumentRevisions) {
    if (revision > startingDocumentRevision) preserveDocIds.add(docId);
  }
  for (const [docId, revision] of documentOutcomeRevisions) {
    if (revision > startingDocumentOutcomeRevision) preserveDocIds.add(docId);
  }
  for (const docId of pendingDocumentIds) preserveDocIds.add(docId);
  return preserveDocIds;
};

/**
 * Apply one authoritative document result without replacing the workspace
 * projection. A transient read failure deliberately returns the same snapshot.
 */
export const applyWorkspaceTodoDocumentResult = (
  current: WorkspaceTodoItem[],
  docId: string,
  result: WorkspaceTodoDocumentQueryResult
): WorkspaceTodoItem[] => {
  if (!result.ok) {
    return result.failClosed
      ? current.filter(item => item.ref.docId !== docId)
      : current;
  }

  return sortWorkspaceTodos([
    ...current.filter(item => item.ref.docId !== docId),
    ...result.items,
  ]);
};

/** Apply the mutation response to only its stable workspace/doc/block row. */
export const applyWorkspaceTodoItem = (
  current: WorkspaceTodoItem[],
  replacement: WorkspaceTodoItem
) => {
  let replaced = false;
  const next = current.map(item => {
    if (
      item.ref.docId === replacement.ref.docId &&
      item.ref.blockId === replacement.ref.blockId
    ) {
      replaced = true;
      return replacement;
    }
    return item;
  });
  if (!replaced) next.push(replacement);
  return sortWorkspaceTodos(next);
};

/** A full scan's confirmed access loss always overrides preserved snapshots. */
export const redactWorkspaceTodoDocuments = (
  current: readonly WorkspaceTodoItem[],
  failClosedDocIds: ReadonlySet<string>
) => current.filter(item => !failClosedDocIds.has(item.ref.docId));
