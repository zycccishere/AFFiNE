/* eslint-disable rxjs/finnish -- the in-memory storage mocks mirror production $ API names */
import { Framework } from '@toeverything/infra';
import { BehaviorSubject } from 'rxjs';
import { describe, expect, test, vi } from 'vitest';

import { WorkspaceService } from '../../workspace';
import { WorkspaceDBTable } from './table';

const createOrmTable = () => ({
  create: vi.fn(),
  update: vi.fn(),
  get: vi.fn(),
  get$: vi.fn(),
  find: vi.fn(),
  find$: vi.fn(),
  select: vi.fn(),
  select$: vi.fn(),
  keys: vi.fn(),
  delete: vi.fn(),
});

describe('WorkspaceDBTable storage lifecycle', () => {
  test('distinguishes a loaded empty table from a non-empty ready table', () => {
    const state = new BehaviorSubject({
      ready: false,
      loaded: false,
      updating: false,
      synced: false,
      syncing: true,
      syncRetrying: false,
      syncErrorMessage: null as string | null,
    });
    const docState = vi.fn(() => state);
    const framework = new Framework();
    framework
      .service(WorkspaceService, {
        workspace: { engine: { doc: { docState$: docState } } },
      } as unknown as WorkspaceService)
      .entity(WorkspaceDBTable, [WorkspaceService]);

    const table = framework.provider().createEntity(WorkspaceDBTable, {
      table: createOrmTable() as never,
      storageDocId: 'db$emptyTable',
    });

    expect(table.isLoaded$.value).toBe(false);
    expect(table.isReady$.value).toBe(false);
    expect(table.isSynchronized$.value).toBe(false);

    state.next({
      ...state.value,
      loaded: true,
      synced: true,
      syncing: true,
    });

    expect(docState).toHaveBeenCalledWith('db$emptyTable');
    expect(table.isLoaded$.value).toBe(true);
    expect(table.isReady$.value).toBe(false);
    expect(table.isSynchronized$.value).toBe(false);

    state.next({
      ...state.value,
      syncing: false,
      updating: true,
    });
    expect(table.isSynchronized$.value).toBe(false);

    state.next({
      ...state.value,
      updating: false,
    });
    expect(table.isSynchronized$.value).toBe(true);

    state.next({
      ...state.value,
      synced: false,
      syncErrorMessage: 'offline',
    });
    expect(table.isLoaded$.value).toBe(true);
    expect(table.isSynchronized$.value).toBe(false);
  });
});
