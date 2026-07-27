/* eslint-disable rxjs/finnish -- the in-memory ORM mock mirrors production $ method names */
import { createORMClient, Framework, YjsDBAdapter } from '@toeverything/infra';
import { BehaviorSubject, of } from 'rxjs';
import { describe, expect, test } from 'vitest';
import { Doc as YDoc } from 'yjs';

import { WorkspaceDBService } from '../db';
import { AFFiNE_WORKSPACE_DB_SCHEMA } from '../db/schema';
import { WorkspaceService } from '../workspace';
import {
  TagJournalRegistryCorruptError,
  TagJournalRegistrySyncTimeoutError,
} from './errors';
import { getTagJournalSectionIdentity } from './identity';
import { TagJournalSectionRegistry } from './registry';
import type { TagJournalSectionRecord } from './types';

const validRecord = (): TagJournalSectionRecord => {
  const identity = getTagJournalSectionIdentity(
    'workspace-1',
    'tag-1',
    '2026-07-16'
  );
  return {
    version: 1,
    ...identity,
    tagId: 'tag-1',
    dateKey: '2026-07-16',
    timezone: 'Asia/Shanghai',
    state: 'active',
    createdAt: 1,
    updatedAt: 1,
  };
};

function createRegistry(
  initial: Record<string, unknown>[] = [],
  initiallyReady = true
) {
  const records = new Map(
    initial.map(record => [record.sectionId as string, { ...record }])
  );
  const ready$ = new BehaviorSubject(initiallyReady);
  const loaded$ = new BehaviorSubject(initiallyReady);
  const synchronized$ = new BehaviorSubject(initiallyReady);
  const syncErrorMessage$ = new BehaviorSubject<string | null>(null);
  const table = {
    isReady$: ready$,
    isLoaded$: loaded$,
    isSynchronized$: synchronized$,
    syncErrorMessage$,
    get: (id: string) => records.get(id) ?? null,
    get$: (id: string) => of(records.get(id) ?? null),
    find: (query: Record<string, unknown> = {}) =>
      Array.from(records.values()).filter(record =>
        Object.entries(query).every(([key, value]) => record[key] === value)
      ),
    find$: (query: Record<string, unknown>) => of(table.find(query)),
    create: (record: Record<string, unknown>) => {
      records.set(record.sectionId as string, { ...record });
      return record;
    },
    update: (id: string, patch: Record<string, unknown>) => {
      // Production's ORM update validator omits `undefined` patch fields;
      // it does not delete an existing Yjs field. A nullable optional field
      // must be explicitly set to `null` to clear its domain value.
      const validatedPatch = Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined)
      );
      const next = { ...records.get(id), ...validatedPatch };
      records.set(id, next);
    },
    delete: (id: string) => records.delete(id),
  };
  const dbService = { db: { tagJournalSections: table } };
  const workspaceService = {
    workspace: {
      id: 'workspace-1',
    },
  };
  const framework = new Framework();
  framework
    .service(WorkspaceDBService, dbService as unknown as WorkspaceDBService)
    .service(WorkspaceService, workspaceService as unknown as WorkspaceService)
    .store(TagJournalSectionRegistry, [WorkspaceDBService, WorkspaceService]);
  return {
    loaded$,
    ready$,
    records,
    registry: framework.provider().get(TagJournalSectionRegistry),
    synchronized$,
    syncErrorMessage$,
  };
}

function createYjsRegistry() {
  const schema = {
    tagJournalSections: AFFiNE_WORKSPACE_DB_SCHEMA.tagJournalSections,
  } as const;
  const docs = new Map<string, YDoc>();
  const Client = createORMClient(schema);
  const client = new Client(
    new YjsDBAdapter(schema, {
      getDoc(guid) {
        let doc = docs.get(guid);
        if (!doc) {
          doc = new YDoc({ guid });
          docs.set(guid, doc);
        }
        return doc;
      },
    })
  );
  const loaded$ = new BehaviorSubject(true);
  const synchronized$ = new BehaviorSubject(true);
  const syncErrorMessage$ = new BehaviorSubject<string | null>(null);
  const table = Object.assign(client.tagJournalSections, {
    isReady$: loaded$,
    isLoaded$: loaded$,
    isSynchronized$: synchronized$,
    syncErrorMessage$,
  });
  const dbService = { db: { tagJournalSections: table } };
  const workspaceService = { workspace: { id: 'workspace-1' } };
  const framework = new Framework();
  framework
    .service(WorkspaceDBService, dbService as unknown as WorkspaceDBService)
    .service(WorkspaceService, workspaceService as unknown as WorkspaceService)
    .store(TagJournalSectionRegistry, [WorkspaceDBService, WorkspaceService]);
  return {
    docs,
    registry: framework.provider().get(TagJournalSectionRegistry),
    table,
  };
}

