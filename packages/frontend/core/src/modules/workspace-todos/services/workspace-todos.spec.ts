import { createIdentifier, Framework, LiveData } from '@toeverything/infra';
import { describe, expect, test, vi } from 'vitest';

import type { DocsService } from '../../doc/services/docs';
import type { DocsSearchService } from '../../docs-search/services/docs-search';
import type { GuardService } from '../../permissions/services/guard';
import { getTagJournalSectionIdentity } from '../../tag-journal/identity';
import type { TagJournalSectionRecordState } from '../../tag-journal/registry';
import type { TagJournalSectionService } from '../../tag-journal/service';
import type { TagJournalSectionRecord } from '../../tag-journal/types';
import type { WorkspaceService } from '../../workspace/services/workspace';
import { WorkspaceTodosService } from './workspace-todos';

const WorkspaceDependency = createIdentifier<WorkspaceService>(
  'WorkspaceTodosTestWorkspace'
);
const DocsDependency = createIdentifier<DocsService>('WorkspaceTodosTestDocs');
const SearchDependency = createIdentifier<DocsSearchService>(
  'WorkspaceTodosTestSearch'
);
const GuardDependency = createIdentifier<GuardService>(
  'WorkspaceTodosTestGuard'
);
const TagJournalDependency = createIdentifier<TagJournalSectionService>(
  'WorkspaceTodosTestTagJournal'
);

type MockBlock = {
  flavour: string;
  model: {
    props: {
      type: string;
      checked: boolean;
      dueDate?: string;
      dueAt?: number;
      dueKind?: 'date' | 'instant';
      dueTimezone?: string;
      completedAt?: number;
      text: { toString(): string };
    };
    yBlock: {
      delete: (key: string) => void;
      entries: () => IterableIterator<[string, unknown]>;
      set: (key: string, value: unknown) => void;
    };
  };
};

const makeHarness = ({
  blocks = {},
  trash = false,
  readonly = false,
  canEdit = true,
  canRead = true,
  readPermissionError = false,
  indexCompleted = true,
  indexError = null as string | null,
  hasMore = false,
  indexedBlockIds,
  docsReady = true,
  docsLoaded = true,
  propertiesReady = true,
  searchLimit = 2000,
  flavour = 'cloud',
  docId = 'doc',
  hidden,
  systemType,
  tagJournalSectionId,
  ownerTagId,
  journalDate,
  journalState = 'active' as 'active' | 'archived' | 'orphaned' | undefined,
  documentTagIds = [] as string[],
  waitForSyncReady = async () => {},
}: {
  blocks?: Record<string, MockBlock>;
  trash?: boolean;
  readonly?: boolean;
  canEdit?: boolean;
  canRead?: boolean;
  readPermissionError?: boolean;
  indexCompleted?: boolean;
  indexError?: string | null;
  hasMore?: boolean;
  indexedBlockIds?: string[];
  docsReady?: boolean;
  docsLoaded?: boolean;
  propertiesReady?: boolean;
  searchLimit?: number;
  flavour?: string;
  docId?: string;
  hidden?: unknown;
  systemType?: string;
  tagJournalSectionId?: string;
  ownerTagId?: string;
  journalDate?: string;
  journalState?: 'active' | 'archived' | 'orphaned' | undefined;
  documentTagIds?: string[];
  waitForSyncReady?: () => Promise<void>;
} = {}) => {
  const record = {
    trash$: new LiveData(trash),
    title$: new LiveData('Source document'),
    updatedAt$: new LiveData<number | undefined>(undefined),
    meta$: new LiveData({ tags: documentTagIds }),
    properties$: new LiveData({
      hidden,
      systemType,
      tagJournalSectionId,
      ownerTagId,
      journalDate,
    }),
  };
  const docRecord$ = new LiveData<typeof record | undefined>(record);
  const blockSuiteDoc = {
    readonly,
    getBlock: vi.fn((id: string) => blocks[id] ?? null),
    getBlocksByFlavour: vi.fn((flavour: string) =>
      Object.entries(blocks)
        .filter(([, block]) => block.flavour === flavour)
        .map(([id, block]) => ({ id, ...block }))
    ),
    captureSync: vi.fn(),
    updateBlock: vi.fn(
      (
        model: MockBlock['model'],
        update: (() => void) | { checked: boolean; completedAt?: number }
      ) => {
        if (typeof update === 'function') update();
        else Object.assign(model.props, update);
      }
    ),
  };
  const release = vi.fn();
  const undoPriority = vi.fn();
  const waitForSyncReadyMock = vi.fn(waitForSyncReady);
  const allDocsUpdatedDates$ = new LiveData([
    { id: docId, updatedDate: undefined as number | undefined },
  ]);
  const docsService = {
    propertiesReady$: new LiveData(propertiesReady),
    // eslint-disable-next-line rxjs/finnish -- mirrors the production API
    allDocsUpdatedDate$: vi.fn(() => allDocsUpdatedDates$),
    list: {
      isReady$: new LiveData(docsReady),
      isLoaded$: new LiveData(docsLoaded),
      // eslint-disable-next-line rxjs/finnish -- mirrors the production API
      doc$: vi.fn((_docId: string) => docRecord$),
    },
    open: vi.fn((_docId: string) => ({
      doc: {
        addPriorityLoad: vi.fn(() => undoPriority),
        waitForSyncReady: waitForSyncReadyMock,
        blockSuiteDoc,
      },
      release,
    })),
  };
  const docsSearchService = {
    // eslint-disable-next-line rxjs/finnish -- mirrors the production API
    indexerState$: {
      value: {
        completed: indexCompleted,
        indexing: indexCompleted ? 0 : 1,
        errorMessage: indexError,
      },
    },
    indexer: {
      waitForCompleted: vi.fn(async () => {}),
      search: vi.fn(async () => ({
        nodes: (indexedBlockIds ?? Object.keys(blocks)).map(blockId => ({
          id: blockId,
          score: 1,
          fields: {
            docId,
            blockId,
            content: blocks[blockId]?.model.props.text.toString() ?? '',
            additional: JSON.stringify({
              listType: blocks[blockId]?.model.props.type,
              checked: blocks[blockId]?.model.props.checked === true,
            }),
            markdownPreview:
              blocks[blockId]?.model.props.type === 'todo'
                ? `- [${blocks[blockId]?.model.props.checked ? 'x' : ' '}] ${blocks[blockId]?.model.props.text.toString()}`
                : (`- ${blocks[blockId]?.model.props.text.toString() ?? ''}` as
                    | string
                    | undefined),
          },
        })),
        pagination: {
          count: (indexedBlockIds ?? Object.keys(blocks)).length,
          limit: searchLimit,
          skip: 0,
          hasMore,
        },
      })),
    },
  };
  const readPermission$ = new LiveData<boolean | undefined>(canRead);
  const updatePermission$ = new LiveData<boolean | undefined>(canEdit);
  const guardService = {
    can: vi.fn(async (action: string) => {
      if (action === 'Doc_Read') {
        if (readPermissionError) throw new Error('permission unavailable');
        return readPermission$.value === true;
      }
      return updatePermission$.value === true;
    }),
    // eslint-disable-next-line rxjs/finnish -- mirrors the production API
    can$: vi.fn((action: string) =>
      action === 'Doc_Read' ? readPermission$ : updatePermission$
    ),
    revalidateCan: vi.fn(),
  };
  const journalIdentity =
    ownerTagId && journalDate
      ? getTagJournalSectionIdentity('ws', ownerTagId, journalDate)
      : undefined;
  const journalRecord: TagJournalSectionRecord | undefined =
    journalIdentity &&
    tagJournalSectionId === journalIdentity.sectionId &&
    docId === journalIdentity.contentDocId &&
    journalState
      ? {
          version: 1 as const,
          sectionId: journalIdentity.sectionId,
          tagId: ownerTagId!,
          dateKey: journalDate!,
          timezone: 'Asia/Shanghai' as const,
          contentDocId: docId,
          state: journalState,
          createdAt: 1,
          updatedAt: 1,
        }
      : undefined;
  const journalRecord$ = new LiveData(journalRecord);
  const journalRecordState$ = new LiveData<TagJournalSectionRecordState>(
    journalRecord
      ? { status: 'ready', record: journalRecord }
      : { status: 'ready', record: undefined }
  );
  journalRecord$.subscribe(record => {
    journalRecordState$.next({ status: 'ready', record });
  });
  const registryReady$ = new LiveData(true);
  const registryLoaded$ = new LiveData(true);
  const tagJournalService = {
    registryReady$,
    registryLoaded$,
    // eslint-disable-next-line rxjs/finnish -- mirrors the production API
    section$: vi.fn(() => journalRecord$),
    // eslint-disable-next-line rxjs/finnish -- mirrors the production API
    sectionState$: vi.fn(() => journalRecordState$),
    isActiveContentSource: vi.fn(
      (sourceDocId: string, properties: Record<string, unknown>) => {
        const state = journalRecordState$.value;
        return (
          registryLoaded$.value &&
          state.status === 'ready' &&
          state.record?.state === 'active' &&
          state.record.contentDocId === sourceDocId &&
          properties.hidden === true &&
          properties.systemType === 'tag-journal-section' &&
          properties.tagJournalSectionId === state.record.sectionId &&
          properties.ownerTagId === state.record.tagId &&
          properties.journalDate === state.record.dateKey
        );
      }
    ),
  };
  const workspaceService = { workspace: { id: 'ws', flavour } };
  const framework = new Framework();
  framework
    .impl(WorkspaceDependency, workspaceService as unknown as WorkspaceService)
    .impl(DocsDependency, docsService as unknown as DocsService)
    .impl(SearchDependency, docsSearchService as unknown as DocsSearchService)
    .impl(GuardDependency, guardService as unknown as GuardService)
    .impl(
      TagJournalDependency,
      tagJournalService as unknown as TagJournalSectionService
    )
    .service(WorkspaceTodosService, [
      WorkspaceDependency,
      DocsDependency,
      SearchDependency,
      GuardDependency,
      TagJournalDependency,
    ]);
  const service = framework.provider().get(WorkspaceTodosService);
  return {
    service,
    record,
    docRecord$,
    blockSuiteDoc,
    docsService,
    docsSearchService,
    guardService,
    readPermission$,
    updatePermission$,
    tagJournalService,
    journalRecord$,
    journalRecordState$,
    registryReady$,
    registryLoaded$,
    release,
    undoPriority,
    waitForSyncReady: waitForSyncReadyMock,
    allDocsUpdatedDates$,
  };
};

