import type {
  WorkspaceTodoDocumentQueryResult,
  WorkspaceTodoItem,
} from '@affine/core/modules/workspace-todos';
import { describe, expect, test, vi } from 'vitest';

import {
  applyWorkspaceTodoDocumentResult,
  applyWorkspaceTodoItem,
  createWorkspaceTodoRecoveryReloadCoordinator,
  mergeWorkspaceTodoSnapshot,
  redactWorkspaceTodoDocuments,
  workspaceTodoNeedsRecoveryReload,
  workspaceTodoSnapshotPreserveDocIds,
} from './projection';

const item = (
  docId: string,
  blockId: string,
  checked = false
): WorkspaceTodoItem => ({
  ref: { workspaceId: 'ws', docId, blockId },
  text: `${docId}-${blockId}`,
  checked,
  docTitle: docId,
  editable: true,
  documentTagIds: [],
});

describe('Workspace Todos UI projection', () => {
  test('reconciles a recovered document only when the full projection is incomplete', () => {
    expect(workspaceTodoNeedsRecoveryReload('stale')).toBe(true);
    expect(workspaceTodoNeedsRecoveryReload('failed')).toBe(true);
    expect(workspaceTodoNeedsRecoveryReload('complete')).toBe(false);
    expect(workspaceTodoNeedsRecoveryReload('building')).toBe(false);
    expect(workspaceTodoNeedsRecoveryReload('truncated')).toBe(false);
    expect(workspaceTodoNeedsRecoveryReload(undefined)).toBe(false);
  });

  test('does not lose a second recovery while its trailing scan is still stale', async () => {
    let active = true;
    let completeness: 'stale' | 'complete' = 'stale';
    const pendingScans: Array<(value: 'stale' | 'complete') => void> = [];
    const requestFreshReload = vi.fn(
      () =>
        new Promise<'stale' | 'complete'>(resolve => {
          pendingScans.push(value => {
            completeness = value;
            resolve(value);
          });
        })
    );
    const coordinator = createWorkspaceTodoRecoveryReloadCoordinator({
      isActive: () => active,
      getCompleteness: () => completeness,
      getFullReload: () => null,
      requestFreshReload,
    });

    const first = coordinator.request();
    expect(requestFreshReload).toHaveBeenCalledTimes(1);
    const second = coordinator.request();
    pendingScans.shift()?.('stale');
    await Promise.resolve();
    expect(requestFreshReload).toHaveBeenCalledTimes(2);
    pendingScans.shift()?.('complete');
    await Promise.all([first, second]);
    expect(requestFreshReload).toHaveBeenCalledTimes(2);

    active = false;
    coordinator.reset();
  });

  test('waits for the current full scan before deciding recovery is complete', async () => {
    let completeness: 'complete' | 'stale' = 'complete';
    let finishFullReload!: () => void;
    const fullReload = new Promise<'stale'>(resolve => {
      finishFullReload = () => {
        completeness = 'stale';
        resolve('stale');
      };
    });
    const requestFreshReload = vi.fn(async () => {
      completeness = 'complete';
      return 'complete' as const;
    });
    const coordinator = createWorkspaceTodoRecoveryReloadCoordinator({
      isActive: () => true,
      getCompleteness: () => completeness,
      getFullReload: () => fullReload,
      requestFreshReload,
    });

    const recovery = coordinator.request();
    expect(requestFreshReload).not.toHaveBeenCalled();
    finishFullReload();
    await recovery;
    expect(requestFreshReload).toHaveBeenCalledTimes(1);
  });

  test('completing one Todo patches only that row and preserves every other document', () => {
    const original = [
      item('doc-a', 'a-1'),
      item('doc-a', 'a-2'),
      item('doc-b', 'b-1'),
    ];

    const optimistic = applyWorkspaceTodoItem(
      original,
      item('doc-a', 'a-1', true)
    );
    expect(optimistic.filter(todo => !todo.checked)).toMatchObject([
      { ref: { docId: 'doc-a', blockId: 'a-2' } },
      { ref: { docId: 'doc-b', blockId: 'b-1' } },
    ]);

    const authoritative: WorkspaceTodoDocumentQueryResult = {
      ok: true,
      items: [item('doc-a', 'a-1', true), item('doc-a', 'a-2')],
    };
    const refreshed = applyWorkspaceTodoDocumentResult(
      optimistic,
      'doc-a',
      authoritative
    );
    expect(refreshed.filter(todo => !todo.checked)).toMatchObject([
      { ref: { docId: 'doc-a', blockId: 'a-2' } },
      { ref: { docId: 'doc-b', blockId: 'b-1' } },
    ]);
  });

  test('retains the known snapshot through a transient sync failure', () => {
    const original = [item('doc-a', 'a-1'), item('doc-b', 'b-1')];
    const transient: WorkspaceTodoDocumentQueryResult = {
      ok: false,
      reason: 'sync-failed',
      failClosed: false,
    };

    expect(applyWorkspaceTodoDocumentResult(original, 'doc-a', transient)).toBe(
      original
    );
  });

  test('confirmed access loss redacts only the affected document', () => {
    const original = [item('doc-a', 'a-1'), item('doc-b', 'b-1')];
    const denied: WorkspaceTodoDocumentQueryResult = {
      ok: false,
      reason: 'no-permission',
      failClosed: true,
    };

    expect(applyWorkspaceTodoDocumentResult(original, 'doc-a', denied)).toEqual(
      [item('doc-b', 'b-1')]
    );
  });

  test('a full scan preserves only documents that changed or failed in-flight', () => {
    const current = [item('doc-a', 'old-a'), item('doc-b', 'old-b')];
    const scanned = [item('doc-b', 'new-b'), item('doc-c', 'new-c')];

    expect(
      mergeWorkspaceTodoSnapshot(current, scanned, new Set(['doc-a']))
    ).toMatchObject([
      { ref: { docId: 'doc-a', blockId: 'old-a' } },
      { ref: { docId: 'doc-b', blockId: 'new-b' } },
      { ref: { docId: 'doc-c', blockId: 'new-c' } },
    ]);
  });

  test('an in-flight full scan cannot overwrite a newer mutation outcome', () => {
    const startingDocumentRevision = 0;
    const startingDocumentOutcomeRevision = 0;
    const documentOutcomeRevisions = new Map<string, number>();
    const beforeMutation = [
      item('doc-a', 'a-1'),
      item('doc-a', 'a-2'),
      item('doc-b', 'b-1'),
    ];

    // The full scan captured the old unchecked document snapshot first.
    const oldFullSnapshot = [...beforeMutation];

    // The mutation completes while index confirmation keeps the full scan
    // in-flight. The UI records the document outcome before applying its row.
    documentOutcomeRevisions.set('doc-a', 1);
    const mutated = applyWorkspaceTodoItem(
      beforeMutation,
      item('doc-a', 'a-1', true)
    );

    const preserveDocIds = workspaceTodoSnapshotPreserveDocIds(
      startingDocumentRevision,
      startingDocumentOutcomeRevision,
      new Map(),
      documentOutcomeRevisions,
      new Set()
    );
    const resolved = mergeWorkspaceTodoSnapshot(
      mutated,
      oldFullSnapshot,
      preserveDocIds
    );

    expect(resolved).toHaveLength(3);
    expect(
      resolved.find(
        todo => todo.ref.docId === 'doc-a' && todo.ref.blockId === 'a-1'
      )
    ).toMatchObject({ checked: true });
    expect(
      resolved.find(
        todo => todo.ref.docId === 'doc-a' && todo.ref.blockId === 'a-2'
      )
    ).toMatchObject({ checked: false });
    expect(
      resolved.find(
        todo => todo.ref.docId === 'doc-b' && todo.ref.blockId === 'b-1'
      )
    ).toMatchObject({ checked: false });
  });

  test('a successful mutation upserts a row removed by an earlier fail-closed refresh', () => {
    const current = [item('doc-b', 'b-1')];
    const restored = applyWorkspaceTodoItem(
      current,
      item('doc-a', 'a-1', true)
    );

    expect(restored).toHaveLength(2);
    expect(
      restored.find(
        todo => todo.ref.docId === 'doc-a' && todo.ref.blockId === 'a-1'
      )
    ).toMatchObject({ checked: true });
    expect(
      restored.find(
        todo => todo.ref.docId === 'doc-b' && todo.ref.blockId === 'b-1'
      )
    ).toBeTruthy();
  });

  test('a full scan confirmed fail-closed result overrides a preserved document snapshot', () => {
    const preserved = [item('doc-a', 'a-1', true), item('doc-b', 'b-1')];

    expect(redactWorkspaceTodoDocuments(preserved, new Set(['doc-a']))).toEqual(
      [item('doc-b', 'b-1')]
    );
  });
});