describe('TagJournalSectionRegistry validation', () => {
  test('reports current table loading without treating it as missing', () => {
    const harness = createRegistry([], false);
    const states: string[] = [];
    const subscription = harness.registry
      .recordState$('missing')
      .subscribe(state => states.push(state.status));

    expect(states.at(-1)).toBe('loading');
    harness.loaded$.next(true);
    expect(states.at(-1)).toBe('ready');
    harness.loaded$.next(false);
    expect(states.at(-1)).toBe('loading');

    const freshWorkspace = createRegistry([], false);
    expect(freshWorkspace.registry.hydrationReady$.value).toBe(false);
    subscription.unsubscribe();
  });

  test('waits for registry hydration and times out with a retryable error', async () => {
    const pending = createRegistry([], false);
    const ready = pending.registry.waitUntilReady(100);
    pending.loaded$.next(true);
    await expect(ready).resolves.toBeUndefined();

    const stalled = createRegistry([], false);
    await expect(stalled.registry.waitUntilReady(1)).rejects.toThrow(
      'Tag Journal is still loading. Please try again.'
    );
  });

  test('treats a loaded empty table as hydrated before its first write', () => {
    const empty = createRegistry([], false);
    expect(empty.registry.isReady).toBe(false);
    expect(empty.ready$.value).toBe(false);

    empty.loaded$.next(true);

    expect(empty.registry.isReady).toBe(true);
    expect(empty.registry.queryByTag('tag-1')).toEqual([]);
    empty.registry.createOrVerify(validRecord());
    expect(empty.registry.queryByTag('tag-1')).toHaveLength(1);
  });

  test('waits for current synchronization before destructive operations', async () => {
    const pending = createRegistry([], false);
    pending.loaded$.next(true);
    pending.registry.bootstrapSynchronization();
    expect(
      pending.records.has('__affine_tag_journal_registry_bootstrap_v1__')
    ).toBe(false);
    const synchronized = pending.registry.waitUntilSynchronized(100);
    pending.synchronized$.next(true);
    await expect(synchronized).resolves.toBeUndefined();
  });

  test('reports a sanitized auth sync failure without waiting for timeout', async () => {
    const harness = createRegistry([], true);
    harness.synchronized$.next(false);
    harness.syncErrorMessage$.next('AUTH_SESSION_TEMPORARILY_UNAVAILABLE');

    await expect(
      harness.registry.waitUntilSynchronized(10_000)
    ).rejects.toMatchObject({
      name: 'TagJournalRegistrySyncError',
      reason: 'auth-session-unavailable',
    });
  });

  test.each([
    [
      'Auth session service is temporarily unavailable.',
      'auth-session-unavailable',
    ],
    ['REFRESH_TOKEN_INVALID', 'auth-session-unavailable'],
    ['Network error: socket disconnected', 'offline'],
    [
      'You do not have permission to access this workspace',
      'permission-denied',
    ],
    ['You are not allowed to access this workspace', 'permission-denied'],
  ])('sanitizes real sync message %s', async (message, reason) => {
    const harness = createRegistry([], true);
    harness.synchronized$.next(false);
    harness.syncErrorMessage$.next(message);

    await expect(
      harness.registry.waitUntilSynchronized(10_000)
    ).rejects.toMatchObject({ reason });
  });

  test('distinguishes synchronization timeout from local hydration', async () => {
    const harness = createRegistry([], true);
    harness.synchronized$.next(false);

    await expect(
      harness.registry.waitUntilSynchronized(5)
    ).rejects.toBeInstanceOf(TagJournalRegistrySyncTimeoutError);
  });

  test('accepts a complete deterministic workspace-scoped record', () => {
    const record = validRecord();
    const { registry } = createRegistry([record]);
    expect(registry.get(record.sectionId)).toEqual(record);
    expect(registry.queryAll()).toEqual([record]);
    expect(registry.queryByTag('tag-1')).toEqual([record]);
    expect(registry.queryByDate('2026-07-16')).toEqual([record]);
  });

  test('ordinary date projections exclude archived records', () => {
    const record = { ...validRecord(), state: 'archived' as const };
    const { registry } = createRegistry([record]);
    const activeWatch: TagJournalSectionRecord[][] = [];

    registry
      .sectionsByDate$('2026-07-16')
      .subscribe(records => activeWatch.push(records));

    expect(registry.queryByDate('2026-07-16')).toEqual([]);
    expect(registry.queryByDateAllStates('2026-07-16')).toEqual([record]);
    expect(activeWatch.at(-1)).toEqual([]);
  });

  test.each([
    ['version', { version: 2 }],
    ['date', { dateKey: '2026-02-30' }],
    ['timezone', { timezone: 'UTC' }],
    ['state', { state: 'deleted' }],
    ['timestamp type', { createdAt: '1' }],
    ['timestamp order', { createdAt: 2, updatedAt: 1 }],
    ['partial empty observation', { emptySince: 1 }],
    [
      'invalid empty observation version',
      { emptySince: 1, emptyContentVersion: '' },
    ],
    ['section identity', { sectionId: 'ordinary-section' }],
    ['content identity', { contentDocId: 'ordinary-doc' }],
  ])('rejects corrupt %s on every synchronous read path', (_, patch) => {
    const record = { ...validRecord(), ...patch };
    const { registry } = createRegistry([record]);
    expect(() => registry.get(record.sectionId as string)).toThrow(
      TagJournalRegistryCorruptError
    );
    expect(() => registry.queryAll()).toThrow(TagJournalRegistryCorruptError);
    expect(() => registry.queryByTag('tag-1')).toThrow(
      TagJournalRegistryCorruptError
    );
    expect(() => registry.queryByDate(record.dateKey as string)).toThrow(
      TagJournalRegistryCorruptError
    );
  });

  test('validates create and mutation inputs and their returned records', () => {
    const { registry } = createRegistry();
    const corrupt = { ...validRecord(), contentDocId: 'ordinary-doc' };
    expect(() =>
      registry.createOrVerify(corrupt as TagJournalSectionRecord)
    ).toThrow(TagJournalRegistryCorruptError);

    const valid = validRecord();
    registry.createOrVerify(valid);
    expect(() => registry.setState(valid.sectionId, 'active', 0)).toThrow(
      TagJournalRegistryCorruptError
    );
  });

  test('persists paired empty evidence and clears it on state transitions', () => {
    const record = validRecord();
    const { registry } = createRegistry([record]);

    expect(
      registry.setEmptyObservation(record.sectionId, 2, 'vector-1', 2)
    ).toMatchObject({
      emptySince: 2,
      emptyContentVersion: 'vector-1',
      updatedAt: 2,
    });
    expect(registry.setState(record.sectionId, 'archived', 3)).toEqual({
      ...record,
      state: 'archived',
      updatedAt: 3,
    });
    expect(registry.setState(record.sectionId, 'active', 4)).toEqual({
      ...record,
      state: 'active',
      updatedAt: 4,
    });
  });

  test('clears evidence through the real Yjs ORM and tolerates legacy non-active evidence', () => {
    const record = validRecord();
    const { docs, registry, table } = createYjsRegistry();
    registry.createOrVerify(record);

    registry.setEmptyObservation(record.sectionId, 2, 'vector-1', 2);
    expect(registry.clearEmptyObservation(record.sectionId, 3)).toEqual({
      ...record,
      updatedAt: 3,
    });
    const raw = docs.get('tagJournalSections')!.getMap(record.sectionId);
    expect(raw.get('emptySince')).toBeNull();
    expect(raw.get('emptyContentVersion')).toBeNull();

    registry.setEmptyObservation(record.sectionId, 4, 'vector-2', 4);
    expect(registry.setState(record.sectionId, 'archived', 5)).toEqual({
      ...record,
      state: 'archived',
      updatedAt: 5,
    });
    expect(registry.setState(record.sectionId, 'active', 6)).toEqual({
      ...record,
      updatedAt: 6,
    });

    registry.setState(record.sectionId, 'archived', 7);
    table.update(record.sectionId, {
      emptySince: 2,
      emptyContentVersion: 'legacy-vector',
    });
    expect(registry.get(record.sectionId)).toEqual({
      ...record,
      state: 'archived',
      updatedAt: 7,
    });
    expect(registry.setState(record.sectionId, 'active', 8)).toEqual({
      ...record,
      updatedAt: 8,
    });
  });

  test('fails closed on every watch path when stored data is corrupt', () => {
    const record = { ...validRecord(), state: 'deleted' };
    const { registry } = createRegistry([record]);
    const errors: unknown[] = [];
    const observer = { error: (error: unknown) => errors.push(error) };

    registry.record$(record.sectionId).subscribe(observer);
    registry.sectionsByTag$('tag-1').subscribe(observer);
    registry.sectionsByDate$('2026-07-16').subscribe(observer);

    expect(errors).toHaveLength(3);
    expect(
      errors.every(error =>
        String(error).includes('TagJournalRegistryCorruptError')
      )
    ).toBe(true);
  });

  test('converts corrupt optional list watches into explicit error state', () => {
    const record = { ...validRecord(), state: 'deleted' };
    const { registry } = createRegistry([record]);
    const states: unknown[] = [];

    registry
      .sectionsByTagState$('tag-1')
      .subscribe(state => states.push(state));

    expect(states.at(-1)).toEqual({ status: 'error', records: [] });
  });

  test('distinguishes a loading single record from a ready missing record', () => {
    const pending = createRegistry([], false);
    const states: unknown[] = [];

    pending.registry
      .recordState$(validRecord().sectionId)
      .subscribe(state => states.push(state));

    expect(states.at(-1)).toEqual({ status: 'loading', record: undefined });
    pending.loaded$.next(true);
    expect(states.at(-1)).toEqual({ status: 'ready', record: undefined });
  });

  test('converts a corrupt single-record watch into explicit error state', () => {
    const record = { ...validRecord(), state: 'deleted' };
    const { registry } = createRegistry([record]);
    const states: unknown[] = [];

    registry
      .recordState$(record.sectionId)
      .subscribe(state => states.push(state));

    expect(states.at(-1)).toEqual({ status: 'error', record: undefined });
  });
});