const todo = (text: string, checked = false): MockBlock => {
  const props: MockBlock['model']['props'] = {
    type: 'todo',
    checked,
    text: { toString: () => text },
  };
  const yValues = new Map<string, unknown>();
  return {
    flavour: 'affine:list',
    model: {
      props,
      yBlock: {
        delete(key: string) {
          yValues.delete(key);
          const property = key.startsWith('prop:') ? key.slice(5) : key;
          delete (props as unknown as Record<string, unknown>)[property];
        },
        entries() {
          return yValues.entries();
        },
        set(key: string, value: unknown) {
          yValues.set(key, value);
        },
      },
    },
  };
};

describe('WorkspaceTodosService query', () => {
  test('fails closed until document properties are loaded', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Not ready') },
      propertiesReady: false,
    });

    await expect(harness.service.query()).resolves.toMatchObject({
      items: [],
      completeness: 'building',
    });
    expect(harness.docsService.open).not.toHaveBeenCalled();

    harness.docsService.propertiesReady$.next(true);
    await expect(harness.service.query()).resolves.toMatchObject({
      items: [{ text: 'Not ready' }],
      completeness: 'complete',
    });
  });

  test('reports initial hydration as transient for a document refresh', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Not ready') },
      propertiesReady: false,
    });

    await expect(harness.service.queryDocument('doc')).resolves.toEqual({
      ok: false,
      reason: 'sync-failed',
      failClosed: false,
    });
    expect(harness.docsService.open).not.toHaveBeenCalled();

    harness.docsService.propertiesReady$.next(true);
    await expect(harness.service.queryDocument('doc')).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'Not ready' }],
    });
  });

  test('does not confuse remote sync state with local document readability', async () => {
    const harness = makeHarness({
      blocks: { first: todo('First'), second: todo('Second') },
    });
    expect((await harness.service.query()).items).toHaveLength(2);

    harness.docsService.list.isReady$.next(false);

    await expect(harness.service.queryDocument('doc')).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'First' }, { text: 'Second' }],
    });
    await expect(
      harness.service.setChecked(
        { workspaceId: 'ws', docId: 'doc', blockId: 'first' },
        true
      )
    ).resolves.toMatchObject({ ok: true, item: { checked: true } });
    const result = await harness.service.query();
    expect(result.completeness).toBe('complete');
    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: 'First', checked: true }),
        expect.objectContaining({ text: 'Second', checked: false }),
      ])
    );
  });

  test('hydrates from locally loaded documents without remote sync', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Available offline') },
      docsReady: false,
    });

    await expect(harness.service.query()).resolves.toMatchObject({
      completeness: 'complete',
      items: [{ text: 'Available offline' }],
    });
  });

  test('preserves an ordinary document while local catalogs reconnect', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Ordinary local task') },
    });
    expect((await harness.service.query()).items).toHaveLength(1);

    harness.docsService.list.isLoaded$.next(false);
    harness.docRecord$.next(undefined);
    expect(harness.service.documentChange$.value).toMatchObject({
      docId: 'doc',
      removeImmediately: false,
    });
    await expect(harness.service.queryDocument('doc')).resolves.toEqual({
      ok: false,
      reason: 'sync-failed',
      failClosed: false,
    });

    harness.docRecord$.next(harness.record);
    harness.docsService.list.isLoaded$.next(true);
    harness.docsService.propertiesReady$.next(false);
    harness.record.properties$.next({
      hidden: true,
      systemType: 'temporarily-incomplete',
      tagJournalSectionId: undefined,
      ownerTagId: undefined,
      journalDate: undefined,
    });
    await expect(harness.service.queryDocument('doc')).resolves.toEqual({
      ok: false,
      reason: 'sync-failed',
      failClosed: false,
    });

    harness.record.properties$.next({
      hidden: undefined,
      systemType: undefined,
      tagJournalSectionId: undefined,
      ownerTagId: undefined,
      journalDate: undefined,
    });
    harness.docsService.propertiesReady$.next(true);
    await expect(harness.service.queryDocument('doc')).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'Ordinary local task' }],
    });
  });

  test('keeps a Tag Journal source readable while remote sync is pending', async () => {
    const identity = getTagJournalSectionIdentity('ws', 'tag-1', '2026-07-17');
    const harness = makeHarness({
      blocks: { task: todo('Local journal task') },
      docsReady: false,
      docId: identity.contentDocId,
      hidden: true,
      systemType: 'tag-journal-section',
      tagJournalSectionId: identity.sectionId,
      ownerTagId: 'tag-1',
      journalDate: '2026-07-17',
    });

    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'Local journal task' }],
    });
    await expect(
      harness.service.setChecked(
        {
          workspaceId: 'ws',
          docId: identity.contentDocId,
          blockId: 'task',
        },
        true
      )
    ).resolves.toMatchObject({ ok: true, item: { checked: true } });
    await expect(harness.service.query()).resolves.toMatchObject({
      completeness: 'complete',
      items: [{ text: 'Local journal task', checked: true }],
    });
  });

  test('does not request immediate removal for a loading permission value', async () => {
    const harness = makeHarness({ blocks: { task: todo('Still visible') } });
    expect((await harness.service.query()).items).toHaveLength(1);

    harness.readPermission$.next(undefined);

    expect(harness.service.documentChange$.value).toMatchObject({
      docId: 'doc',
      removeImmediately: false,
    });
    await expect(harness.service.queryDocument('doc')).resolves.toEqual({
      ok: false,
      reason: 'sync-failed',
      failClosed: false,
    });
  });

  test('publishes every document in a synchronous updated-date burst', () => {
    const harness = makeHarness();
    const changes: string[] = [];
    const subscription = harness.service.documentChange$.subscribe(change => {
      if (change) changes.push(change.docId);
    });

    harness.allDocsUpdatedDates$.next([
      { id: 'doc-a', updatedDate: 1 },
      { id: 'doc-b', updatedDate: 1 },
    ]);

    expect(changes).toEqual(['doc-a', 'doc-b', 'doc']);
    subscription.unsubscribe();
  });

  test('shares a document scan and only trails after a real source change', async () => {
    let releaseSync!: () => void;
    const syncGate = new Promise<void>(resolve => {
      releaseSync = resolve;
    });
    const block = todo('Before');
    const harness = makeHarness({
      blocks: { task: block },
      waitForSyncReady: () => syncGate,
    });

    const first = harness.service.queryDocument('doc');
    const duplicate = harness.service.queryDocument('doc');
    expect(duplicate).toBe(first);

    for (let attempt = 0; attempt < 50; attempt++) {
      if (harness.waitForSyncReady.mock.calls.length > 0) break;
      await Promise.resolve();
    }
    expect(harness.waitForSyncReady).toHaveBeenCalledOnce();
    block.model.props.text = { toString: () => 'After' };
    harness.allDocsUpdatedDates$.next([{ id: 'doc', updatedDate: Date.now() }]);
    releaseSync();

    await expect(first).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'After' }],
    });
    expect(harness.blockSuiteDoc.getBlocksByFlavour).toHaveBeenCalledTimes(2);
    expect(harness.waitForSyncReady).toHaveBeenCalledTimes(2);

    harness.blockSuiteDoc.getBlocksByFlavour.mockClear();
    harness.waitForSyncReady.mockClear();
    const stableFirst = harness.service.queryDocument('doc');
    const stableDuplicate = harness.service.queryDocument('doc');
    expect(stableDuplicate).toBe(stableFirst);
    await stableFirst;
    expect(harness.blockSuiteDoc.getBlocksByFlavour).toHaveBeenCalledOnce();
    expect(harness.waitForSyncReady).toHaveBeenCalledOnce();
  });

  test('shares one global open cap across full, document, and mutation work', async () => {
    const block = todo('Shared concurrency task');
    const harness = makeHarness({
      blocks: { task: block },
      indexedBlockIds: [],
    });
    const fullDocIds = Array.from({ length: 8 }, (_, index) => `full-${index}`);
    const queryDocId = 'query-doc';
    const mutationDocId = 'mutation-doc';
    const allDocIds = [...fullDocIds, queryDocId, mutationDocId];
    harness.allDocsUpdatedDates$.next(
      allDocIds.map(id => ({ id, updatedDate: 1 }))
    );
    harness.docsSearchService.indexer.search.mockResolvedValue({
      nodes: fullDocIds.map(docId => ({
        id: `${docId}:task`,
        score: 1,
        fields: {
          docId,
          blockId: 'task',
          content: 'Shared concurrency task',
          additional: JSON.stringify({ listType: 'todo', checked: false }),
          markdownPreview: '- [ ] Shared concurrency task',
        },
      })),
      pagination: {
        count: fullDocIds.length,
        limit: 2000,
        skip: 0,
        hasMore: false,
      },
    });

    let releaseInitialSync!: () => void;
    const initialSyncGate = new Promise<void>(resolve => {
      releaseInitialSync = resolve;
    });
    let blockSync = true;
    let activeSyncs = 0;
    let maxActiveSyncs = 0;
    const activeByDoc = new Map<string, number>();
    const maxActiveByDoc = new Map<string, number>();
    harness.docsService.open.mockImplementation((docId?: string) => {
      if (!docId) throw new Error('missing document id');
      return {
        doc: {
          addPriorityLoad: vi.fn(() => vi.fn()),
          waitForSyncReady: vi.fn(async () => {
            activeSyncs++;
            maxActiveSyncs = Math.max(maxActiveSyncs, activeSyncs);
            const docActive = (activeByDoc.get(docId) ?? 0) + 1;
            activeByDoc.set(docId, docActive);
            maxActiveByDoc.set(
              docId,
              Math.max(maxActiveByDoc.get(docId) ?? 0, docActive)
            );
            try {
              if (blockSync) await initialSyncGate;
            } finally {
              activeSyncs--;
              activeByDoc.set(docId, (activeByDoc.get(docId) ?? 1) - 1);
            }
          }),
          blockSuiteDoc: harness.blockSuiteDoc,
        },
        release: vi.fn(),
      };
    });

    const fullQuery = harness.service.query();
    for (let attempt = 0; attempt < 200 && activeSyncs < 6; attempt++) {
      await Promise.resolve();
    }
    expect(activeSyncs).toBe(6);

    const documentQuery = harness.service.queryDocument(queryDocId);
    const mutation = harness.service.setChecked(
      { workspaceId: 'ws', docId: mutationDocId, blockId: 'task' },
      true
    );
    for (let attempt = 0; attempt < 50; attempt++) await Promise.resolve();

    expect(activeSyncs).toBe(6);
    expect(
      (harness.docsService.open.mock.calls as unknown as [string][]).map(
        ([docId]) => docId
      )
    ).not.toEqual(expect.arrayContaining([queryDocId, mutationDocId]));

    blockSync = false;
    releaseInitialSync();
    await Promise.all([fullQuery, documentQuery, mutation]);

    expect(maxActiveSyncs).toBe(6);
    expect([...maxActiveByDoc.values()].every(max => max === 1)).toBe(true);
    expect(
      (harness.docsService.open.mock.calls as unknown as [string][]).map(
        ([docId]) => docId
      )
    ).toEqual(expect.arrayContaining([queryDocId, mutationDocId]));
  });

  test('keeps a newly discovered Todo while its index candidate is pending', async () => {
    const harness = makeHarness({
      blocks: { task: todo('First unindexed task') },
      indexedBlockIds: [],
    });

    await expect(harness.service.queryDocument('doc')).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'First unindexed task' }],
    });
    await expect(harness.service.query()).resolves.toMatchObject({
      items: [{ text: 'First unindexed task' }],
      completeness: 'complete',
    });
  });

  test('authoritatively reconciles existing Todos on the first full query before indexing', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Existing unindexed task') },
      indexedBlockIds: [],
    });

    await expect(harness.service.query()).resolves.toMatchObject({
      items: [{ text: 'Existing unindexed task' }],
      completeness: 'complete',
    });
    expect(harness.blockSuiteDoc.getBlocksByFlavour).toHaveBeenCalledOnce();
  });

  test('keeps a denied initial reconciliation retryable until permission is restored', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Initially denied task') },
      indexedBlockIds: [],
      canRead: false,
    });

    await expect(harness.service.query()).resolves.toMatchObject({
      items: [],
      completeness: 'stale',
    });
    expect(harness.service.revalidatePermissions()).toBe(true);

    const revision = harness.service.documentChange$.value?.revision ?? 0;
    harness.readPermission$.next(true);
    expect(harness.service.documentChange$.value).toMatchObject({
      docId: 'doc',
      removeImmediately: false,
      revision: revision + 1,
    });
    await expect(harness.service.queryDocument('doc')).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'Initially denied task' }],
    });
  });

  test('retries only failed bootstrap documents on the next full query', async () => {
    const harness = makeHarness({ blocks: {}, indexedBlockIds: [] });
    const deniedRecord = {
      ...harness.record,
      title$: new LiveData('Initially denied document'),
    };
    const deniedRecord$ = new LiveData<typeof harness.record | undefined>(
      deniedRecord
    );
    const deniedRead$ = new LiveData<boolean | undefined>(false);
    harness.docsService.list.doc$.mockImplementation((id?: string) =>
      id === 'denied' ? deniedRecord$ : harness.docRecord$
    );
    harness.guardService.can.mockImplementation(
      async (action: string, id?: string) => {
        if (action === 'Doc_Read') {
          return id === 'denied'
            ? deniedRead$.value === true
            : harness.readPermission$.value === true;
        }
        return true;
      }
    );
    harness.guardService.can$.mockImplementation(
      (action: string, id?: string) => {
        if (action === 'Doc_Read') {
          return id === 'denied' ? deniedRead$ : harness.readPermission$;
        }
        return harness.updatePermission$;
      }
    );
    harness.allDocsUpdatedDates$.next([
      { id: 'doc', updatedDate: 1 },
      { id: 'denied', updatedDate: 1 },
    ]);

    await expect(harness.service.query()).resolves.toMatchObject({
      items: [],
      completeness: 'stale',
    });
    expect(harness.docsService.open).toHaveBeenCalledOnce();
    expect(harness.docsService.open).toHaveBeenCalledWith('doc');

    harness.docsService.open.mockClear();
    deniedRead$.next(true);
    await expect(harness.service.query()).resolves.toMatchObject({
      items: [],
      completeness: 'complete',
    });
    expect(harness.docsService.open).toHaveBeenCalledOnce();
    expect(harness.docsService.open).toHaveBeenCalledWith('denied');
  });

  test('durably reconciles multiple unindexed document changes without an event subscriber', async () => {
    const blocks: Record<string, MockBlock> = {};
    const harness = makeHarness({ blocks, indexedBlockIds: [] });
    await harness.service.query();
    harness.docsService.open.mockClear();

    blocks.task = todo('Changed while the Todos page was unmounted');
    harness.allDocsUpdatedDates$.next([
      { id: 'doc', updatedDate: undefined },
      { id: 'new-a', updatedDate: 1 },
    ]);
    harness.allDocsUpdatedDates$.next([
      { id: 'doc', updatedDate: undefined },
      { id: 'new-a', updatedDate: 1 },
      { id: 'new-b', updatedDate: 1 },
    ]);

    const result = await harness.service.query();

    expect(new Set(result.items.map(item => item.ref.docId))).toEqual(
      new Set(['new-a', 'new-b'])
    );
    expect(
      (harness.docsService.open.mock.calls as unknown as [string][]).map(
        ([docId]) => docId
      )
    ).toEqual(expect.arrayContaining(['new-a', 'new-b']));
  });

  test('keeps a document dirty when it changes during a full reconciliation', async () => {
    const harness = makeHarness({ blocks: {}, indexedBlockIds: [] });
    await harness.service.query();
    harness.docsService.open.mockClear();
    harness.waitForSyncReady.mockClear();

    let releaseSync!: () => void;
    const syncGate = new Promise<void>(resolve => {
      releaseSync = resolve;
    });
    harness.waitForSyncReady.mockImplementationOnce(() => syncGate);
    harness.allDocsUpdatedDates$.next([{ id: 'doc', updatedDate: 1 }]);

    const inFlight = harness.service.query();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (harness.waitForSyncReady.mock.calls.length > 0) break;
      await Promise.resolve();
    }
    expect(harness.waitForSyncReady).toHaveBeenCalledOnce();
    harness.allDocsUpdatedDates$.next([{ id: 'doc', updatedDate: 2 }]);
    releaseSync();
    await inFlight;

    harness.docsService.open.mockClear();
    await harness.service.query();
    expect(harness.docsService.open).toHaveBeenCalledOnce();
    expect(harness.docsService.open).toHaveBeenCalledWith('doc');

    harness.docsService.open.mockClear();
    await harness.service.query();
    expect(harness.docsService.open).not.toHaveBeenCalled();
  });

  test('fails closed on a final synchronous permission revocation', async () => {
    const harness = makeHarness({ blocks: { task: todo('Secret') } });
    let readCalls = 0;
    harness.guardService.can.mockImplementation(async (action: string) => {
      if (action === 'Doc_Read') {
        readCalls++;
        if (readCalls === 2) harness.readPermission$.next(false);
        return true;
      }
      return true;
    });

    await expect(harness.service.queryDocument('doc')).resolves.toEqual({
      ok: true,
      items: [],
    });
  });

  test('tracks denied new documents for later permission recovery', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Granted later') },
      canRead: false,
    });

    await expect(harness.service.queryDocument('doc')).resolves.toEqual({
      ok: true,
      items: [],
    });
    const revision = harness.service.documentChange$.value?.revision ?? 0;
    harness.readPermission$.next(true);
    expect(harness.service.documentChange$.value).toMatchObject({
      docId: 'doc',
      removeImmediately: false,
      revision: revision + 1,
    });
  });

  test('stops tracking a removed last Todo after the index converges', async () => {
    const block = todo('Temporary');
    const harness = makeHarness({ blocks: { task: block } });
    expect((await harness.service.queryDocument('doc')).ok).toBe(true);

    block.model.props.type = 'bulleted';
    await expect(harness.service.queryDocument('doc')).resolves.toEqual({
      ok: true,
      items: [],
    });
    harness.docsSearchService.indexer.search.mockResolvedValue({
      nodes: [],
      pagination: { count: 0, limit: 2000, skip: 0, hasMore: false },
    });
    await expect(harness.service.query()).resolves.toMatchObject({
      completeness: 'complete',
      items: [],
    });
    const revision = harness.service.documentChange$.value?.revision ?? 0;
    harness.readPermission$.next(false);
    expect(harness.service.documentChange$.value?.revision ?? 0).toBe(revision);
  });

  test('cleans an incremental document that disappears during a full scan', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Deleted document task') },
    });
    expect((await harness.service.queryDocument('doc')).ok).toBe(true);
    expect(harness.service.revalidatePermissions()).toBe(true);

    harness.docRecord$.next(undefined);
    await harness.service.query();

    expect(harness.service.revalidatePermissions()).toBe(false);
  });

  test('waits for the index and shares an in-flight scan', async () => {
    const harness = makeHarness({ blocks: { task: todo('One') } });
    const order: string[] = [];
    const search = harness.docsSearchService.indexer.search;
    const searchImpl = search.getMockImplementation();
    if (!searchImpl) throw new Error('missing search mock');
    const wait = harness.docsSearchService.indexer.waitForCompleted;
    wait.mockImplementation(async () => {
      order.push('wait');
    });
    let releaseSearch!: () => void;
    const searchGate = new Promise<void>(resolve => {
      releaseSearch = resolve;
    });
    search.mockImplementation(async () => {
      order.push('search');
      await searchGate;
      return await searchImpl();
    });

    const first = harness.service.query();
    const second = harness.service.query();
    expect(first).toBe(second);
    releaseSearch();
    await first;

    expect(order.slice(0, 2)).toEqual(['wait', 'search']);
    // A duplicate caller is pure de-duplication; it does not manufacture a
    // second complete workspace scan.
    expect(wait).toHaveBeenCalledTimes(2);
    expect(search).toHaveBeenCalledTimes(2);
  });

  test('restarts once when candidates change across the wait/search boundary', async () => {
    const harness = makeHarness({
      blocks: { first: todo('First'), second: todo('Second') },
    });
    const result = (blockIds: string[]) => ({
      nodes: blockIds.map(blockId => ({
        id: blockId,
        score: 1,
        fields: {
          docId: 'doc',
          blockId,
          content: blockId,
          additional: JSON.stringify({ listType: 'todo', checked: false }),
          markdownPreview: `- [ ] ${blockId}`,
        },
      })),
      pagination: {
        count: blockIds.length,
        limit: 2000,
        skip: 0,
        hasMore: false,
      },
    });
    harness.docsSearchService.indexer.search
      .mockResolvedValueOnce(result(['first']))
      .mockResolvedValue(result(['first', 'second']));

    const query = await harness.service.query();
    expect(query.items.map(item => item.text)).toEqual(['First', 'Second']);
    expect(query.completeness).toBe('complete');
    expect(harness.docsSearchService.indexer.search).toHaveBeenCalledTimes(4);
  });

  test('restarts when a candidate keeps its id but changes todo projection', async () => {
    const block = todo('Old text');
    const harness = makeHarness({ blocks: { task: block } });
    const result = (text: string, checked: boolean) => ({
      nodes: [
        {
          id: 'task',
          score: 1,
          fields: {
            docId: 'doc',
            blockId: 'task',
            content: text,
            additional: JSON.stringify({ listType: 'todo', checked }),
            markdownPreview: `- [${checked ? 'x' : ' '}] ${text}`,
          },
        },
      ],
      pagination: {
        count: 1,
        limit: 2000,
        skip: 0,
        hasMore: false,
      },
    });
    let searchCount = 0;
    harness.docsSearchService.indexer.search.mockImplementation(async () => {
      searchCount++;
      if (searchCount === 1) return result('Old text', false);
      if (searchCount === 2) {
        block.model.props.text = { toString: () => 'New text' };
        block.model.props.checked = true;
      }
      return result('New text', true);
    });

    const query = await harness.service.query();

    expect(query.items).toMatchObject([{ text: 'New text', checked: true }]);
    expect(query.completeness).toBe('complete');
    expect(harness.docsSearchService.indexer.search).toHaveBeenCalledTimes(4);
  });

  test('uses reader additional metadata when ordinary lists have no markdown preview', async () => {
    const block = todo('Same text');
    const harness = makeHarness({ blocks: { task: block } });
    const result = (checked: boolean) => ({
      nodes: [
        {
          id: 'task',
          score: 1,
          fields: {
            docId: 'doc',
            blockId: 'task',
            content: 'Same text',
            additional: JSON.stringify({ listType: 'todo', checked }),
            markdownPreview: undefined,
          },
        },
      ],
      pagination: {
        count: 1,
        limit: 2000,
        skip: 0,
        hasMore: false,
      },
    });
    let searchCount = 0;
    harness.docsSearchService.indexer.search.mockImplementation(async () => {
      searchCount++;
      if (searchCount === 1) return result(false);
      if (searchCount === 2) block.model.props.checked = true;
      return result(true);
    });

    const query = await harness.service.query();

    expect(query.items).toMatchObject([{ text: 'Same text', checked: true }]);
    expect(query.completeness).toBe('complete');
    expect(harness.docsSearchService.indexer.search).toHaveBeenCalledTimes(4);
  });

  test('routes source changes during a full scan to document reconciliation', async () => {
    const block = todo('Before invalidation');
    const harness = makeHarness({ blocks: { task: block } });
    const searchImpl = harness.docsSearchService.indexer.search;
    const defaultSearch = searchImpl.getMockImplementation();
    if (!defaultSearch) throw new Error('missing search mock');
    let searchCount = 0;
    searchImpl.mockImplementation(async () => {
      searchCount++;
      const snapshot = await defaultSearch();
      if (searchCount === 2) {
        block.model.props.text = { toString: () => 'After invalidation' };
        harness.allDocsUpdatedDates$.next([
          { id: 'doc', updatedDate: Date.now() },
        ]);
      }
      return snapshot;
    });

    const query = await harness.service.query();

    expect(query.items).toMatchObject([{ text: 'Before invalidation' }]);
    expect(searchImpl).toHaveBeenCalledTimes(2);
    await expect(harness.service.queryDocument('doc')).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'After invalidation' }],
    });
  });

  test('uses indexed candidates but verifies todo type in source documents', async () => {
    const harness = makeHarness({
      blocks: {
        task: todo('Verified task'),
        bullet: {
          ...todo('Not a task'),
          model: {
            ...todo('Not a task').model,
            props: { ...todo('Not a task').model.props, type: 'bulleted' },
          },
        },
      },
    });

    const result = await harness.service.query();

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      text: 'Verified task',
      checked: false,
      docTitle: 'Source document',
      editable: true,
      ref: { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
    });
    expect(Object.isFrozen(result.items[0].ref)).toBe(true);
    expect(result.completeness).toBe('complete');
    expect(result.warning).toBeUndefined();
    expect(harness.release).toHaveBeenCalledOnce();
    expect(harness.guardService.can).toHaveBeenCalledTimes(2);
    expect(harness.guardService.can).toHaveBeenNthCalledWith(
      1,
      'Doc_Read',
      'doc'
    );
    expect(harness.guardService.can).toHaveBeenNthCalledWith(
      2,
      'Doc_Read',
      'doc'
    );
    expect(harness.guardService.can$).toHaveBeenCalledWith('Doc_Update', 'doc');
  });

  test('projects task dates, completion metadata, and document tags', async () => {
    const block = todo('Plan launch', true);
    Object.assign(block.model.props, {
      dueDate: '2026-07-20',
      completedAt: 1234,
    });
    const harness = makeHarness({
      blocks: { task: block },
      documentTagIds: ['project', 'project'],
    });

    const result = await harness.service.query();

    expect(result.items[0]).toMatchObject({
      dueDate: '2026-07-20',
      completedAt: 1234,
      documentTagIds: ['project'],
    });
    expect(Object.isFrozen(result.items[0].documentTagIds)).toBe(true);
  });

  test('includes Tag Journal todos and inherits the section owner Tag', async () => {
    const identity = getTagJournalSectionIdentity('ws', 'tag-1', '2026-07-17');
    const harness = makeHarness({
      blocks: { task: todo('Journal task') },
      docId: identity.contentDocId,
      hidden: true,
      systemType: 'tag-journal-section',
      tagJournalSectionId: identity.sectionId,
      ownerTagId: 'tag-1',
      journalDate: '2026-07-17',
      documentTagIds: [],
    });

    const result = await harness.service.query();

    expect(result.items).toMatchObject([
      {
        text: 'Journal task',
        docTitle: 'Tag Journal · 2026-07-17',
        documentTagIds: ['tag-1'],
        journal: { ownerTagId: 'tag-1', dateKey: '2026-07-17' },
      },
    ]);
    expect(result.completeness).toBe('complete');

    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toMatchObject({
      ok: true,
      items: [
        {
          text: 'Journal task',
          documentTagIds: ['tag-1'],
        },
      ],
    });
    await expect(
      harness.service.setChecked(
        {
          workspaceId: 'ws',
          docId: identity.contentDocId,
          blockId: 'task',
        },
        true
      )
    ).resolves.toMatchObject({
      ok: true,
      item: { checked: true, documentTagIds: ['tag-1'] },
    });
  });

  test('preserves a Tag Journal projection while registry readiness is loading', async () => {
    const identity = getTagJournalSectionIdentity('ws', 'tag-1', '2026-07-17');
    const harness = makeHarness({
      blocks: { task: todo('Journal task survives') },
      docId: identity.contentDocId,
      hidden: true,
      systemType: 'tag-journal-section',
      tagJournalSectionId: identity.sectionId,
      ownerTagId: 'tag-1',
      journalDate: '2026-07-17',
    });
    expect((await harness.service.query()).items).toHaveLength(1);
    const active = harness.journalRecord$.value;
    if (!active) throw new Error('expected active journal record');

    harness.registryLoaded$.next(false);
    expect(harness.service.sourceCatalogReady$.value).toBe(false);
    harness.journalRecordState$.next({ status: 'loading', record: undefined });

    expect(harness.service.documentChange$.value).toMatchObject({
      docId: identity.contentDocId,
      removeImmediately: false,
    });
    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toEqual({
      ok: false,
      reason: 'sync-failed',
      failClosed: false,
    });

    harness.registryLoaded$.next(true);
    expect(harness.service.sourceCatalogReady$.value).toBe(true);
    harness.journalRecordState$.next({ status: 'ready', record: active });
    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'Journal task survives' }],
    });
  });

  test('preserves known Tag Journal identity while properties reconnect', async () => {
    const identity = getTagJournalSectionIdentity('ws', 'tag-1', '2026-07-17');
    const harness = makeHarness({
      blocks: { task: todo('Known journal task') },
      docId: identity.contentDocId,
      hidden: true,
      systemType: 'tag-journal-section',
      tagJournalSectionId: identity.sectionId,
      ownerTagId: 'tag-1',
      journalDate: '2026-07-17',
    });
    expect((await harness.service.query()).items).toHaveLength(1);

    harness.docsService.propertiesReady$.next(false);
    harness.record.properties$.next({
      hidden: undefined,
      systemType: undefined,
      tagJournalSectionId: undefined,
      ownerTagId: undefined,
      journalDate: undefined,
    });

    expect(harness.service.sourceCatalogReady$.value).toBe(false);
    expect(harness.service.documentChange$.value).toMatchObject({
      docId: identity.contentDocId,
      removeImmediately: false,
    });
    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toEqual({
      ok: false,
      reason: 'sync-failed',
      failClosed: false,
    });
    await expect(
      harness.service.setChecked(
        {
          workspaceId: 'ws',
          docId: identity.contentDocId,
          blockId: 'task',
        },
        true
      )
    ).resolves.toEqual({ ok: false, reason: 'sync-failed' });

    harness.record.properties$.next({
      hidden: true,
      systemType: 'tag-journal-section',
      tagJournalSectionId: identity.sectionId,
      ownerTagId: 'tag-1',
      journalDate: '2026-07-17',
    });
    harness.docsService.propertiesReady$.next(true);
    expect(harness.service.sourceCatalogReady$.value).toBe(true);
    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'Known journal task' }],
    });
  });

  test('preserves a known Tag Journal source while the doc catalog reconnects', async () => {
    const identity = getTagJournalSectionIdentity('ws', 'tag-1', '2026-07-17');
    const harness = makeHarness({
      blocks: { task: todo('Catalog reconnect task') },
      docId: identity.contentDocId,
      hidden: true,
      systemType: 'tag-journal-section',
      tagJournalSectionId: identity.sectionId,
      ownerTagId: 'tag-1',
      journalDate: '2026-07-17',
    });
    expect((await harness.service.query()).items).toHaveLength(1);

    harness.docsService.list.isLoaded$.next(false);
    harness.docRecord$.next(undefined);

    expect(harness.service.sourceCatalogReady$.value).toBe(false);
    expect(harness.service.documentChange$.value).toMatchObject({
      docId: identity.contentDocId,
      removeImmediately: false,
    });
    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toEqual({
      ok: false,
      reason: 'sync-failed',
      failClosed: false,
    });

    harness.docRecord$.next(harness.record);
    harness.docsService.list.isLoaded$.next(true);
    expect(harness.service.sourceCatalogReady$.value).toBe(true);
    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'Catalog reconnect task' }],
    });
  });

  test('rejects copied or malformed Tag Journal source metadata', async () => {
    const identity = getTagJournalSectionIdentity('ws', 'tag-1', '2026-07-17');
    const harness = makeHarness({
      blocks: { task: todo('Impostor journal task') },
      hidden: true,
      systemType: 'tag-journal-section',
      tagJournalSectionId: identity.sectionId,
      ownerTagId: 'tag-1',
      journalDate: '2026-07-17',
      // The metadata belongs only to identity.contentDocId.
      docId: 'copied-document',
    });

    await expect(harness.service.query()).resolves.toMatchObject({
      items: [],
      completeness: 'complete',
    });
    expect(harness.docsService.open).not.toHaveBeenCalled();
  });

  test('excludes a Journal Todo unless its registry record is active', async () => {
    const identity = getTagJournalSectionIdentity('ws', 'tag-1', '2026-07-17');
    const harness = makeHarness({
      blocks: { task: todo('Archived journal task') },
      docId: identity.contentDocId,
      hidden: true,
      systemType: 'tag-journal-section',
      tagJournalSectionId: identity.sectionId,
      ownerTagId: 'tag-1',
      journalDate: '2026-07-17',
      journalState: 'archived',
    });

    await expect(harness.service.query()).resolves.toMatchObject({
      items: [],
      completeness: 'complete',
    });
    expect(harness.docsService.open).not.toHaveBeenCalled();
  });

  test('fails closed for a corrupt Journal registry record and recovers the same subscription', async () => {
    const identity = getTagJournalSectionIdentity('ws', 'tag-1', '2026-07-17');
    const harness = makeHarness({
      blocks: { task: todo('Recoverable journal task') },
      docId: identity.contentDocId,
      hidden: true,
      systemType: 'tag-journal-section',
      tagJournalSectionId: identity.sectionId,
      ownerTagId: 'tag-1',
      journalDate: '2026-07-17',
    });
    const active = harness.journalRecord$.value;
    if (!active) throw new Error('expected journal record');
    harness.journalRecordState$.next({
      status: 'error',
      record: undefined,
    });

    const ordinaryTodo = todo('Ordinary task survives');
    const ordinaryRecord = {
      trash$: new LiveData(false),
      title$: new LiveData('Ordinary document'),
      updatedAt$: new LiveData<number | undefined>(undefined),
      meta$: new LiveData({ tags: [] as string[] }),
      properties$: new LiveData({
        hidden: undefined,
        systemType: undefined,
        tagJournalSectionId: undefined,
        ownerTagId: undefined,
        journalDate: undefined,
      }),
    } as typeof harness.record;
    const ordinaryRecord$ = new LiveData<typeof harness.record | undefined>(
      ordinaryRecord
    );
    const ordinaryBlockSuiteDoc = {
      readonly: false,
      getBlock: vi.fn((id: string) =>
        id === 'ordinary-task' ? ordinaryTodo : null
      ),
      getBlocksByFlavour: vi.fn((flavour: string) =>
        flavour === 'affine:list'
          ? [{ id: 'ordinary-task', ...ordinaryTodo }]
          : []
      ),
      captureSync: vi.fn(),
      updateBlock: vi.fn(),
    } as typeof harness.blockSuiteDoc;
    harness.docsService.list.doc$.mockImplementation((docId: string) =>
      docId === 'ordinary-doc' ? ordinaryRecord$ : harness.docRecord$
    );
    harness.docsService.open.mockImplementation((docId: string) => ({
      doc: {
        addPriorityLoad: vi.fn(() => vi.fn()),
        waitForSyncReady: vi.fn(async () => {}),
        blockSuiteDoc:
          docId === 'ordinary-doc'
            ? ordinaryBlockSuiteDoc
            : harness.blockSuiteDoc,
      },
      release: vi.fn(),
    }));
    harness.docsSearchService.indexer.search.mockResolvedValue({
      nodes: [
        {
          id: 'ordinary-task',
          score: 1,
          fields: {
            docId: 'ordinary-doc',
            blockId: 'ordinary-task',
            content: 'Ordinary task survives',
            additional: JSON.stringify({
              listType: 'todo',
              checked: false,
            }),
            markdownPreview: '- [ ] Ordinary task survives',
          },
        },
      ],
      pagination: {
        count: 1,
        limit: 2000,
        skip: 0,
        hasMore: false,
      },
    });
    harness.allDocsUpdatedDates$.next([
      { id: identity.contentDocId, updatedDate: undefined },
      { id: 'ordinary-doc', updatedDate: undefined },
    ]);

    await expect(harness.service.query()).resolves.toMatchObject({
      items: [{ text: 'Ordinary task survives' }],
      completeness: 'complete',
    });
    expect(harness.docsService.open).not.toHaveBeenCalledWith(
      identity.contentDocId
    );
    expect(harness.tagJournalService.sectionState$).toHaveBeenCalledWith(
      identity.sectionId
    );
    expect(harness.tagJournalService.section$).not.toHaveBeenCalled();

    const revision = harness.service.documentChange$.value?.revision ?? 0;
    harness.journalRecordState$.next({ status: 'ready', record: active });
    expect(harness.service.documentChange$.value).toMatchObject({
      docId: identity.contentDocId,
      removeImmediately: false,
      revision: revision + 1,
    });
    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'Recoverable journal task' }],
    });
  });

  test('removes a Journal Todo when its registry record is archived', async () => {
    const identity = getTagJournalSectionIdentity('ws', 'tag-1', '2026-07-17');
    const harness = makeHarness({
      blocks: { task: todo('Journal lifecycle task') },
      docId: identity.contentDocId,
      hidden: true,
      systemType: 'tag-journal-section',
      tagJournalSectionId: identity.sectionId,
      ownerTagId: 'tag-1',
      journalDate: '2026-07-17',
    });
    expect((await harness.service.query()).items).toHaveLength(1);

    const active = harness.journalRecord$.value;
    if (!active) throw new Error('expected journal record');
    harness.journalRecord$.next({ ...active, state: 'archived' });

    expect(harness.service.documentChange$.value).toMatchObject({
      docId: identity.contentDocId,
      removeImmediately: true,
    });
    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toEqual({ ok: true, items: [] });
  });

  test('keeps an archived Journal source subscribed so restore reindexes it', async () => {
    const identity = getTagJournalSectionIdentity('ws', 'tag-1', '2026-07-17');
    const harness = makeHarness({
      blocks: { task: todo('Restorable journal task') },
      docId: identity.contentDocId,
      hidden: true,
      systemType: 'tag-journal-section',
      tagJournalSectionId: identity.sectionId,
      ownerTagId: 'tag-1',
      journalDate: '2026-07-17',
    });
    expect((await harness.service.query()).items).toHaveLength(1);

    const active = harness.journalRecord$.value;
    if (!active) throw new Error('expected journal record');
    harness.journalRecord$.next({ ...active, state: 'archived' });
    harness.docsSearchService.indexer.search.mockResolvedValue({
      nodes: [],
      pagination: { count: 0, limit: 2000, skip: 0, hasMore: false },
    });
    await expect(harness.service.query()).resolves.toMatchObject({ items: [] });

    const revision = harness.service.documentChange$.value?.revision ?? 0;
    harness.journalRecord$.next({ ...active, state: 'active' });
    expect(harness.service.documentChange$.value).toMatchObject({
      docId: identity.contentDocId,
      removeImmediately: false,
      revision: revision + 1,
    });
    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'Restorable journal task' }],
    });
  });

  test('keeps an incrementally discovered Journal source subscribed across archive', async () => {
    const identity = getTagJournalSectionIdentity('ws', 'tag-1', '2026-07-17');
    const harness = makeHarness({
      blocks: { task: todo('Incremental journal task') },
      docId: identity.contentDocId,
      hidden: true,
      systemType: 'tag-journal-section',
      tagJournalSectionId: identity.sectionId,
      ownerTagId: 'tag-1',
      journalDate: '2026-07-17',
    });
    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'Incremental journal task' }],
    });

    const active = harness.journalRecord$.value;
    if (!active) throw new Error('expected journal record');
    harness.journalRecord$.next({ ...active, state: 'archived' });
    await expect(
      harness.service.queryDocument(identity.contentDocId)
    ).resolves.toEqual({ ok: true, items: [] });

    const revision = harness.service.documentChange$.value?.revision ?? 0;
    harness.journalRecord$.next({ ...active, state: 'active' });
    expect(harness.service.documentChange$.value).toMatchObject({
      docId: identity.contentDocId,
      removeImmediately: false,
      revision: revision + 1,
    });
  });

  test('uses dueKind to resolve concurrently retained date fields', async () => {
    const dateBlock = todo('Calendar wins');
    Object.assign(dateBlock.model.props, {
      dueKind: 'date',
      dueDate: '2026-07-20',
      dueAt: Date.parse('2026-07-18T12:00:00+08:00'),
    });
    const instantBlock = todo('Instant wins');
    Object.assign(instantBlock.model.props, {
      dueKind: 'instant',
      dueDate: '2026-07-20',
      dueAt: Date.parse('2026-07-18T12:00:00+08:00'),
    });
    const harness = makeHarness({
      blocks: { date: dateBlock, instant: instantBlock },
    });

    const result = await harness.service.query();

    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: 'Calendar wins',
          dueDate: '2026-07-20',
          dueAt: undefined,
        }),
        expect.objectContaining({
          text: 'Instant wins',
          dueDate: undefined,
          dueAt: Date.parse('2026-07-18T12:00:00+08:00'),
        }),
      ])
    );
  });

  test('drops timestamps outside the JavaScript Date range', async () => {
    const block = todo('Invalid timestamp', true);
    Object.assign(block.model.props, {
      dueKind: 'instant',
      dueAt: Number.MAX_VALUE,
      completedAt: Number.MAX_VALUE,
    });
    const harness = makeHarness({ blocks: { task: block } });

    const result = await harness.service.query();

    expect(result.items[0]).toMatchObject({
      dueAt: undefined,
      completedAt: undefined,
    });
  });

  test('treats local workspace documents as readable and editable without server permissions', async () => {
    const block = todo('Local task');
    const harness = makeHarness({
      blocks: { task: block },
      flavour: 'local',
      canRead: false,
      canEdit: false,
    });

    const query = await harness.service.query();
    expect(query.items).toMatchObject([
      { text: 'Local task', editable: true, checked: false },
    ]);
    expect(harness.guardService.can).not.toHaveBeenCalled();

    await expect(
      harness.service.setChecked(
        { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
        true
      )
    ).resolves.toMatchObject({ ok: true, item: { checked: true } });
    expect(harness.guardService.can).not.toHaveBeenCalled();
  });

  test('still respects trash and readonly state in local workspaces', async () => {
    const trashed = makeHarness({
      blocks: { task: todo('Trashed') },
      flavour: 'local',
      trash: true,
    });
    expect((await trashed.service.query()).items).toEqual([]);
    expect(trashed.docsService.open).not.toHaveBeenCalled();

    const readonly = makeHarness({
      blocks: { task: todo('Readonly') },
      flavour: 'local',
      readonly: true,
    });
    expect((await readonly.service.query()).items[0]?.editable).toBe(false);
    await expect(
      readonly.service.setChecked(
        { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
        true
      )
    ).resolves.toEqual({ ok: false, reason: 'readonly' });
  });

  test('treats a scan-all-confirmed index tombstone as complete', async () => {
    const harness = makeHarness({ blocks: {}, indexedBlockIds: ['deleted'] });
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await harness.service.query();
      expect(result.items).toEqual([]);
      expect(result.completeness).toBe('complete');
      expect(result.warning).toBeUndefined();
    }
  });

  test('keeps valid Todos complete while a sibling index tombstone converges', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Still valid') },
      indexedBlockIds: ['task', 'deleted'],
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(harness.service.query()).resolves.toMatchObject({
        items: [{ text: 'Still valid' }],
        completeness: 'complete',
        warning: undefined,
      });
    }
  });

  test('still reports an unverified indexed block as stale', async () => {
    const blocks = { task: todo('Initially present') };
    const harness = makeHarness({ blocks, indexedBlockIds: ['task'] });
    expect((await harness.service.query()).completeness).toBe('complete');

    delete (blocks as Partial<typeof blocks>).task;
    const result = await harness.service.query();
    expect(result.items).toEqual([]);
    expect(result.completeness).toBe('stale');
    expect(result.warning).toContain('could not be verified');
  });

  test('treats a locally confirmed deleted document as an index tombstone', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Deleted with document') },
      indexedBlockIds: ['task'],
    });
    harness.docRecord$.next(undefined);

    const result = await harness.service.query();
    expect(result.items).toEqual([]);
    expect(result.completeness).toBe('complete');
    expect(result.warning).toBeUndefined();
  });

  test('keeps scan-all reconciliation after an incremental last-Todo deletion', async () => {
    const blocks: Record<string, MockBlock> = {
      task: todo('Delete me'),
    };
    const harness = makeHarness({ blocks, indexedBlockIds: ['task'] });
    expect((await harness.service.query()).items).toHaveLength(1);

    delete blocks.task;
    await expect(harness.service.queryDocument('doc')).resolves.toEqual({
      ok: true,
      items: [],
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(harness.service.query()).resolves.toMatchObject({
        items: [],
        completeness: 'complete',
        warning: undefined,
      });
    }
  });

  test('never calls a complete index complete when it is building or truncated', async () => {
    const building = makeHarness({
      blocks: { task: todo('One') },
      indexCompleted: false,
    });
    expect((await building.service.query()).completeness).toBe('building');

    const truncated = makeHarness({
      blocks: { task: todo('One') },
      hasMore: true,
    });
    expect((await truncated.service.query()).completeness).toBe('truncated');

    const docsBuilding = makeHarness({
      blocks: { task: todo('One') },
      docsLoaded: false,
    });
    expect((await docsBuilding.service.query()).completeness).toBe('building');

    const unavailable = makeHarness({ blocks: {}, searchLimit: 0 });
    const unavailableResult = await unavailable.service.query();
    expect(unavailableResult.completeness).toBe('failed');
    expect(unavailableResult.warning).toContain('index is unavailable');
  });

  test('excludes trashed source documents', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Hidden') },
      trash: true,
    });
    const result = await harness.service.query();
    expect(result.items).toEqual([]);
    expect(harness.docsService.open).not.toHaveBeenCalled();
    expect(result.completeness).toBe('complete');
  });

  test('fails closed before opening documents without read permission', async () => {
    const denied = makeHarness({
      blocks: { task: todo('Secret') },
      canRead: false,
    });
    const deniedResult = await denied.service.query();
    expect(deniedResult.items).toEqual([]);
    expect(deniedResult.completeness).toBe('stale');
    expect(denied.docsService.open).not.toHaveBeenCalled();

    const failed = makeHarness({
      blocks: { task: todo('Secret') },
      readPermissionError: true,
    });
    const failedResult = await failed.service.query();
    expect(failedResult.items).toEqual([]);
    expect(failedResult.completeness).toBe('failed');
    expect(failedResult.failClosedDocIds).toEqual(['doc']);
    expect(failed.docsService.open).not.toHaveBeenCalled();
  });

  test('invalidates the rendered projection when a tracked read permission is revoked', async () => {
    const harness = makeHarness({ blocks: { task: todo('Revocable') } });
    const initial = await harness.service.query();
    expect(initial.items).toMatchObject([{ text: 'Revocable' }]);

    harness.readPermission$.next(false);
    expect(harness.service.documentChange$.value).toMatchObject({
      docId: 'doc',
      removeImmediately: true,
    });

    expect(harness.service.revalidatePermissions()).toBe(true);
    expect(harness.guardService.revalidateCan).toHaveBeenCalledWith(
      'Doc_Read',
      'doc'
    );
    await expect(harness.service.queryDocument('doc')).resolves.toEqual({
      ok: true,
      items: [],
    });
  });

  test.each([
    [
      'trash',
      (harness: ReturnType<typeof makeHarness>) => {
        harness.record.trash$.next(true);
      },
    ],
    [
      'hidden/system metadata',
      (harness: ReturnType<typeof makeHarness>) => {
        harness.record.properties$.next({
          ...harness.record.properties$.value,
          hidden: true,
        });
      },
    ],
    [
      'document removal',
      (harness: ReturnType<typeof makeHarness>) => {
        harness.docRecord$.next(undefined);
      },
    ],
  ])(
    'invalidates the rendered projection on %s transition',
    async (_, flip) => {
      const harness = makeHarness({ blocks: { task: todo('Lifecycle task') } });
      expect((await harness.service.query()).items).toHaveLength(1);
      const revision = harness.service.documentChange$.value?.revision ?? 0;

      flip(harness);

      expect(harness.service.documentChange$.value).toMatchObject({
        docId: 'doc',
        removeImmediately: true,
        revision: revision + 1,
      });
      await expect(harness.service.queryDocument('doc')).resolves.toEqual({
        ok: true,
        items: [],
      });
    }
  );

  test('invalidates and refreshes the projection when a source document updates', async () => {
    const block = todo('Before source update');
    const harness = makeHarness({ blocks: { task: block } });
    expect((await harness.service.query()).items).toHaveLength(1);
    const searchCount =
      harness.docsSearchService.indexer.search.mock.calls.length;

    block.model.props.text = { toString: () => 'After source update' };
    harness.allDocsUpdatedDates$.next([{ id: 'doc', updatedDate: Date.now() }]);

    expect(harness.service.documentChange$.value).toMatchObject({
      docId: 'doc',
      removeImmediately: false,
    });
    await expect(harness.service.queryDocument('doc')).resolves.toMatchObject({
      ok: true,
      items: [{ text: 'After source update' }],
    });
    expect(harness.docsSearchService.indexer.search).toHaveBeenCalledTimes(
      searchCount
    );
  });

  test('cleans lifecycle subscriptions when candidates are removed', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Removed candidate') },
    });
    expect((await harness.service.query()).items).toHaveLength(1);

    harness.docsSearchService.indexer.search.mockResolvedValue({
      nodes: [],
      pagination: { count: 0, limit: 2000, skip: 0, hasMore: false },
    });
    expect((await harness.service.query()).items).toEqual([]);
    const revision = harness.service.documentChange$.value?.revision ?? 0;

    harness.record.trash$.next(true);
    expect(harness.service.documentChange$.value?.revision ?? 0).toBe(revision);
  });

  test.each([
    ['boolean hidden', true, undefined],
    ['legacy string hidden', 'true', undefined],
    ['typed system document', false, 'tag-journal-section'],
  ])(
    'excludes %s without reporting staleness',
    async (_, hidden, systemType) => {
      const harness = makeHarness({
        blocks: { task: todo('Internal task') },
        hidden,
        systemType,
      });

      const result = await harness.service.query();
      expect(result.items).toEqual([]);
      expect(result.completeness).toBe('complete');
      expect(harness.docsService.open).not.toHaveBeenCalled();
      expect(harness.guardService.can).not.toHaveBeenCalled();
    }
  );

  test('bounds a source document that never becomes sync-ready', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeHarness({
        blocks: { task: todo('Hung source') },
        waitForSyncReady: () => new Promise(() => {}),
      });

      const pending = harness.service.query();
      await vi.advanceTimersByTimeAsync(5001);
      const result = await pending;

      expect(result.items).toEqual([]);
      expect(result.completeness).toBe('stale');
      expect(result.preserveDocIds).toEqual(['doc']);
      expect(harness.undoPriority).toHaveBeenCalledOnce();
      expect(harness.release).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  test('publishes a document recovery when timed-out local loading later settles', async () => {
    vi.useFakeTimers();
    try {
      let resolveSync!: () => void;
      const syncGate = new Promise<void>(resolve => {
        resolveSync = resolve;
      });
      const harness = makeHarness({
        blocks: { task: todo('Eventually loaded') },
        waitForSyncReady: () => syncGate,
      });
      const revision = harness.service.documentChange$.value?.revision ?? 0;

      const pending = harness.service.queryDocument('doc');
      await vi.advanceTimersByTimeAsync(5001);
      await expect(pending).resolves.toEqual({
        ok: false,
        reason: 'sync-failed',
        failClosed: false,
      });

      resolveSync();
      await Promise.resolve();
      await Promise.resolve();
      expect(harness.service.documentChange$.value).toMatchObject({
        docId: 'doc',
        removeImmediately: false,
        revision: revision + 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('bounds a candidate search that never settles', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeHarness({ blocks: { task: todo('Hung search') } });
      harness.docsSearchService.indexer.search.mockImplementation(
        () => new Promise(() => {})
      );

      const pending = harness.service.query();
      await vi.advanceTimersByTimeAsync(5001);
      const result = await pending;

      expect(result.items).toEqual([]);
      expect(result.completeness).toBe('failed');
      expect(harness.docsService.open).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('bounds a read permission request that never settles', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeHarness({
        blocks: { task: todo('Hung permission') },
      });
      harness.guardService.can.mockImplementation(() => new Promise(() => {}));

      const pending = harness.service.query();
      await vi.advanceTimersByTimeAsync(5001);
      const result = await pending;

      expect(result.items).toEqual([]);
      expect(result.completeness).toBe('failed');
      expect(harness.docsService.open).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('disposal settles a pending candidate search promptly', async () => {
    const harness = makeHarness({ blocks: { task: todo('Disposed search') } });
    harness.docsSearchService.indexer.search.mockImplementation(
      () => new Promise(() => {})
    );

    const pending = harness.service.query();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (harness.docsSearchService.indexer.search.mock.calls.length > 0) break;
      await Promise.resolve();
    }
    expect(harness.docsSearchService.indexer.search).toHaveBeenCalledOnce();
    harness.service.dispose();

    const result = await pending;
    expect(result.items).toEqual([]);
    expect(result.completeness).toBe('failed');
  });

  test('disposal settles a pending permission request promptly', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Disposed permission') },
    });
    harness.guardService.can.mockImplementation(() => new Promise(() => {}));

    const pending = harness.service.query();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (harness.guardService.can.mock.calls.length > 0) break;
      await Promise.resolve();
    }
    expect(harness.guardService.can).toHaveBeenCalledOnce();
    harness.service.dispose();

    const result = await pending;
    expect(result.items).toEqual([]);
    expect(result.completeness).toBe('failed');
    expect(harness.docsService.open).not.toHaveBeenCalled();
  });

  test('does not recreate projection subscriptions after disposal aborts a document permission request', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Disposed document permission') },
    });
    harness.guardService.can.mockImplementation(() => new Promise(() => {}));

    const pending = harness.service.queryDocument('doc');
    for (let attempt = 0; attempt < 50; attempt++) {
      if (harness.guardService.can.mock.calls.length > 0) break;
      await Promise.resolve();
    }
    expect(harness.guardService.can).toHaveBeenCalledOnce();
    harness.service.dispose();

    await pending;
    expect(harness.guardService.can$).not.toHaveBeenCalled();
    expect(harness.service.revalidatePermissions()).toBe(false);
  });

  test('does not render a task when read permission is revoked during sync', async () => {
    let resolveSync!: () => void;
    const syncGate = new Promise<void>(resolve => {
      resolveSync = resolve;
    });
    const harness = makeHarness({
      blocks: { task: todo('Revoked during sync') },
      waitForSyncReady: () => syncGate,
    });

    const pending = harness.service.query();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (harness.waitForSyncReady.mock.calls.length > 0) break;
      await Promise.resolve();
    }
    expect(harness.waitForSyncReady).toHaveBeenCalledOnce();
    harness.readPermission$.next(false);
    resolveSync();

    const result = await pending;
    expect(result.items).toEqual([]);
    expect(result.completeness).toBe('stale');
    expect(harness.release).toHaveBeenCalledOnce();
  });

  test('does not render a task when its document becomes hidden during sync', async () => {
    let resolveSync!: () => void;
    const syncGate = new Promise<void>(resolve => {
      resolveSync = resolve;
    });
    const harness = makeHarness({
      blocks: { task: todo('Hidden during sync') },
      waitForSyncReady: () => syncGate,
    });

    const pending = harness.service.query();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (harness.waitForSyncReady.mock.calls.length > 0) break;
      await Promise.resolve();
    }
    expect(harness.waitForSyncReady).toHaveBeenCalledOnce();
    harness.record.properties$.value.hidden = true;
    resolveSync();

    const result = await pending;
    expect(result.items).toEqual([]);
    expect(result.completeness).toBe('complete');
    expect(harness.release).toHaveBeenCalledOnce();
  });

  test.each([
    [
      'hidden',
      2,
      (harness: ReturnType<typeof makeHarness>) => {
        harness.record.properties$.value.hidden = true;
      },
    ],
    [
      'trashed',
      2,
      (harness: ReturnType<typeof makeHarness>) => {
        harness.record.trash$.value = true;
      },
    ],
  ])(
    'drops a task when its document becomes %s during confirmation search',
    async (_, expectedSearches, flipAccess) => {
      const harness = makeHarness({
        blocks: { task: todo('Confirmation race') },
      });
      const search = harness.docsSearchService.indexer.search;
      const defaultSearch = search.getMockImplementation();
      if (!defaultSearch) throw new Error('missing search mock');
      let searchCount = 0;
      search.mockImplementation(async () => {
        searchCount++;
        const snapshot = await defaultSearch();
        if (searchCount === 2) flipAccess(harness);
        return snapshot;
      });

      const result = await harness.service.query();
      expect(result.items).toEqual([]);
      expect(search).toHaveBeenCalledTimes(expectedSearches);
    }
  );

  test('drops a task when cached read permission is revoked during confirmation search', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Permission confirmation race') },
    });
    const search = harness.docsSearchService.indexer.search;
    const defaultSearch = search.getMockImplementation();
    if (!defaultSearch) throw new Error('missing search mock');
    let searchCount = 0;
    search.mockImplementation(async () => {
      searchCount++;
      const snapshot = await defaultSearch();
      if (searchCount === 2) harness.readPermission$.next(false);
      return snapshot;
    });

    const result = await harness.service.query();
    expect(result.items).toEqual([]);
    expect(result.failClosedDocIds).toEqual(['doc']);
    expect(search).toHaveBeenCalledTimes(2);
  });

  test('preserves a task when cached read permission is loading during confirmation search', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Permission confirmation loading') },
    });
    const search = harness.docsSearchService.indexer.search;
    const defaultSearch = search.getMockImplementation();
    if (!defaultSearch) throw new Error('missing search mock');
    let searchCount = 0;
    search.mockImplementation(async () => {
      searchCount++;
      const snapshot = await defaultSearch();
      if (searchCount === 2) harness.readPermission$.next(undefined);
      return snapshot;
    });

    const result = await harness.service.query();
    expect(result.items).toEqual([]);
    expect(result.completeness).toBe('stale');
    expect(result.preserveDocIds).toEqual(['doc']);
    expect(result.failClosedDocIds).toBeUndefined();
    expect(search).toHaveBeenCalledTimes(2);
  });

  test('keeps lifecycle subscriptions after a transient candidate search failure', async () => {
    const harness = makeHarness({ blocks: { task: todo('Tracked') } });
    expect((await harness.service.query()).items).toHaveLength(1);

    harness.docsSearchService.indexer.search.mockRejectedValue(
      new DOMException('cancelled', 'AbortError')
    );
    const failed = await harness.service.query();
    expect(failed.completeness).toBe('failed');

    expect(harness.service.revalidatePermissions()).toBe(true);
    harness.readPermission$.next(false);
    expect(harness.service.documentChange$.value).toMatchObject({
      docId: 'doc',
      removeImmediately: true,
    });
  });

  test('cancels a pending document sync when the service is disposed', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Disposed source') },
      waitForSyncReady: () => new Promise(() => {}),
    });

    const pending = harness.service.query();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (harness.waitForSyncReady.mock.calls.length > 0) break;
      await Promise.resolve();
    }
    expect(harness.waitForSyncReady).toHaveBeenCalledOnce();
    harness.service.dispose();

    const result = await pending;
    expect(result.items).toEqual([]);
    expect(result.completeness).toBe('failed');
    expect(harness.undoPriority).toHaveBeenCalledOnce();
    expect(harness.release).toHaveBeenCalledOnce();
  });

  test('exposes readonly or permission-limited tasks as non-editable', async () => {
    const readonly = makeHarness({
      blocks: { task: todo('Readonly') },
      readonly: true,
    });
    expect((await readonly.service.query()).items[0]?.editable).toBe(false);

    const denied = makeHarness({
      blocks: { task: todo('Denied') },
      canEdit: false,
    });
    expect((await denied.service.query()).items[0]?.editable).toBe(false);
  });
});

describe('WorkspaceTodosService mutation', () => {
  test('does not open or mutate a document before properties are loaded', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Not ready') },
      propertiesReady: false,
    });

    await expect(
      harness.service.setChecked(
        { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
        true
      )
    ).resolves.toEqual({ ok: false, reason: 'sync-failed' });
    expect(harness.docsService.open).not.toHaveBeenCalled();
    expect(harness.blockSuiteDoc.updateBlock).not.toHaveBeenCalled();
  });

  test('writes checked to the authoritative source block', async () => {
    const block = todo('Update me');
    const harness = makeHarness({ blocks: { task: block } });
    const result = await harness.service.setChecked(
      { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
      true
    );

    expect(result).toMatchObject({ ok: true, item: { checked: true } });
    expect(harness.guardService.can).toHaveBeenCalledWith('Doc_Update', 'doc');
    expect(harness.blockSuiteDoc.captureSync).toHaveBeenCalledOnce();
    expect(harness.blockSuiteDoc.updateBlock).toHaveBeenCalledWith(
      block.model,
      expect.any(Function)
    );
    expect(block.model.props.completedAt).toEqual(expect.any(Number));
    expect(harness.release).toHaveBeenCalledOnce();
  });

  test('clears completedAt when reopening a task', async () => {
    const block = todo('Reopen me', true);
    block.model.props.completedAt = 123;
    const harness = makeHarness({ blocks: { task: block } });
    const result = await harness.service.setChecked(
      { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
      false
    );
    expect(result).toMatchObject({ ok: true, item: { checked: false } });
    expect(block.model.props.completedAt).toBeUndefined();
  });

  test('sets a calendar due date and atomically clears exact-time metadata', async () => {
    const block = todo('Schedule me');
    Object.assign(block.model.props, {
      dueAt: 123,
      dueTimezone: 'UTC',
    });
    const harness = makeHarness({ blocks: { task: block } });

    const result = await harness.service.setDueDate(
      { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
      '2026-07-20'
    );

    expect(result).toMatchObject({
      ok: true,
      item: {
        dueDate: '2026-07-20',
        dueAt: undefined,
        dueTimezone: undefined,
      },
    });
    expect(block.model.props.dueDate).toBe('2026-07-20');
    expect(block.model.props.dueAt).toBeUndefined();
    expect(block.model.props.dueTimezone).toBeUndefined();
    expect(harness.blockSuiteDoc.updateBlock).toHaveBeenCalledOnce();
  });

  test('rejects invalid or conflicting due-date input before opening a doc', async () => {
    const harness = makeHarness({ blocks: { task: todo('Invalid') } });
    const ref = { workspaceId: 'ws', docId: 'doc', blockId: 'task' };

    await expect(
      harness.service.setDueDate(ref, '2026-02-30')
    ).resolves.toEqual({ ok: false, reason: 'invalid-input' });
    await expect(
      harness.service.updateTodo(ref, {
        dueDate: '2026-07-20',
        dueAt: { timestamp: 123 },
      })
    ).resolves.toEqual({ ok: false, reason: 'invalid-input' });
    await expect(
      harness.service.updateTodo(ref, {
        dueAt: { timestamp: Number.MAX_VALUE },
      })
    ).resolves.toEqual({ ok: false, reason: 'invalid-input' });
    expect(harness.docsService.open).not.toHaveBeenCalled();
  });

  test('bounds a mutation when the source never becomes sync-ready', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeHarness({
        blocks: { task: todo('Hung mutation') },
        waitForSyncReady: () => new Promise(() => {}),
      });

      const pending = harness.service.setChecked(
        { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
        true
      );
      await vi.advanceTimersByTimeAsync(5001);

      await expect(pending).resolves.toEqual({
        ok: false,
        reason: 'sync-failed',
      });
      expect(harness.undoPriority).toHaveBeenCalledOnce();
      expect(harness.release).toHaveBeenCalledOnce();
      expect(harness.blockSuiteDoc.updateBlock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('bounds the final mutation permission check', async () => {
    vi.useFakeTimers();
    try {
      const harness = makeHarness({
        blocks: { task: todo('Hung final permission') },
      });
      harness.guardService.can
        .mockResolvedValueOnce(true)
        .mockImplementationOnce(() => new Promise(() => {}));

      const pending = harness.service.setChecked(
        { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
        true
      );
      await vi.advanceTimersByTimeAsync(5001);

      await expect(pending).resolves.toEqual({
        ok: false,
        reason: 'no-permission',
      });
      expect(harness.blockSuiteDoc.updateBlock).not.toHaveBeenCalled();
      expect(harness.release).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  test('does not mutate when update permission is revoked during sync', async () => {
    let resolveSync!: () => void;
    const syncGate = new Promise<void>(resolve => {
      resolveSync = resolve;
    });
    const harness = makeHarness({
      blocks: { task: todo('Revoked mutation') },
      waitForSyncReady: () => syncGate,
    });

    const pending = harness.service.setChecked(
      { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
      true
    );
    for (let attempt = 0; attempt < 50; attempt++) {
      if (harness.waitForSyncReady.mock.calls.length > 0) break;
      await Promise.resolve();
    }
    harness.updatePermission$.next(false);
    resolveSync();

    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'no-permission',
    });
    expect(harness.blockSuiteDoc.captureSync).not.toHaveBeenCalled();
    expect(harness.blockSuiteDoc.updateBlock).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalledOnce();
  });

  test('does not mutate when the document is deleted during sync', async () => {
    let resolveSync!: () => void;
    const syncGate = new Promise<void>(resolve => {
      resolveSync = resolve;
    });
    const harness = makeHarness({
      blocks: { task: todo('Deleted mutation') },
      waitForSyncReady: () => syncGate,
    });

    const pending = harness.service.setChecked(
      { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
      true
    );
    for (let attempt = 0; attempt < 50; attempt++) {
      if (harness.waitForSyncReady.mock.calls.length > 0) break;
      await Promise.resolve();
    }
    harness.docRecord$.next(undefined);
    resolveSync();

    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'missing-doc',
    });
    expect(harness.blockSuiteDoc.captureSync).not.toHaveBeenCalled();
    expect(harness.blockSuiteDoc.updateBlock).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalledOnce();
  });

  test('does not mutate when the final cached update permission is revoked', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Final permission race') },
    });
    let updateChecks = 0;
    harness.guardService.can.mockImplementation(async (action: string) => {
      if (action === 'Doc_Update') {
        updateChecks++;
        if (updateChecks === 2) harness.updatePermission$.next(false);
        return true;
      }
      return true;
    });

    await expect(
      harness.service.setChecked(
        { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
        true
      )
    ).resolves.toEqual({ ok: false, reason: 'no-permission' });
    expect(harness.blockSuiteDoc.captureSync).not.toHaveBeenCalled();
    expect(harness.blockSuiteDoc.updateBlock).not.toHaveBeenCalled();
  });

  test('returns metadata from the final document record used for the write', async () => {
    const harness = makeHarness({
      blocks: { task: todo('Final source record') },
      documentTagIds: ['old-tag'],
    });
    const replacement = {
      ...harness.record,
      title$: new LiveData('Replacement document'),
      meta$: new LiveData({ tags: ['new-tag'] }),
    };
    let updateChecks = 0;
    harness.guardService.can.mockImplementation(async (action: string) => {
      if (action === 'Doc_Update' && ++updateChecks === 2) {
        harness.docRecord$.next(replacement);
      }
      return true;
    });

    await expect(
      harness.service.setChecked(
        { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
        true
      )
    ).resolves.toMatchObject({
      ok: true,
      item: {
        checked: true,
        docTitle: 'Replacement document',
        documentTagIds: ['new-tag'],
      },
    });
  });

  test('does not mutate when the source becomes hidden during sync', async () => {
    let resolveSync!: () => void;
    const syncGate = new Promise<void>(resolve => {
      resolveSync = resolve;
    });
    const harness = makeHarness({
      blocks: { task: todo('Hidden mutation') },
      waitForSyncReady: () => syncGate,
    });

    const pending = harness.service.setChecked(
      { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
      true
    );
    for (let attempt = 0; attempt < 50; attempt++) {
      if (harness.waitForSyncReady.mock.calls.length > 0) break;
      await Promise.resolve();
    }
    harness.record.properties$.value.hidden = 'true';
    resolveSync();

    await expect(pending).resolves.toEqual({
      ok: false,
      reason: 'stale-block',
    });
    expect(harness.blockSuiteDoc.captureSync).not.toHaveBeenCalled();
    expect(harness.blockSuiteDoc.updateBlock).not.toHaveBeenCalled();
    expect(harness.release).toHaveBeenCalledOnce();
  });

  test('fails safely for wrong workspace, missing permission, readonly and stale blocks', async () => {
    const wrongWorkspace = makeHarness({ blocks: { task: todo('One') } });
    await expect(
      wrongWorkspace.service.setChecked(
        { workspaceId: 'other', docId: 'doc', blockId: 'task' },
        true
      )
    ).resolves.toEqual({ ok: false, reason: 'wrong-workspace' });
    expect(wrongWorkspace.docsService.open).not.toHaveBeenCalled();

    const denied = makeHarness({
      blocks: { task: todo('One') },
      canEdit: false,
    });
    await expect(
      denied.service.setChecked(
        { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
        true
      )
    ).resolves.toEqual({ ok: false, reason: 'no-permission' });
    expect(denied.docsService.open).not.toHaveBeenCalled();

    const readonly = makeHarness({
      blocks: { task: todo('One') },
      readonly: true,
    });
    await expect(
      readonly.service.setChecked(
        { workspaceId: 'ws', docId: 'doc', blockId: 'task' },
        true
      )
    ).resolves.toEqual({ ok: false, reason: 'readonly' });
    expect(readonly.blockSuiteDoc.updateBlock).not.toHaveBeenCalled();

    const stale = makeHarness({ blocks: {} });
    await expect(
      stale.service.setChecked(
        { workspaceId: 'ws', docId: 'doc', blockId: 'missing' },
        true
      )
    ).resolves.toEqual({ ok: false, reason: 'stale-block' });
    expect(stale.blockSuiteDoc.updateBlock).not.toHaveBeenCalled();
  });
});
