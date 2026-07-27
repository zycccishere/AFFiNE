/* eslint-disable rxjs/finnish -- structural service/LiveData mocks intentionally expose production $ APIs */
import { Framework } from '@toeverything/infra';
import { BehaviorSubject } from 'rxjs';
import { describe, expect, test, vi } from 'vitest';
import {
  applyUpdate,
  Array as YArray,
  Doc as YDoc,
  encodeStateAsUpdate,
  encodeStateVector,
  Map as YMap,
} from 'yjs';

import { WorkspaceDBService } from '../db';
import { DocsService } from '../doc';
import { GuardService } from '../permissions';
import { TagDeleteBlockedError } from '../tag/providers/tag-delete-middleware';
import { TagService } from '../tag/service/tag';
import { WorkspaceService } from '../workspace';
import { TagJournalLifecycleCoordinator } from './coordinator';
import { getShanghaiDateKey, InvalidTagJournalDateError } from './date';
import {
  TagJournalDeletionInProgressError,
  TagJournalDocumentCatalogNotReadyError,
  TagJournalDocumentMetadataNotReadyError,
  TagJournalPermissionError,
  TagJournalRegistrySyncError,
  TagJournalSectionArchivedError,
  TagJournalSectionOrphanedError,
  TagJournalSyncPendingError,
  TagJournalTagNotFoundError,
} from './errors';
import { getTagJournalSectionIdentity } from './identity';
import { getPageMetaEntries } from './page-meta';
import { TagJournalPermissionService } from './permission';
import { TagJournalSectionRegistry } from './registry';
import { TagJournalSectionService } from './service';
import { TagJournalTagLifecycle } from './tag-lifecycle';
import type { TagJournalSectionRecord } from './types';

type FakeDoc = {
  id: string;
  meta: Record<string, unknown>;
  meta$: { value: { updatedDate?: number } };
  props: Record<string, unknown>;
  properties$: { value: Record<string, unknown> };
  trash$: { value: boolean };
  yDoc: YDoc;
  blockSuiteDoc: FakeContentStore;
  updateProperties: (value: Record<string, unknown>) => void;
  getProperties: () => Record<string, unknown>;
};

type FakeContentText = {
  value: string;
  attributes?: Record<string, unknown>;
  toString(): string;
  deltas$: {
    value: { insert: string; attributes?: Record<string, unknown> }[];
  };
};

type FakeContentBlock = {
  flavour: string;
  children: FakeContentBlock[];
  props?: {
    text?: FakeContentText;
    title?: FakeContentText;
    type?: string;
    textAlign?: string;
    comments?: Record<string, boolean>;
  };
  empty?: boolean;
  isEmpty(): boolean;
};

type FakeContentStore = { root: FakeContentBlock | null };

type FakeDocSyncState = {
  ready: boolean;
  loaded: boolean;
  updating: boolean;
  synced: boolean;
  syncing: boolean;
  syncRetrying: boolean;
  syncErrorMessage: string | null;
};

const fakeText = (
  value = '',
  attributes?: Record<string, unknown>
): FakeContentText => ({
  value,
  attributes,
  toString() {
    return this.value;
  },
  deltas$: {
    value: value ? [{ insert: value, attributes }] : [],
  },
});

const fakeBlock = (
  flavour: string,
  children: FakeContentBlock[] = [],
  props?: FakeContentBlock['props'],
  empty = children.length === 0
): FakeContentBlock => ({
  flavour,
  children,
  props,
  empty,
  isEmpty() {
    return this.empty === true;
  },
});

const makeContentStore = ({
  paragraphs = [''],
  paragraphAttributes,
  paragraphType = 'text',
  paragraphComments,
  extraBlock,
  surfaceEmpty = true,
}: {
  paragraphs?: string[];
  paragraphAttributes?: Record<string, unknown>;
  paragraphType?: string;
  paragraphComments?: Record<string, boolean>;
  extraBlock?: FakeContentBlock;
  surfaceEmpty?: boolean;
} = {}): FakeContentStore => {
  const noteChildren = paragraphs.map(value =>
    fakeBlock('affine:paragraph', [], {
      text: fakeText(value, paragraphAttributes),
      type: paragraphType,
      comments: paragraphComments,
    })
  );
  if (extraBlock) noteChildren.push(extraBlock);
  return {
    root: fakeBlock(
      'affine:page',
      [
        fakeBlock('affine:surface', [], undefined, surfaceEmpty),
        fakeBlock('affine:note', noteChildren),
      ],
      { title: fakeText() }
    ),
  };
};

const makeDoc = (
  id: string,
  props: Record<string, unknown> = {},
  blockSuiteDoc = makeContentStore()
): FakeDoc => {
  const meta: { tags: unknown[]; updatedDate?: number } = { tags: [] };
  const docProps = { ...props };
  return {
    id,
    meta,
    meta$: { value: meta },
    props: docProps,
    properties$: { value: docProps },
    trash$: { value: false },
    yDoc: new YDoc({ guid: id }),
    blockSuiteDoc,
    updateProperties(value) {
      Object.assign(this.props, value);
    },
    getProperties() {
      return this.props;
    },
  };
};

const getOrCreatePages = (rootYDoc: YDoc) => {
  const existing = rootYDoc.getMap('meta').get('pages');
  if (existing instanceof YArray) return existing as YArray<YMap<unknown>>;
  const pages = new YArray<YMap<unknown>>();
  rootYDoc.getMap('meta').set('pages', pages);
  return pages;
};

function createHarness({
  rootYDoc = new YDoc(),
  tags = ['tag-1'],
  flavour = 'local',
  shared = false,
  can = true,
  storageReady = true,
}: {
  rootYDoc?: YDoc;
  tags?: string[];
  flavour?: 'local' | 'cloud';
  shared?: boolean;
  storageReady?: boolean;
  can?:
    | boolean
    | ((action: string, targetId?: string) => boolean | Promise<boolean>);
} = {}) {
  const pages = getOrCreatePages(rootYDoc);
  const records = new Map<string, TagJournalSectionRecord>();
  const registryReady$ = new BehaviorSubject(storageReady);
  const registrySynchronized$ = new BehaviorSubject(true);
  const registry = {
    get isReady() {
      return registryReady$.value;
    },
    isReady$: registryReady$,
    hydrationReady$: registryReady$,
    waitUntilReady: vi.fn(async () => {}),
    get isSynchronized() {
      return registrySynchronized$.value;
    },
    isSynchronized$: registrySynchronized$,
    waitUntilSynchronized: vi.fn(async () => {
      if (registrySynchronized$.value) return;
      await new Promise<void>(resolve => {
        const subscription = registrySynchronized$.subscribe(synchronized => {
          if (!synchronized) return;
          subscription.unsubscribe();
          resolve();
        });
      });
    }),
    assertSynchronized: vi.fn(() => {
      if (!registrySynchronized$.value) {
        throw new Error('registry is not synchronized');
      }
    }),
    get: vi.fn((id: string) => records.get(id)),
    createOrVerify: vi.fn((record: TagJournalSectionRecord) => {
      const existing = records.get(record.sectionId);
      if (existing) return existing;
      records.set(record.sectionId, record);
      return record;
    }),
    setState: vi.fn(
      (
        sectionId: string,
        state: TagJournalSectionRecord['state'],
        now: number
      ) => {
        const current = records.get(sectionId);
        if (!current) return undefined;
        if (now < current.updatedAt) {
          throw new Error('updatedAt is not monotonic');
        }
        const {
          emptySince: _emptySince,
          emptyContentVersion: _emptyContentVersion,
          ...withoutObservation
        } = current;
        const next = { ...withoutObservation, state, updatedAt: now };
        records.set(sectionId, next);
        return next;
      }
    ),
    setEmptyObservation: vi.fn(
      (
        sectionId: string,
        emptySince: number,
        emptyContentVersion: string,
        now: number
      ) => {
        const current = records.get(sectionId);
        if (!current) return undefined;
        const next = {
          ...current,
          emptySince,
          emptyContentVersion,
          updatedAt: now,
        };
        records.set(sectionId, next);
        return next;
      }
    ),
    clearEmptyObservation: vi.fn((sectionId: string, now: number) => {
      const current = records.get(sectionId);
      if (!current) return undefined;
      if (
        current.emptySince === undefined &&
        current.emptyContentVersion === undefined
      ) {
        return current;
      }
      const {
        emptySince: _,
        emptyContentVersion: __,
        ...withoutObservation
      } = current;
      const next = { ...withoutObservation, updatedAt: now };
      records.set(sectionId, next);
      return next;
    }),
    queryByTag: vi.fn((tagId: string) =>
      Array.from(records.values()).filter(record => record.tagId === tagId)
    ),
    queryAll: vi.fn(() => Array.from(records.values())),
    queryByDate: vi.fn((dateKey: string) =>
      Array.from(records.values()).filter(
        record => record.dateKey === dateKey && record.state === 'active'
      )
    ),
    queryByDateAllStates: vi.fn((dateKey: string) =>
      Array.from(records.values()).filter(record => record.dateKey === dateKey)
    ),
    record$: vi.fn(),
    sectionsByTag$: vi.fn(),
    sectionsByDate$: vi.fn(),
    archiveTag: vi.fn((tagId: string, now = Date.now()) => {
      let count = 0;
      for (const record of records.values()) {
        if (record.tagId === tagId && record.state === 'active') {
          records.set(record.sectionId, {
            ...record,
            state: 'archived',
            updatedAt: now,
          });
          count++;
        }
      }
      return count;
    }),
  };

  const docs = new Map<string, FakeDoc>();
  const docSyncWaits = new Map<
    string,
    (abort?: AbortSignal) => Promise<void>
  >();
  const remoteSyncWaits = new Map<
    string,
    (abort?: AbortSignal) => Promise<void>
  >();
  const waitForSynced = vi.fn((id: string, abort?: AbortSignal) => {
    return remoteSyncWaits.get(id)?.(abort) ?? Promise.resolve();
  });
  const waitForDocLoaded = vi.fn((id: string, abort?: AbortSignal) => {
    return docSyncWaits.get(id)?.(abort) ?? Promise.resolve();
  });
  const docStates = new Map<string, BehaviorSubject<FakeDocSyncState>>();
  const docState$ = vi.fn((id: string): BehaviorSubject<FakeDocSyncState> => {
    const existing = docStates.get(id);
    if (existing) return existing;
    const created = new BehaviorSubject<FakeDocSyncState>({
      ready: true,
      loaded: true,
      updating: false,
      synced: true,
      syncing: false,
      syncRetrying: false,
      syncErrorMessage: null,
    });
    docStates.set(id, created);
    return created;
  });
  const addDocRecord = (
    id: string,
    props: Record<string, unknown> = {},
    blockSuiteDoc = makeContentStore()
  ) => {
    const doc = makeDoc(id, props, blockSuiteDoc);
    doc.meta$.value.updatedDate = Date.now();
    docs.set(id, doc);
    return doc;
  };
  const createDoc = vi.fn(({ id }: { id: string }) => {
    pages.push([
      new YMap([
        ['id', id],
        ['title', ''],
        ['createDate', Date.now()],
        ['tags', new YArray()],
      ]),
    ]);
    return addDocRecord(id);
  });
  const docsReady$ = new BehaviorSubject(storageReady);
  const docsLoaded$ = new BehaviorSubject(storageReady);
  const openDoc = vi.fn((id: string) => {
    const record = docs.get(id);
    if (!record) throw new Error('Doc record not found');
    return {
      doc: {
        yDoc: record.yDoc,
        blockSuiteDoc: record.blockSuiteDoc,
        addPriorityLoad: vi.fn(() => vi.fn()),
        waitForSyncReady: vi.fn(() => Promise.resolve()),
      },
      release: vi.fn(),
    };
  });
  const docsService = {
    list: {
      isReady$: docsReady$,
      isLoaded$: docsLoaded$,
      doc$: (id: string) => ({ value: docs.get(id) }),
    },
    createDoc,
    open: openDoc,
  };
  const workspaceService = {
    workspace: {
      id: 'workspace-1',
      rootYDoc,
      flavour,
      openOptions: { isSharedMode: shared },
      engine: { doc: { docState$, waitForDocLoaded, waitForSynced } },
    },
  };
  const docPropertiesReady = new BehaviorSubject(storageReady);
  const docPropertiesSynchronized = new BehaviorSubject(true);
  const dbService = {
    db: {
      docProperties: {
        isLoaded$: docPropertiesReady,
        isSynchronized$: docPropertiesSynchronized,
      },
    },
  };
  const guardService = {
    can: vi.fn(async (action: string, targetId?: string) =>
      typeof can === 'function' ? await can(action, targetId) : can
    ),
  };
  const tagService = {
    tagList: {
      tagByTagId$: (id: string) => ({
        value: tags.includes(id) ? { id } : undefined,
      }),
    },
  };
  const framework = new Framework();
  framework
    .store(
      TagJournalSectionRegistry,
      registry as unknown as TagJournalSectionRegistry
    )
    .service(DocsService, docsService as unknown as DocsService)
    .service(WorkspaceDBService, dbService as unknown as WorkspaceDBService)
    .service(WorkspaceService, workspaceService as unknown as WorkspaceService)
    .service(GuardService, guardService as unknown as GuardService)
    .service(TagService, tagService as unknown as TagService)
    .service(TagJournalPermissionService, [WorkspaceService, GuardService])
    .service(TagJournalLifecycleCoordinator)
    .service(TagJournalSectionService, [
      TagJournalSectionRegistry,
      DocsService,
      WorkspaceDBService,
      WorkspaceService,
      TagService,
      TagJournalPermissionService,
      TagJournalLifecycleCoordinator,
    ]);
  const provider = framework.provider();
  const service = provider.get(TagJournalSectionService);
  const coordinator = provider.get(TagJournalLifecycleCoordinator);
  return {
    addDocRecord,
    coordinator,
    createDoc,
    docsLoaded$,
    docsReady$,
    docs,
    docState$,
    docStates,
    docSyncWaits,
    docPropertiesReady,
    docPropertiesSynchronized,
    guardService,
    openDoc,
    pages,
    records,
    registry,
    registryReady$,
    registrySynchronized$,
    remoteSyncWaits,
    rootYDoc,
    service,
    tags,
    waitForSynced,
    waitForDocLoaded,
  };
}

const addPageMeta = (
  pages: YArray<YMap<unknown>>,
  id: string,
  values: Record<string, unknown> = {}
) => {
  const tags = new YArray<string>();
  tags.insert(0, (values.tags as string[] | undefined) ?? []);
  pages.push([
    new YMap([
      ['id', id],
      ['title', ''],
      ['tags', tags],
      ...Object.entries(values).filter(([key]) => key !== 'tags'),
    ]),
  ]);
};

const expectedProps = (
  identity: { sectionId: string; contentDocId: string },
  tagId = 'tag-1',
  dateKey = '2026-07-16'
) => ({
  systemType: 'tag-journal-section',
  hidden: true,
  tagJournalSectionId: identity.sectionId,
  ownerTagId: tagId,
  journalDate: dateKey,
});

describe('Tag Journal identity and date semantics', () => {
  test('uses the Asia/Shanghai day at the UTC boundary', () => {
    expect(getShanghaiDateKey(new Date('2026-07-15T15:59:59.999Z'))).toBe(
      '2026-07-15'
    );
    expect(getShanghaiDateKey(new Date('2026-07-15T16:00:00.000Z'))).toBe(
      '2026-07-16'
    );
  });

  test('rejects invalid or normalized date strings', () => {
    const harness = createHarness();
    expect(() => harness.service.ensureSection('tag-1', '2026-02-29')).toThrow(
      InvalidTagJournalDateError
    );
    expect(() => harness.service.ensureSection('tag-1', '2026-7-16')).toThrow(
      InvalidTagJournalDateError
    );
  });

  test('identity is deterministic, component-safe, and workspace-scoped', () => {
    const a = getTagJournalSectionIdentity('a:b', 'c', '2026-07-16');
    const again = getTagJournalSectionIdentity('a:b', 'c', '2026-07-16');
    const differentTuple = getTagJournalSectionIdentity(
      'a',
      'b:c',
      '2026-07-16'
    );
    expect(a).toEqual(again);
    expect(a).not.toEqual(differentTuple);
    expect(a.sectionId).not.toBe(a.contentDocId);
  });
});

describe('TagJournalSectionService.ensureSection', () => {
  test('waits for all workspace storage to hydrate before materializing', async () => {
    const harness = createHarness({ storageReady: false });

    const pending = harness.service.ensureSection('tag-1', '2026-07-16');
    await Promise.resolve();
    expect(harness.createDoc).not.toHaveBeenCalled();

    harness.docsReady$.next(true);
    harness.docsLoaded$.next(true);
    harness.docPropertiesReady.next(true);
    harness.registryReady$.next(true);

    await expect(pending).resolves.toMatchObject({
      tagId: 'tag-1',
      dateKey: '2026-07-16',
    });
    expect(harness.createDoc).toHaveBeenCalledOnce();
  });

  test('keeps workspace hydration ready across ordinary storage pulses', () => {
    const harness = createHarness();

    expect(harness.service.storageReady$.value).toBe(true);
    harness.docsReady$.next(false);
    harness.docPropertiesReady.next(false);
    harness.registryReady$.next(false);
    expect(harness.service.storageReady$.value).toBe(true);

    const freshWorkspace = createHarness({ storageReady: false });
    expect(freshWorkspace.service.storageReady$.value).toBe(false);
  });

  test('hydrates existing editors from local catalog without remote sync', () => {
    const harness = createHarness({ storageReady: false });

    harness.docsLoaded$.next(true);
    harness.docPropertiesReady.next(true);
    harness.registryReady$.next(true);

    expect(harness.docsReady$.value).toBe(false);
    expect(harness.service.storageReady$.value).toBe(true);
  });

  test('keeps an embedded editor source valid during a raw registry pulse', async () => {
    const harness = createHarness();
    const record = await harness.service.ensureSection('tag-1', '2026-07-16');
    const properties = harness.docs.get(record.contentDocId)?.props;
    expect(properties).toBeDefined();
    harness.registryReady$.next(false);
    harness.registry.get.mockClear();
    harness.registry.get.mockImplementation(() => {
      throw new Error('raw registry is temporarily reconnecting');
    });

    expect(
      harness.service.isActiveContentSource(
        record.contentDocId,
        properties ?? {},
        record
      )
    ).toBe(true);
    expect(harness.registry.get).not.toHaveBeenCalled();
  });

  test('does not trust a stale active snapshot while the registry is readable', async () => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    const properties = harness.docs.get(active.contentDocId)?.props;
    harness.registry.setState(
      active.sectionId,
      'archived',
      active.updatedAt + 1
    );
    harness.registry.get.mockClear();

    expect(
      harness.service.isActiveContentSource(
        active.contentDocId,
        properties ?? {},
        active
      )
    ).toBe(false);
    expect(harness.registry.get).toHaveBeenCalledWith(active.sectionId);
  });

  test('materializes exactly once and does not add an ordinary tag', async () => {
    const harness = createHarness();
    const first = await harness.service.ensureSection('tag-1', '2026-07-16');
    const second = await harness.service.ensureSection('tag-1', '2026-07-16');

    expect(second).toEqual(first);
    expect(harness.createDoc).toHaveBeenCalledTimes(1);
    expect(harness.pages).toHaveLength(1);
    expect(harness.docs.get(first.contentDocId)?.meta.tags).toEqual([]);
    expect(harness.docs.get(first.contentDocId)?.props).toMatchObject(
      expectedProps(first)
    );
  });

  test('singleflights concurrent ensure calls for the same identity', async () => {
    const harness = createHarness();
    const first = harness.service.ensureSection('tag-1', '2026-07-16');
    const second = harness.service.ensureSection('tag-1', '2026-07-16');

    expect(second).toBe(first);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(harness.createDoc).toHaveBeenCalledOnce();
    expect(harness.pages).toHaveLength(1);
  });

  test('reconciles a duplicate observed immediately after local create', async () => {
    const harness = createHarness();
    harness.createDoc.mockImplementationOnce(({ id }: { id: string }) => {
      addPageMeta(harness.pages, id, { createDate: 2 });
      addPageMeta(harness.pages, id, { createDate: 1 });
      return harness.addDocRecord(id);
    });

    const record = await harness.service.ensureSection('tag-1', '2026-07-16');
    expect(
      getPageMetaEntries(harness.rootYDoc, record.contentDocId).entries
    ).toHaveLength(1);
  });

  test('does not materialize a document for a query-only empty slot', () => {
    const harness = createHarness();
    harness.service.getSectionsByDate('2026-07-16');
    expect(harness.createDoc).not.toHaveBeenCalled();
    expect(harness.records).toHaveLength(0);
  });

  test('ordinary date queries exclude archived records while all-state queries retain them', async () => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'archived' });

    expect(harness.service.getSectionsByDate('2026-07-16')).toEqual([]);
    expect(harness.service.getSectionsByDateAllStates('2026-07-16')).toEqual([
      expect.objectContaining({ state: 'archived' }),
    ]);
  });

  test('heals missing system properties and rebuilds a missing registry row', async () => {
    const harness = createHarness();
    const identity = harness.service.getIdentity('tag-1', '2026-07-16');
    addPageMeta(harness.pages, identity.contentDocId);
    harness.addDocRecord(identity.contentDocId, { hidden: true });

    const record = await harness.service.ensureSection('tag-1', '2026-07-16');
    expect(record.sectionId).toBe(identity.sectionId);
    expect(harness.docs.get(identity.contentDocId)?.props).toMatchObject(
      expectedProps(identity)
    );
    expect(harness.createDoc).not.toHaveBeenCalled();
    expect(harness.registry.createOrVerify).toHaveBeenCalledTimes(1);
  });

  test('marks a deterministic doc with confirmed conflicting metadata orphaned', async () => {
    const harness = createHarness();
    const identity = harness.service.getIdentity('tag-1', '2026-07-16');
    addPageMeta(harness.pages, identity.contentDocId);
    harness.addDocRecord(identity.contentDocId, { ownerTagId: 'other-tag' });

    await expect(
      harness.service.ensureSection('tag-1', '2026-07-16')
    ).rejects.toBeInstanceOf(TagJournalSectionOrphanedError);
    expect(harness.records.get(identity.sectionId)?.state).toBe('orphaned');
  });

  test('orphan persistence preserves a concurrently published future registry clock', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const identity = harness.service.getIdentity('tag-1', '2026-07-16');
    addPageMeta(harness.pages, identity.contentDocId);
    harness.addDocRecord(identity.contentDocId, { ownerTagId: 'other-tag' });
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const ensure = harness.service.ensureSection('tag-1', '2026-07-16');
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    const futureUpdatedAt = Date.now() + 60_000;
    harness.records.set(identity.sectionId, {
      version: 1,
      ...identity,
      tagId: 'tag-1',
      dateKey: '2026-07-16',
      timezone: 'Asia/Shanghai',
      state: 'active',
      createdAt: futureUpdatedAt,
      updatedAt: futureUpdatedAt,
    });
    resolveSync(true);

    await expect(ensure).rejects.toBeInstanceOf(TagJournalSectionOrphanedError);
    expect(harness.records.get(identity.sectionId)).toMatchObject({
      state: 'orphaned',
      updatedAt: futureUpdatedAt,
    });
    expect(harness.registry.setState).toHaveBeenLastCalledWith(
      identity.sectionId,
      'orphaned',
      futureUpdatedAt
    );
  });

  test('re-reads registry state after conflict permission resolves', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const identity = harness.service.getIdentity('tag-1', '2026-07-16');
    addPageMeta(harness.pages, identity.contentDocId);
    harness.addDocRecord(identity.contentDocId, { ownerTagId: 'other-tag' });
    let resolvePermission!: (allowed: boolean) => void;
    harness.guardService.can.mockImplementationOnce(
      () => new Promise(resolve => (resolvePermission = resolve))
    );

    const ensure = harness.service.ensureSection('tag-1', '2026-07-16');
    await vi.waitFor(() => expect(harness.guardService.can).toHaveBeenCalled());
    const now = Date.now();
    harness.records.set(identity.sectionId, {
      version: 1,
      ...identity,
      tagId: 'tag-1',
      dateKey: '2026-07-16',
      timezone: 'Asia/Shanghai',
      state: 'archived',
      createdAt: now,
      updatedAt: now,
    });
    resolvePermission(true);

    await expect(ensure).rejects.toBeInstanceOf(TagJournalSectionArchivedError);
    expect(harness.records.get(identity.sectionId)?.state).toBe('archived');
  });

  test('treats a registry-first reordered sync as pending and never creates a duplicate', async () => {
    const harness = createHarness();
    const identity = harness.service.getIdentity('tag-1', '2026-07-16');
    harness.records.set(identity.sectionId, {
      version: 1,
      ...identity,
      tagId: 'tag-1',
      dateKey: '2026-07-16',
      timezone: 'Asia/Shanghai',
      state: 'active',
      createdAt: 1,
      updatedAt: 1,
    });

    await expect(
      harness.service.ensureSection('tag-1', '2026-07-16')
    ).rejects.toBeInstanceOf(TagJournalSyncPendingError);
    expect(harness.createDoc).not.toHaveBeenCalled();
  });

  test('treats page-meta-first reordered sync without a doc record as pending', async () => {
    const harness = createHarness();
    const identity = harness.service.getIdentity('tag-1', '2026-07-16');
    addPageMeta(harness.pages, identity.contentDocId);

    await expect(
      harness.service.ensureSection('tag-1', '2026-07-16')
    ).rejects.toBeInstanceOf(TagJournalSyncPendingError);
    expect(harness.createDoc).not.toHaveBeenCalled();
  });

  test('re-reads remote state after permission resolves and does not create', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    let resolvePermission!: (allowed: boolean) => void;
    harness.guardService.can.mockImplementationOnce(
      () => new Promise(resolve => (resolvePermission = resolve))
    );
    const identity = harness.service.getIdentity('tag-1', '2026-07-16');
    const ensure = harness.service.ensureSection('tag-1', '2026-07-16');
    await vi.waitFor(() => expect(harness.guardService.can).toHaveBeenCalled());

    addPageMeta(harness.pages, identity.contentDocId);
    harness.addDocRecord(identity.contentDocId, expectedProps(identity));
    const now = Date.now();
    harness.records.set(identity.sectionId, {
      version: 1,
      ...identity,
      tagId: 'tag-1',
      dateKey: '2026-07-16',
      timezone: 'Asia/Shanghai',
      state: 'active',
      createdAt: now,
      updatedAt: now,
    });
    resolvePermission(true);

    await expect(ensure).resolves.toMatchObject(identity);
    expect(harness.createDoc).not.toHaveBeenCalled();
  });

  test('does not create a document if the catalog becomes unready while create permission is pending', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    let resolvePermission!: (allowed: boolean) => void;
    harness.guardService.can.mockImplementationOnce(
      () => new Promise(resolve => (resolvePermission = resolve))
    );

    const ensure = harness.service.ensureSection('tag-1', '2026-07-16');
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith(
        'Workspace_CreateDoc'
      )
    );
    harness.docsReady$.next(false);
    resolvePermission(true);

    await expect(ensure).rejects.toBeInstanceOf(
      TagJournalDocumentCatalogNotReadyError
    );
    expect(harness.createDoc).not.toHaveBeenCalled();
    expect(harness.records).toHaveLength(0);
  });

  test('does not create a document if metadata storage becomes unready while create permission is pending', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    let resolvePermission!: (allowed: boolean) => void;
    harness.guardService.can.mockImplementationOnce(
      () => new Promise(resolve => (resolvePermission = resolve))
    );

    const ensure = harness.service.ensureSection('tag-1', '2026-07-16');
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith(
        'Workspace_CreateDoc'
      )
    );
    harness.docPropertiesReady.next(false);
    resolvePermission(true);

    await expect(ensure).rejects.toBeInstanceOf(
      TagJournalDocumentMetadataNotReadyError
    );
    expect(harness.createDoc).not.toHaveBeenCalled();
    expect(harness.records).toHaveLength(0);
  });

  test('does not heal metadata if its storage becomes unready while update permission is pending', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const identity = harness.service.getIdentity('tag-1', '2026-07-16');
    addPageMeta(harness.pages, identity.contentDocId);
    const contentDoc = harness.addDocRecord(identity.contentDocId, {
      hidden: true,
    });
    let resolvePermission!: (allowed: boolean) => void;
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Doc_Properties_Update'
        ? new Promise(resolve => (resolvePermission = resolve))
        : Promise.resolve(true)
    );

    const ensure = harness.service.ensureSection('tag-1', '2026-07-16');
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith(
        'Doc_Properties_Update',
        identity.contentDocId
      )
    );
    harness.docPropertiesReady.next(false);
    resolvePermission(true);

    await expect(ensure).rejects.toBeInstanceOf(
      TagJournalDocumentMetadataNotReadyError
    );
    expect(contentDoc.props).toEqual({ hidden: true });
    expect(harness.records).toHaveLength(0);
  });

  test('aborts after permission if the owner tag disappears', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    let resolvePermission!: (allowed: boolean) => void;
    harness.guardService.can.mockImplementationOnce(
      () => new Promise(resolve => (resolvePermission = resolve))
    );
    const ensure = harness.service.ensureSection('tag-1', '2026-07-16');
    await vi.waitFor(() => expect(harness.guardService.can).toHaveBeenCalled());
    harness.tags.splice(0);
    resolvePermission(true);

    await expect(ensure).rejects.toBeInstanceOf(TagJournalTagNotFoundError);
    expect(harness.createDoc).not.toHaveBeenCalled();
  });

  test('tag deletion tombstone aborts an in-flight ensure before persistence', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    let resolvePermission!: (allowed: boolean) => void;
    harness.guardService.can.mockImplementationOnce(
      () => new Promise(resolve => (resolvePermission = resolve))
    );
    const ensure = harness.service.ensureSection('tag-1', '2026-07-16');
    await vi.waitFor(() => expect(harness.guardService.can).toHaveBeenCalled());
    const deletion = harness.coordinator.beginTagDeletion('tag-1');
    const concurrentDeletion = harness.coordinator.beginTagDeletion('tag-1');
    resolvePermission(true);

    await expect(concurrentDeletion).rejects.toBeInstanceOf(
      TagJournalDeletionInProgressError
    );
    await expect(ensure).rejects.toBeInstanceOf(
      TagJournalDeletionInProgressError
    );
    const deletionLease = await deletion;
    expect(harness.createDoc).not.toHaveBeenCalled();
    deletionLease.complete(false);

    await expect(
      harness.service.ensureSection('tag-1', '2026-07-16')
    ).resolves.toMatchObject({ tagId: 'tag-1' });
  });

  test('a stale deletion lease cannot clear a newer tombstone', async () => {
    const harness = createHarness();
    const first = await harness.coordinator.beginTagDeletion('tag-1');
    first.complete(false);
    const second = await harness.coordinator.beginTagDeletion('tag-1');

    expect(() => first.complete(false)).toThrow(
      TagJournalDeletionInProgressError
    );
    await expect(
      harness.service.ensureSection('tag-1', '2026-07-16')
    ).rejects.toBeInstanceOf(TagJournalDeletionInProgressError);

    second.complete(false);
    await expect(
      harness.service.ensureSection('tag-1', '2026-07-16')
    ).resolves.toMatchObject({ tagId: 'tag-1' });
  });

  test('reconciles page-meta created concurrently by two Yjs clients', async () => {
    const clientA = new YDoc();
    const pagesA = getOrCreatePages(clientA);
    const clientB = new YDoc();
    applyUpdate(clientB, encodeStateAsUpdate(clientA));
    const pagesB = getOrCreatePages(clientB);
    const identity = getTagJournalSectionIdentity(
      'workspace-1',
      'tag-1',
      '2026-07-16'
    );

    addPageMeta(pagesA, identity.contentDocId, {
      createDate: 20,
      updatedDate: 100,
      tags: ['a'],
    });
    addPageMeta(pagesB, identity.contentDocId, {
      createDate: 10,
      updatedDate: 200,
      tags: ['b'],
    });
    const updateA = encodeStateAsUpdate(clientA);
    const updateB = encodeStateAsUpdate(clientB);
    applyUpdate(clientA, updateB);
    applyUpdate(clientB, updateA);
    expect(
      getPageMetaEntries(clientA, identity.contentDocId).entries
    ).toHaveLength(2);

    const harness = createHarness({ rootYDoc: clientA });
    harness.addDocRecord(identity.contentDocId);
    await harness.service.ensureSection('tag-1', '2026-07-16');

    const [entry] = getPageMetaEntries(clientA, identity.contentDocId).entries;
    expect(entry.page.get('createDate')).toBe(10);
    expect(entry.page.get('updatedDate')).toBe(200);
    expect((entry.page.get('tags') as YArray<string>).toJSON()).toEqual([
      'a',
      'b',
    ]);
    expect(
      getPageMetaEntries(clientA, identity.contentDocId).entries
    ).toHaveLength(1);

    applyUpdate(
      clientB,
      encodeStateAsUpdate(clientA, encodeStateVector(clientB))
    );
    expect(
      getPageMetaEntries(clientB, identity.contentDocId).entries
    ).toHaveLength(1);
  });

  test('requires an existing owner tag', async () => {
    const harness = createHarness({ tags: [] });
    await expect(
      harness.service.ensureSection('tag-1', '2026-07-16')
    ).rejects.toBeInstanceOf(TagJournalTagNotFoundError);
  });
});

describe('Tag Journal state and permission boundaries', () => {
  test('normal collaborators can first-create without a nonexistent doc permission check', async () => {
    const harness = createHarness({
      flavour: 'cloud',
      can: action =>
        action === 'Workspace_CreateDoc' || action === 'Workspace_Sync',
    });
    const record = await harness.service.ensureSection('tag-1', '2026-07-16');
    expect(harness.guardService.can).toHaveBeenCalledWith(
      'Workspace_CreateDoc'
    );
    expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync');
    expect(harness.guardService.can).not.toHaveBeenCalledWith(
      'Doc_Properties_Update',
      record.contentDocId
    );
  });

  test('cloud healing checks registry sync and hidden doc properties separately', async () => {
    const harness = createHarness({
      flavour: 'cloud',
      can: action =>
        action === 'Workspace_Sync' || action === 'Doc_Properties_Update',
    });
    const identity = harness.service.getIdentity('tag-1', '2026-07-16');
    addPageMeta(harness.pages, identity.contentDocId);
    harness.addDocRecord(identity.contentDocId);

    await harness.service.ensureSection('tag-1', '2026-07-16');
    expect(harness.guardService.can).toHaveBeenCalledWith(
      'Doc_Properties_Update',
      identity.contentDocId
    );
    expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync');
    expect(harness.guardService.can).not.toHaveBeenCalledWith(
      'Workspace_Properties_Update'
    );
    expect(harness.createDoc).not.toHaveBeenCalled();
  });

  test('content-only healing does not require registry sync capability', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    delete harness.docs.get(active.contentDocId)?.props.hidden;
    harness.guardService.can.mockClear();
    harness.guardService.can.mockImplementation(
      async (action: string) => action === 'Doc_Properties_Update'
    );

    await harness.service.ensureSection('tag-1', '2026-07-16');
    expect(harness.guardService.can).toHaveBeenCalledWith(
      'Doc_Properties_Update',
      active.contentDocId
    );
    expect(harness.guardService.can).not.toHaveBeenCalledWith('Workspace_Sync');
  });

  test('registry-only repair does not require doc property capability', async () => {
    const harness = createHarness({
      flavour: 'cloud',
      can: action => action === 'Workspace_Sync',
    });
    const identity = harness.service.getIdentity('tag-1', '2026-07-16');
    addPageMeta(harness.pages, identity.contentDocId);
    harness.addDocRecord(identity.contentDocId, expectedProps(identity));

    await harness.service.ensureSection('tag-1', '2026-07-16');
    expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync');
    expect(harness.guardService.can).not.toHaveBeenCalledWith(
      'Doc_Properties_Update',
      identity.contentDocId
    );
  });

  test('cloud denial and shared mode fail before document creation', async () => {
    const denied = createHarness({ flavour: 'cloud', can: false });
    await expect(
      denied.service.ensureSection('tag-1', '2026-07-16')
    ).rejects.toBeInstanceOf(TagJournalPermissionError);
    expect(denied.createDoc).not.toHaveBeenCalled();

    const shared = createHarness({ flavour: 'cloud', shared: true });
    await expect(
      shared.service.ensureSection('tag-1', '2026-07-16')
    ).rejects.toBeInstanceOf(TagJournalPermissionError);
    expect(shared.guardService.can).not.toHaveBeenCalled();
  });

  test('ensure never revives archived or orphaned records', async () => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'archived' });
    await expect(
      harness.service.ensureSection('tag-1', '2026-07-16')
    ).rejects.toBeInstanceOf(TagJournalSectionArchivedError);

    harness.records.set(active.sectionId, { ...active, state: 'orphaned' });
    await expect(
      harness.service.ensureSection('tag-1', '2026-07-16')
    ).rejects.toBeInstanceOf(TagJournalSectionOrphanedError);
    await expect(
      harness.service.restoreSection(active.sectionId)
    ).rejects.toBeInstanceOf(TagJournalSectionOrphanedError);
  });

  test('archived records require an explicit permission-checked restore', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'archived' });
    harness.guardService.can.mockClear();

    const restored = await harness.service.restoreSection(active.sectionId);
    expect(restored?.state).toBe('active');
    expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync');
  });

  test('restore preserves a concurrent monotonic registry timestamp while permission is pending', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'archived' });
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const restore = harness.service.restoreSection(
      active.sectionId,
      active.updatedAt
    );
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    const concurrentUpdatedAt = active.updatedAt + 100;
    harness.records.set(active.sectionId, {
      ...active,
      state: 'archived',
      updatedAt: concurrentUpdatedAt,
    });
    resolveSync(true);

    await expect(restore).resolves.toMatchObject({
      state: 'active',
      updatedAt: concurrentUpdatedAt,
    });
    expect(harness.registry.setState).toHaveBeenLastCalledWith(
      active.sectionId,
      'active',
      concurrentUpdatedAt
    );
  });

  test('restore requires hidden doc property permission only when healing it', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'archived' });
    const contentDoc = harness.docs.get(active.contentDocId)!;
    delete contentDoc.props.hidden;
    harness.guardService.can.mockClear();
    harness.guardService.can.mockImplementation(
      async (action: string) => action === 'Workspace_Sync'
    );

    await expect(
      harness.service.restoreSection(active.sectionId)
    ).rejects.toBeInstanceOf(TagJournalPermissionError);
    expect(harness.guardService.can).toHaveBeenCalledWith(
      'Doc_Properties_Update',
      active.contentDocId
    );
    expect(harness.records.get(active.sectionId)?.state).toBe('archived');
    expect(contentDoc.props.hidden).toBeUndefined();
  });

  test('tag deletion interrupts restore while registry permission is pending', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'archived' });
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const restore = harness.service.restoreSection(active.sectionId);
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    let deletionSettled = false;
    const deletion = harness.coordinator
      .beginTagDeletion('tag-1')
      .then(lease => {
        deletionSettled = true;
        return lease;
      });
    await Promise.resolve();
    expect(deletionSettled).toBe(false);
    resolveSync(true);

    await expect(restore).rejects.toBeInstanceOf(
      TagJournalDeletionInProgressError
    );
    const deletionLease = await deletion;
    expect(harness.records.get(active.sectionId)?.state).toBe('archived');
    deletionLease.complete(false);
  });

  test('restore no-op still respects an existing deletion tombstone', async () => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    const deletionLease = await harness.coordinator.beginTagDeletion('tag-1');

    await expect(
      harness.service.restoreSection(active.sectionId)
    ).rejects.toBeInstanceOf(TagJournalDeletionInProgressError);

    deletionLease.complete(false);
  });

  test('tag deletion interrupts restore while doc-property healing is pending', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'archived' });
    const contentDoc = harness.docs.get(active.contentDocId)!;
    delete contentDoc.props.hidden;
    let resolveDocProperties!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Doc_Properties_Update'
        ? new Promise(resolve => (resolveDocProperties = resolve))
        : Promise.resolve(true)
    );

    const restore = harness.service.restoreSection(active.sectionId);
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith(
        'Doc_Properties_Update',
        active.contentDocId
      )
    );
    const deletion = harness.coordinator.beginTagDeletion('tag-1');
    resolveDocProperties(true);

    await expect(restore).rejects.toBeInstanceOf(
      TagJournalDeletionInProgressError
    );
    const deletionLease = await deletion;
    expect(harness.records.get(active.sectionId)?.state).toBe('archived');
    expect(contentDoc.props.hidden).toBeUndefined();
    deletionLease.complete(false);
  });

  test('restore fails closed if duplicate-page reconciliation dirties the document catalog', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'archived' });
    const contentDoc = harness.docs.get(active.contentDocId)!;
    delete contentDoc.props.hidden;
    addPageMeta(harness.pages, active.contentDocId, { createDate: 0 });
    harness.registry.setState.mockClear();

    const onWorkspaceUpdate = () => harness.docsReady$.next(false);
    harness.rootYDoc.on('update', onWorkspaceUpdate);
    try {
      await expect(
        harness.service.restoreSection(active.sectionId)
      ).rejects.toBeInstanceOf(TagJournalDocumentCatalogNotReadyError);
    } finally {
      harness.rootYDoc.off('update', onWorkspaceUpdate);
    }

    expect(contentDoc.props.hidden).toBeUndefined();
    expect(harness.records.get(active.sectionId)?.state).toBe('archived');
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test('orphan reconciliation never makes the section active implicitly', async () => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'orphaned' });

    const reconciled = await harness.service.reconcileOrphanedSection(
      active.sectionId
    );
    expect(reconciled?.state).toBe('archived');
    const restored = await harness.service.restoreSection(active.sectionId);
    expect(restored?.state).toBe('active');
  });

  test('orphan reconciliation fails closed if duplicate cleanup dirties the document catalog', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'orphaned' });
    const contentDoc = harness.docs.get(active.contentDocId)!;
    delete contentDoc.props.hidden;
    addPageMeta(harness.pages, active.contentDocId, { createDate: 0 });
    harness.registry.setState.mockClear();

    const onWorkspaceUpdate = () => harness.docsReady$.next(false);
    harness.rootYDoc.on('update', onWorkspaceUpdate);
    try {
      await expect(
        harness.service.reconcileOrphanedSection(active.sectionId)
      ).rejects.toBeInstanceOf(TagJournalDocumentCatalogNotReadyError);
    } finally {
      harness.rootYDoc.off('update', onWorkspaceUpdate);
    }

    expect(contentDoc.props.hidden).toBeUndefined();
    expect(harness.records.get(active.sectionId)?.state).toBe('orphaned');
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test('orphan reconciliation preserves a concurrent monotonic registry timestamp while permission is pending', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'orphaned' });
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const reconcile = harness.service.reconcileOrphanedSection(
      active.sectionId,
      active.updatedAt
    );
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    const concurrentUpdatedAt = active.updatedAt + 100;
    harness.records.set(active.sectionId, {
      ...active,
      state: 'orphaned',
      updatedAt: concurrentUpdatedAt,
    });
    resolveSync(true);

    await expect(reconcile).resolves.toMatchObject({
      state: 'archived',
      updatedAt: concurrentUpdatedAt,
    });
    expect(harness.registry.setState).toHaveBeenLastCalledWith(
      active.sectionId,
      'archived',
      concurrentUpdatedAt
    );
  });

  test('orphan reconciliation honors a concurrent state transition while permission is pending', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'orphaned' });
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.registry.setState.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const reconcile = harness.service.reconcileOrphanedSection(
      active.sectionId,
      active.updatedAt
    );
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    harness.records.set(active.sectionId, {
      ...active,
      state: 'active',
      updatedAt: active.updatedAt + 100,
    });
    resolveSync(true);

    await expect(reconcile).resolves.toMatchObject({
      state: 'active',
      updatedAt: active.updatedAt + 100,
    });
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test('restore treats unready metadata storage as pending, not corruption', async () => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.records.set(active.sectionId, { ...active, state: 'archived' });
    harness.docPropertiesReady.next(false);
    vi.useFakeTimers();
    try {
      const restore = harness.service.restoreSection(active.sectionId);
      const rejection = expect(restore).rejects.toThrow(
        'Document metadata storage is not ready'
      );
      await vi.advanceTimersByTimeAsync(15_001);
      await rejection;
      expect(harness.records.get(active.sectionId)?.state).toBe('archived');
    } finally {
      vi.useRealTimers();
    }
  });

  test('archive fails closed when cloud metadata permission is denied', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.guardService.can.mockResolvedValue(false);

    await expect(
      harness.service.archiveSection(active.sectionId)
    ).rejects.toBeInstanceOf(TagJournalPermissionError);
    expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync');
    expect(harness.records.get(active.sectionId)?.state).toBe('active');
  });

  test('archive preserves a concurrent monotonic registry timestamp while permission is pending', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const archive = harness.service.archiveSection(
      active.sectionId,
      active.updatedAt
    );
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    const concurrentUpdatedAt = active.updatedAt + 100;
    harness.records.set(active.sectionId, {
      ...active,
      updatedAt: concurrentUpdatedAt,
    });
    resolveSync(true);

    await expect(archive).resolves.toMatchObject({
      state: 'archived',
      updatedAt: concurrentUpdatedAt,
    });
    expect(harness.registry.setState).toHaveBeenLastCalledWith(
      active.sectionId,
      'archived',
      concurrentUpdatedAt
    );
  });

  test('archiveTag re-reads each row and preserves concurrent registry clocks after permission', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const first = await harness.service.ensureSection('tag-1', '2026-07-16');
    const second = await harness.service.ensureSection('tag-1', '2026-07-17');
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.registry.setState.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const archive = harness.service.archiveTag('tag-1', first.updatedAt);
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    const concurrentUpdatedAt =
      Math.max(first.updatedAt, second.updatedAt) + 100;
    harness.records.set(first.sectionId, {
      ...first,
      updatedAt: concurrentUpdatedAt,
    });
    harness.records.set(second.sectionId, {
      ...second,
      state: 'archived',
      updatedAt: concurrentUpdatedAt + 1,
    });
    resolveSync(true);

    await expect(archive).resolves.toBe(1);
    expect(harness.records.get(first.sectionId)).toMatchObject({
      state: 'archived',
      updatedAt: concurrentUpdatedAt,
    });
    expect(harness.records.get(second.sectionId)).toMatchObject({
      state: 'archived',
      updatedAt: concurrentUpdatedAt + 1,
    });
    expect(harness.registry.setState).toHaveBeenCalledTimes(1);
    expect(harness.registry.setState).toHaveBeenCalledWith(
      first.sectionId,
      'archived',
      concurrentUpdatedAt
    );
    expect(harness.registry.archiveTag).not.toHaveBeenCalled();
  });

  test('markOrphaned gives up when the registry clock advances while permission is pending', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const mark = harness.service.markOrphaned(
      active.sectionId,
      active.updatedAt
    );
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    const concurrentUpdatedAt = active.updatedAt + 100;
    harness.records.set(active.sectionId, {
      ...active,
      updatedAt: concurrentUpdatedAt,
    });
    resolveSync(true);

    await expect(mark).resolves.toEqual({
      ...active,
      updatedAt: concurrentUpdatedAt,
    });
    expect(harness.records.get(active.sectionId)).toEqual({
      ...active,
      updatedAt: concurrentUpdatedAt,
    });
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test('markOrphaned does not undo a concurrent orphan reconciliation while permission is pending', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    let resolveFirstSync!: (allowed: boolean) => void;
    let syncCalls = 0;
    harness.guardService.can.mockClear();
    harness.registry.setState.mockClear();
    harness.guardService.can.mockImplementation((action: string) => {
      if (action !== 'Workspace_Sync') return Promise.resolve(true);
      syncCalls++;
      if (syncCalls === 1) {
        return new Promise(resolve => (resolveFirstSync = resolve));
      }
      return Promise.resolve(true);
    });

    const staleMark = harness.service.markOrphaned(
      active.sectionId,
      active.updatedAt
    );
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    harness.records.set(active.sectionId, {
      ...active,
      state: 'orphaned',
      updatedAt: active.updatedAt + 100,
    });

    const reconciled = await harness.service.reconcileOrphanedSection(
      active.sectionId,
      active.updatedAt + 200
    );
    expect(reconciled).toMatchObject({
      state: 'archived',
      updatedAt: active.updatedAt + 200,
    });
    resolveFirstSync(true);

    await expect(staleMark).resolves.toEqual(reconciled);
    expect(harness.records.get(active.sectionId)).toEqual(reconciled);
    expect(harness.registry.setState).toHaveBeenCalledTimes(1);
    expect(harness.registry.setState).toHaveBeenLastCalledWith(
      active.sectionId,
      'archived',
      active.updatedAt + 200
    );
  });

  test('markOrphaned does not overwrite a recreated row with the same deterministic id', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.registry.setState.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const staleMark = harness.service.markOrphaned(active.sectionId);
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    harness.records.delete(active.sectionId);
    const recreated = {
      ...active,
      createdAt: active.createdAt + 100,
      updatedAt: active.updatedAt + 100,
    };
    harness.records.set(active.sectionId, recreated);
    resolveSync(true);

    await expect(staleMark).resolves.toEqual(recreated);
    expect(harness.records.get(active.sectionId)).toEqual(recreated);
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test('markOrphaned does not overwrite a same-millisecond replacement whose clock advanced', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const ensured = await harness.service.ensureSection('tag-1', '2026-07-16');
    const fixedTime = 1_785_856_800_000;
    const initial = {
      ...ensured,
      createdAt: fixedTime,
      updatedAt: fixedTime,
    };
    harness.records.set(initial.sectionId, initial);
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.registry.setState.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const staleMark = harness.service.markOrphaned(
      initial.sectionId,
      fixedTime
    );
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    harness.records.delete(initial.sectionId);
    const replacement = { ...initial, updatedAt: fixedTime + 1 };
    harness.records.set(initial.sectionId, replacement);
    resolveSync(true);

    await expect(staleMark).resolves.toEqual(replacement);
    expect(harness.records.get(initial.sectionId)).toEqual(replacement);
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test('markOrphaned treats an exactly reproduced persisted snapshot as the same logical section', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const ensured = await harness.service.ensureSection('tag-1', '2026-07-16');
    const fixedTime = 1_785_856_800_000;
    const initial = {
      ...ensured,
      createdAt: fixedTime,
      updatedAt: fixedTime,
    };
    harness.records.set(initial.sectionId, initial);
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.registry.setState.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const mark = harness.service.markOrphaned(initial.sectionId, fixedTime);
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    harness.records.delete(initial.sectionId);
    // Registry records expose persisted values, not an ORM/Yjs row revision.
    // Recreating every field byte-for-byte therefore preserves the same
    // logical Tag/date section snapshot and is safe to transition.
    harness.records.set(initial.sectionId, { ...initial });
    resolveSync(true);

    await expect(mark).resolves.toEqual({
      ...initial,
      state: 'orphaned',
    });
    expect(harness.registry.setState).toHaveBeenCalledOnce();
    expect(harness.registry.setState).toHaveBeenCalledWith(
      initial.sectionId,
      'orphaned',
      fixedTime
    );
  });

  test('markOrphaned returns an already-orphaned row without requesting write permission', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    const orphaned = { ...active, state: 'orphaned' as const };
    harness.records.set(active.sectionId, orphaned);
    harness.guardService.can.mockClear();

    await expect(
      harness.service.markOrphaned(active.sectionId)
    ).resolves.toEqual(orphaned);
    expect(harness.guardService.can).not.toHaveBeenCalled();
  });

  test('markOrphaned returns safely when the row disappears while permission is pending', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.registry.setState.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const mark = harness.service.markOrphaned(active.sectionId);
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    harness.records.delete(active.sectionId);
    resolveSync(true);

    await expect(mark).resolves.toBeUndefined();
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test('archives an active section only after 24 hours of persistent plain-whitespace content', async () => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    const content = harness.docs.get(active.contentDocId)!;
    content.blockSuiteDoc = makeContentStore({
      paragraphs: ['', '  \n\t', '\r\n'],
    });
    content.meta$.value.updatedDate = active.updatedAt;
    const firstObservationAt = active.updatedAt;

    await expect(
      harness.service.archiveStaleEmptySections('tag-1', firstObservationAt)
    ).resolves.toEqual([]);
    expect(harness.records.get(active.sectionId)).toMatchObject({
      state: 'active',
      emptySince: firstObservationAt,
    });

    await expect(
      harness.service.archiveStaleEmptySections(
        'tag-1',
        firstObservationAt + 24 * 60 * 60 * 1000 - 1
      )
    ).resolves.toEqual([]);
    expect(harness.records.get(active.sectionId)?.state).toBe('active');

    const archiveAt = firstObservationAt + 24 * 60 * 60 * 1000;
    await expect(
      harness.service.archiveStaleEmptySections('tag-1', archiveAt)
    ).resolves.toEqual([active.sectionId]);
    expect(harness.records.get(active.sectionId)?.state).toBe('archived');
    expect(harness.registry.setState).toHaveBeenCalledWith(
      active.sectionId,
      'archived',
      archiveAt
    );
    expect(harness.service.getSectionsByTag('tag-1')).toEqual([]);
    expect(harness.service.getSection(active.sectionId)?.state).toBe(
      'archived'
    );
  });

  test('resets the persistent empty clock when the synchronized content version changes', async () => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    const content = harness.docs.get(active.contentDocId)!;
    content.meta$.value.updatedDate = active.updatedAt;

    await harness.service.archiveStaleEmptySection(
      active.sectionId,
      active.updatedAt
    );
    const firstObservation = harness.records.get(active.sectionId)!;
    const firstVersion = firstObservation.emptyContentVersion;

    content.yDoc.getMap('test').set('revision', 1);
    content.meta$.value.updatedDate = active.updatedAt + 1;
    const resetAt = firstObservation.emptySince! + 24 * 60 * 60 * 1000;
    await expect(
      harness.service.archiveStaleEmptySection(active.sectionId, resetAt)
    ).resolves.toBeUndefined();
    const resetObservation = harness.records.get(active.sectionId)!;
    expect(resetObservation).toMatchObject({
      state: 'active',
      emptySince: resetAt,
    });
    expect(resetObservation.emptyContentVersion).not.toBe(firstVersion);

    await expect(
      harness.service.archiveStaleEmptySection(
        active.sectionId,
        resetAt + 24 * 60 * 60 * 1000
      )
    ).resolves.toMatchObject({ state: 'archived' });
  });

  test('clears a persistent empty observation when synchronized content becomes non-empty', async () => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    const content = harness.docs.get(active.contentDocId)!;
    content.meta$.value.updatedDate = active.updatedAt;
    await harness.service.archiveStaleEmptySection(
      active.sectionId,
      active.updatedAt
    );
    expect(harness.records.get(active.sectionId)?.emptySince).toBeDefined();

    content.yDoc.getMap('test').set('revision', 1);
    content.blockSuiteDoc = makeContentStore({ paragraphs: ['not empty'] });
    content.meta$.value.updatedDate = active.updatedAt + 1;
    await expect(
      harness.service.archiveStaleEmptySection(
        active.sectionId,
        active.updatedAt + 1
      )
    ).resolves.toBeUndefined();
    expect(harness.records.get(active.sectionId)).toMatchObject({
      state: 'active',
    });
    expect(harness.records.get(active.sectionId)?.emptySince).toBeUndefined();
    expect(
      harness.records.get(active.sectionId)?.emptyContentVersion
    ).toBeUndefined();
  });

  test('workspace housekeeping observes unseen empty sections once, then skips them before 24 hours', async () => {
    const harness = createHarness();
    const stale = await harness.service.ensureSection('tag-1', '2026-07-15');
    const recent = await harness.service.ensureSection('tag-1', '2026-07-16');
    const now = recent.updatedAt + 24 * 60 * 60 * 1000 + 1;
    harness.docs.get(stale.contentDocId)!.meta$.value.updatedDate =
      stale.updatedAt;
    harness.docs.get(recent.contentDocId)!.meta$.value.updatedDate = now;
    harness.openDoc.mockClear();

    await expect(
      harness.service.archiveStaleEmptySectionsInWorkspace(now)
    ).resolves.toEqual([]);
    expect(harness.openDoc.mock.calls.map(([docId]) => docId)).toEqual([
      stale.contentDocId,
      recent.contentDocId,
    ]);
    expect(harness.records.get(stale.sectionId)).toMatchObject({
      state: 'active',
      emptySince: now,
    });
    expect(harness.records.get(recent.sectionId)).toMatchObject({
      state: 'active',
      emptySince: now,
    });

    await expect(
      harness.service.archiveStaleEmptySectionsInWorkspace(now + 60 * 60 * 1000)
    ).resolves.toEqual([]);
    expect(harness.openDoc).toHaveBeenCalledTimes(2);
  });

  test('keeps empty sections when either source or registry activity is newer than 24 hours', async () => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    const content = harness.docs.get(active.contentDocId)!;
    const now = active.updatedAt + 48 * 60 * 60 * 1000;

    content.meta$.value.updatedDate = now - 23 * 60 * 60 * 1000;
    await expect(
      harness.service.archiveStaleEmptySection(active.sectionId, now)
    ).resolves.toBeUndefined();

    content.meta$.value.updatedDate = active.updatedAt;
    harness.records.set(active.sectionId, {
      ...active,
      updatedAt: now - 23 * 60 * 60 * 1000,
    });
    await expect(
      harness.service.archiveStaleEmptySection(active.sectionId, now)
    ).resolves.toBeUndefined();
    expect(harness.records.get(active.sectionId)?.state).toBe('active');
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test.each([
    ['visible text', makeContentStore({ paragraphs: ['hello'] })],
    [
      'an inline reference encoded as whitespace',
      makeContentStore({
        paragraphs: [' '],
        paragraphAttributes: {
          reference: { type: 'LinkedPage', pageId: 'other-doc' },
        },
      }),
    ],
    [
      'a non-text attachment block',
      makeContentStore({
        extraBlock: fakeBlock('affine:attachment'),
      }),
    ],
    ['a formatted heading block', makeContentStore({ paragraphType: 'h1' })],
    [
      'a block comment',
      makeContentStore({ paragraphComments: { 'comment-1': true } }),
    ],
    ['a canvas element', makeContentStore({ surfaceEmpty: false })],
    ['a missing root', { root: null }],
  ])('fails closed and keeps stale content containing %s', async (_, store) => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    const content = harness.docs.get(active.contentDocId)!;
    content.blockSuiteDoc = store;
    content.meta$.value.updatedDate = active.updatedAt;
    const now = active.updatedAt + 24 * 60 * 60 * 1000 + 1;

    await expect(
      harness.service.archiveStaleEmptySection(active.sectionId, now)
    ).resolves.toBeUndefined();
    expect(harness.records.get(active.sectionId)?.state).toBe('active');
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test('rechecks content after cloud permission resolves so concurrent input wins', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    const content = harness.docs.get(active.contentDocId)!;
    content.meta$.value.updatedDate = active.updatedAt;
    const now = active.updatedAt + 24 * 60 * 60 * 1000 + 1;
    let resolveSync!: (allowed: boolean) => void;
    harness.guardService.can.mockClear();
    harness.guardService.can.mockImplementation((action: string) =>
      action === 'Workspace_Sync'
        ? new Promise(resolve => (resolveSync = resolve))
        : Promise.resolve(true)
    );

    const cleanup = harness.service.archiveStaleEmptySection(
      active.sectionId,
      now
    );
    await vi.waitFor(() =>
      expect(harness.guardService.can).toHaveBeenCalledWith('Workspace_Sync')
    );
    const note = content.blockSuiteDoc.root!.children.find(
      block => block.flavour === 'affine:note'
    )!;
    const text = note.children[0].props!.text!;
    text.value = 'concurrent input';
    text.deltas$.value = [{ insert: text.value }];
    content.meta$.value.updatedDate = now;
    resolveSync(true);

    await expect(cleanup).resolves.toBeUndefined();
    expect(harness.records.get(active.sectionId)?.state).toBe('active');
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test('fails closed when the source document cannot finish syncing', async () => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    const content = harness.docs.get(active.contentDocId)!;
    content.meta$.value.updatedDate = active.updatedAt;
    harness.docSyncWaits.set(active.contentDocId, () =>
      Promise.reject(new Error('offline'))
    );

    await expect(
      harness.service.archiveStaleEmptySection(
        active.sectionId,
        active.updatedAt + 24 * 60 * 60 * 1000 + 1
      )
    ).resolves.toBeUndefined();
    expect(harness.records.get(active.sectionId)?.state).toBe('active');
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test('aborts a timed-out content-load waiter instead of leaving it pending', async () => {
    vi.useFakeTimers();
    try {
      const harness = createHarness({ flavour: 'cloud' });
      const active = await harness.service.ensureSection('tag-1', '2026-07-16');
      let observedSignal: AbortSignal | undefined;
      let activeWaiters = 0;
      harness.docSyncWaits.set(active.contentDocId, abort => {
        observedSignal = abort;
        activeWaiters++;
        return new Promise<void>((_, reject) => {
          abort?.addEventListener(
            'abort',
            () => {
              activeWaiters--;
              reject(abort.reason);
            },
            { once: true }
          );
        });
      });

      const cleanup = harness.service.archiveStaleEmptySection(
        active.sectionId,
        active.updatedAt
      );
      const result = expect(cleanup).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(15_001);
      await result;

      expect(observedSignal?.aborted).toBe(true);
      expect(activeWaiters).toBe(0);
      expect(harness.records.get(active.sectionId)?.state).toBe('active');
    } finally {
      vi.useRealTimers();
    }
  });

  test('cloud housekeeping waits for the remote registry before inspecting or archiving', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.docs.get(active.contentDocId)!.meta$.value.updatedDate =
      active.updatedAt;
    harness.registrySynchronized$.next(false);

    const cleanup = harness.service.archiveStaleEmptySection(
      active.sectionId,
      active.updatedAt + 24 * 60 * 60 * 1000 + 1
    );
    await vi.waitFor(() =>
      expect(harness.registry.waitUntilSynchronized).toHaveBeenCalled()
    );
    expect(harness.openDoc).not.toHaveBeenCalled();
    expect(harness.records.get(active.sectionId)?.state).toBe('active');

    harness.registrySynchronized$.next(true);
    await expect(cleanup).resolves.toBeUndefined();
    const observed = harness.records.get(active.sectionId)!;
    expect(observed.emptySince).toBeDefined();
    expect(harness.waitForSynced).toHaveBeenCalledWith(
      active.contentDocId,
      expect.any(AbortSignal)
    );
    await expect(
      harness.service.archiveStaleEmptySection(
        active.sectionId,
        observed.emptySince! + 24 * 60 * 60 * 1000
      )
    ).resolves.toMatchObject({ state: 'archived' });
  });

  test('cloud housekeeping waits for remote content sync and rechecks it after permission', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.docs.get(active.contentDocId)!.meta$.value.updatedDate =
      active.updatedAt;
    let resolveRemoteSync!: () => void;
    const remoteSync = new Promise<void>(resolve => {
      resolveRemoteSync = resolve;
    });
    harness.remoteSyncWaits.set(active.contentDocId, () => remoteSync);

    const cleanup = harness.service.archiveStaleEmptySection(
      active.sectionId,
      active.updatedAt + 24 * 60 * 60 * 1000 + 1
    );
    await vi.waitFor(() =>
      expect(harness.waitForSynced).toHaveBeenCalledWith(
        active.contentDocId,
        expect.any(AbortSignal)
      )
    );
    expect(harness.registry.setState).not.toHaveBeenCalled();
    expect(harness.records.get(active.sectionId)?.state).toBe('active');

    resolveRemoteSync();
    await expect(cleanup).resolves.toBeUndefined();
    expect(harness.waitForSynced).toHaveBeenCalledTimes(4);
    const observed = harness.records.get(active.sectionId)!;
    await expect(
      harness.service.archiveStaleEmptySection(
        active.sectionId,
        observed.emptySince! + 24 * 60 * 60 * 1000
      )
    ).resolves.toMatchObject({ state: 'archived' });
  });

  test('cloud housekeeping also waits for root metadata and doc-properties synchronization', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    let resolveRootSync!: () => void;
    const rootSync = new Promise<void>(resolve => {
      resolveRootSync = resolve;
    });
    harness.remoteSyncWaits.set('workspace-1', () => rootSync);
    harness.docPropertiesSynchronized.next(false);

    const cleanup = harness.service.archiveStaleEmptySection(
      active.sectionId,
      active.updatedAt
    );
    await vi.waitFor(() =>
      expect(harness.waitForSynced).toHaveBeenCalledWith(
        'workspace-1',
        expect.any(AbortSignal)
      )
    );
    expect(harness.records.get(active.sectionId)?.emptySince).toBeUndefined();

    harness.docPropertiesSynchronized.next(true);
    await Promise.resolve();
    expect(harness.records.get(active.sectionId)?.emptySince).toBeUndefined();
    resolveRootSync();
    await expect(cleanup).resolves.toBeUndefined();
    expect(harness.records.get(active.sectionId)?.emptySince).toBe(
      active.updatedAt
    );
  });

  test('requires all four remote domains to be synchronized at the same time', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    const content = harness.docs.get(active.contentDocId)!;
    content.meta$.value.updatedDate = active.updatedAt;

    await harness.service.archiveStaleEmptySection(
      active.sectionId,
      active.updatedAt
    );
    const observed = harness.records.get(active.sectionId)!;
    expect(observed.emptySince).toBe(active.updatedAt);
    harness.waitForSynced.mockClear();

    const contentState$ = harness.docState$(active.contentDocId);
    harness.docPropertiesSynchronized.next(false);
    const cleanup = harness.service.archiveStaleEmptySection(
      active.sectionId,
      observed.emptySince! + 24 * 60 * 60 * 1000
    );
    await vi.waitFor(() =>
      expect(harness.waitForSynced).toHaveBeenCalledWith(
        active.contentDocId,
        expect.any(AbortSignal)
      )
    );

    // The content waiter has already seen "synced", but while doc-properties
    // is still pending a remote edit makes the content domain dirty again.
    contentState$.next({
      ...contentState$.value,
      synced: false,
      syncing: true,
    });
    const paragraph = content.blockSuiteDoc.root!.children.find(
      block => block.flavour === 'affine:note'
    )!.children[0];
    paragraph.props!.text = fakeText('remote content');
    content.yDoc.getMap('remote').set('revision', 1);
    content.meta$.value.updatedDate = active.updatedAt + 1;
    harness.docPropertiesSynchronized.next(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.records.get(active.sectionId)).toMatchObject({
      state: 'active',
      emptySince: observed.emptySince,
    });
    expect(harness.registry.setState).not.toHaveBeenCalled();

    contentState$.next({
      ...contentState$.value,
      synced: true,
      syncing: false,
    });
    await expect(cleanup).resolves.toBeUndefined();
    expect(harness.records.get(active.sectionId)?.state).toBe('active');
    expect(harness.records.get(active.sectionId)?.emptySince).toBeUndefined();
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test('remote synchronization failure is fail-closed and retried on the next sweep', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.docs.get(active.contentDocId)!.meta$.value.updatedDate =
      active.updatedAt;
    const now = active.updatedAt + 24 * 60 * 60 * 1000 + 1;
    harness.remoteSyncWaits.set(active.contentDocId, () =>
      Promise.reject(new Error('offline'))
    );

    await expect(
      harness.service.archiveStaleEmptySection(active.sectionId, now)
    ).resolves.toBeUndefined();
    expect(harness.records.get(active.sectionId)?.state).toBe('active');

    harness.remoteSyncWaits.delete(active.contentDocId);
    await expect(
      harness.service.archiveStaleEmptySection(active.sectionId, now)
    ).resolves.toBeUndefined();
    const observed = harness.records.get(active.sectionId)!;
    await expect(
      harness.service.archiveStaleEmptySection(
        active.sectionId,
        observed.emptySince! + 24 * 60 * 60 * 1000
      )
    ).resolves.toMatchObject({ state: 'archived' });
    expect(harness.waitForSynced).toHaveBeenCalledTimes(10);
  });

  test('workspace sweep opens its content-sync circuit after the first remote failure', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const first = await harness.service.ensureSection('tag-1', '2026-07-15');
    const second = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.docs.get(first.contentDocId)!.meta$.value.updatedDate =
      first.updatedAt;
    harness.docs.get(second.contentDocId)!.meta$.value.updatedDate =
      second.updatedAt;
    harness.remoteSyncWaits.set(first.contentDocId, () =>
      Promise.reject(new Error('offline'))
    );
    harness.openDoc.mockClear();

    await expect(
      harness.service.archiveStaleEmptySectionsInWorkspace(
        Math.max(first.updatedAt, second.updatedAt) + 24 * 60 * 60 * 1000 + 1
      )
    ).resolves.toEqual([]);
    expect(harness.openDoc.mock.calls.map(([docId]) => docId)).toEqual([
      first.contentDocId,
    ]);
    expect(harness.records.get(first.sectionId)?.state).toBe('active');
    expect(harness.records.get(second.sectionId)?.state).toBe('active');
  });

  test('a per-section read denial does not starve later cleanup candidates', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const denied = await harness.service.ensureSection('tag-1', '2026-07-15');
    const allowed = await harness.service.ensureSection('tag-1', '2026-07-16');
    const observedAt = Math.max(denied.updatedAt, allowed.updatedAt);
    await harness.service.archiveStaleEmptySectionsInWorkspace(observedAt);
    expect(harness.records.get(denied.sectionId)?.emptySince).toBe(observedAt);
    expect(harness.records.get(allowed.sectionId)?.emptySince).toBe(observedAt);

    harness.guardService.can.mockImplementation(
      async (action: string, targetId?: string) =>
        action !== 'Doc_Read' || targetId !== denied.contentDocId
    );
    await expect(
      harness.service.archiveStaleEmptySectionsInWorkspace(
        observedAt + 24 * 60 * 60 * 1000
      )
    ).resolves.toEqual([allowed.sectionId]);
    expect(harness.records.get(denied.sectionId)?.state).toBe('active');
    expect(harness.records.get(allowed.sectionId)?.state).toBe('archived');
  });

  test('skips a synchronized non-empty section until its evidence signature changes', async () => {
    const harness = createHarness();
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    const content = harness.docs.get(active.contentDocId)!;
    content.blockSuiteDoc = makeContentStore({ paragraphs: ['keep me'] });
    content.meta$.value.updatedDate = active.updatedAt;
    const now = active.updatedAt + 48 * 60 * 60 * 1000;
    harness.openDoc.mockClear();

    await expect(
      harness.service.archiveStaleEmptySection(active.sectionId, now)
    ).resolves.toBeUndefined();
    await expect(
      harness.service.archiveStaleEmptySection(active.sectionId, now + 60_000)
    ).resolves.toBeUndefined();
    expect(harness.openDoc).toHaveBeenCalledOnce();

    content.meta$.value.updatedDate = active.updatedAt + 1;
    await expect(
      harness.service.archiveStaleEmptySection(active.sectionId, now + 60_001)
    ).resolves.toBeUndefined();
    expect(harness.openDoc).toHaveBeenCalledTimes(2);
  });

  test('never inspects or archives stale content without cloud read permission', async () => {
    const harness = createHarness({ flavour: 'cloud' });
    const active = await harness.service.ensureSection('tag-1', '2026-07-16');
    harness.docs.get(active.contentDocId)!.meta$.value.updatedDate =
      active.updatedAt;
    harness.guardService.can.mockClear();
    harness.openDoc.mockClear();
    harness.guardService.can.mockImplementation(
      async (action: string) => action !== 'Doc_Read'
    );

    await expect(
      harness.service.archiveStaleEmptySection(
        active.sectionId,
        active.updatedAt + 24 * 60 * 60 * 1000 + 1
      )
    ).rejects.toBeInstanceOf(TagJournalPermissionError);
    expect(harness.guardService.can).toHaveBeenCalledWith(
      'Doc_Read',
      active.contentDocId
    );
    expect(harness.openDoc).not.toHaveBeenCalled();
    expect(harness.records.get(active.sectionId)?.state).toBe('active');
  });
});

describe('TagJournalTagLifecycle', () => {
  const createLifecycleHarness = (
    states: TagJournalSectionRecord['state'][],
    assertCanSyncRegistry = vi.fn(async () => {}),
    initiallySynchronized = true
  ) => {
    const records = new Map<string, TagJournalSectionRecord>(
      states.map((state, index) => {
        const sectionId = `section-${index}`;
        return [
          sectionId,
          {
            version: 1,
            sectionId,
            tagId: 'tag-1',
            dateKey: `2026-07-${String(index + 1).padStart(2, '0')}`,
            timezone: 'Asia/Shanghai',
            contentDocId: `content-${index}`,
            state,
            createdAt: 1,
            updatedAt: index + 1,
          },
        ];
      })
    );
    const registry = {
      isSynchronized: initiallySynchronized,
      waitUntilReady: vi.fn(async () => {}),
      waitUntilSynchronized: vi.fn(async () => {}),
      assertSynchronized: vi.fn(() => {}),
      assertNoSynchronizationFailure: vi.fn(() => {}),
      bootstrapSynchronization: vi.fn(),
      queryByTag: vi.fn(() => Array.from(records.values())),
      get: vi.fn((sectionId: string) => records.get(sectionId)),
      setState: vi.fn(
        (
          sectionId: string,
          state: TagJournalSectionRecord['state'],
          updatedAt: number
        ) => {
          const current = records.get(sectionId);
          if (!current) return undefined;
          const next = { ...current, state, updatedAt };
          records.set(sectionId, next);
          return next;
        }
      ),
    };
    const permission = { assertCanSyncRegistry };
    const deletionLease = {
      tagId: 'tag-1',
      assertOwner: vi.fn(),
      complete: vi.fn(),
    };
    const coordinator = {
      beginTagDeletion: vi.fn(async () => deletionLease),
    };
    const framework = new Framework();
    framework
      .store(
        TagJournalSectionRegistry,
        registry as unknown as TagJournalSectionRegistry
      )
      .service(
        TagJournalPermissionService,
        permission as unknown as TagJournalPermissionService
      )
      .service(
        TagJournalLifecycleCoordinator,
        coordinator as unknown as TagJournalLifecycleCoordinator
      )
      .service(TagJournalTagLifecycle, [
        TagJournalSectionRegistry,
        TagJournalPermissionService,
        TagJournalLifecycleCoordinator,
      ]);
    return {
      assertCanSyncRegistry,
      coordinator,
      deletionLease,
      lifecycle: framework.provider().get(TagJournalTagLifecycle),
      records,
      registry,
    };
  };

  test('archives active sections before tag deletion', async () => {
    const harness = createLifecycleHarness(['active']);

    await harness.lifecycle.beforeDeleteTag('tag-1');
    expect(harness.registry.waitUntilSynchronized).toHaveBeenCalledOnce();
    expect(harness.assertCanSyncRegistry).toHaveBeenCalledOnce();
    expect(harness.records.get('section-0')?.state).toBe('archived');
    expect(harness.deletionLease.complete).not.toHaveBeenCalled();

    await harness.lifecycle.afterDeleteTag('tag-1', true);
    expect(harness.deletionLease.complete).toHaveBeenCalledWith(true);
  });

  test('does not inspect or mutate sections until registry hydration completes', async () => {
    const harness = createLifecycleHarness(['active']);
    const ready = Promise.withResolvers<void>();
    harness.registry.waitUntilSynchronized.mockImplementationOnce(
      () => ready.promise
    );

    const pending = harness.lifecycle.beforeDeleteTag('tag-1');
    await Promise.resolve();
    expect(harness.registry.queryByTag).not.toHaveBeenCalled();
    expect(harness.assertCanSyncRegistry).not.toHaveBeenCalled();

    ready.resolve();
    await pending;
    expect(harness.registry.queryByTag).toHaveBeenCalled();
    expect(harness.records.get('section-0')?.state).toBe('archived');
  });

  test('keeps the owner tag and sections intact when auth sync is unavailable', async () => {
    const harness = createLifecycleHarness(['active']);
    harness.registry.waitUntilSynchronized.mockRejectedValueOnce(
      new TagJournalRegistrySyncError('auth-session-unavailable')
    );

    await expect(
      harness.lifecycle.beforeDeleteTag('tag-1')
    ).rejects.toMatchObject({
      name: 'TagDeleteBlockedError',
      reason: 'auth-session-unavailable',
    });
    expect(harness.registry.queryByTag).not.toHaveBeenCalled();
    expect(harness.registry.setState).not.toHaveBeenCalled();
    expect(harness.records.get('section-0')?.state).toBe('active');
    expect(harness.deletionLease.complete).toHaveBeenCalledWith(false);
  });

  test('rechecks synchronization after an asynchronous permission decision', async () => {
    const harness = createLifecycleHarness(['active']);
    harness.registry.assertSynchronized
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new TagJournalRegistrySyncError('offline');
      });

    await expect(
      harness.lifecycle.beforeDeleteTag('tag-1')
    ).rejects.toMatchObject({
      name: 'TagDeleteBlockedError',
      reason: 'offline',
    });
    expect(harness.assertCanSyncRegistry).toHaveBeenCalledOnce();
    expect(harness.registry.assertSynchronized).toHaveBeenCalledTimes(2);
    expect(harness.registry.setState).not.toHaveBeenCalled();
    expect(harness.records.get('section-0')?.state).toBe('active');
    expect(harness.deletionLease.complete).toHaveBeenCalledWith(false);
  });

  test('rechecks synchronization after bootstrapping an absent registry', async () => {
    const harness = createLifecycleHarness(['active'], undefined, false);
    harness.registry.assertSynchronized.mockImplementationOnce(() => {
      throw new TagJournalRegistrySyncError('offline');
    });

    await expect(
      harness.lifecycle.beforeDeleteTag('tag-1')
    ).rejects.toMatchObject({ reason: 'offline' });
    expect(harness.assertCanSyncRegistry).toHaveBeenCalledOnce();
    expect(harness.registry.bootstrapSynchronization).toHaveBeenCalledOnce();
    expect(harness.registry.queryByTag).not.toHaveBeenCalled();
    expect(harness.registry.setState).not.toHaveBeenCalled();
  });

  test('final delete guard compensates when a new sync error surfaces', async () => {
    const harness = createLifecycleHarness(['active']);
    await harness.lifecycle.beforeDeleteTag('tag-1');
    expect(harness.records.get('section-0')?.state).toBe('archived');
    harness.registry.assertNoSynchronizationFailure.mockImplementationOnce(
      () => {
        throw new TagJournalRegistrySyncError('offline');
      }
    );

    expect(() => harness.lifecycle.assertDeleteTag('tag-1')).toThrow(
      TagDeleteBlockedError
    );
    await harness.lifecycle.afterDeleteTag('tag-1', false);
    expect(harness.records.get('section-0')?.state).toBe('active');
    expect(harness.deletionLease.complete).toHaveBeenCalledWith(false);
  });

  test('does not require mutation permission when the tag has no active section', async () => {
    const harness = createLifecycleHarness(['archived', 'orphaned']);

    await harness.lifecycle.beforeDeleteTag('tag-1');
    expect(harness.assertCanSyncRegistry).not.toHaveBeenCalled();
    await harness.lifecycle.afterDeleteTag('tag-1', true);
    expect(harness.deletionLease.complete).toHaveBeenCalledWith(true);
  });

  test('allows deletion when the synchronized registry is empty', async () => {
    const harness = createLifecycleHarness([]);

    await harness.lifecycle.beforeDeleteTag('tag-1');
    expect(harness.registry.queryByTag).toHaveBeenCalledOnce();
    expect(harness.assertCanSyncRegistry).not.toHaveBeenCalled();
    await harness.lifecycle.afterDeleteTag('tag-1', true);
    expect(harness.deletionLease.complete).toHaveBeenCalledWith(true);
  });

  test('bootstraps an absent registry before deleting an empty tag', async () => {
    const assertCanSyncRegistry = vi.fn(async () => {});
    const harness = createLifecycleHarness([], assertCanSyncRegistry, false);

    await harness.lifecycle.beforeDeleteTag('tag-1');
    expect(harness.registry.waitUntilReady).toHaveBeenCalledOnce();
    expect(assertCanSyncRegistry).toHaveBeenCalledOnce();
    expect(harness.registry.bootstrapSynchronization).toHaveBeenCalledOnce();
    expect(harness.registry.waitUntilSynchronized).toHaveBeenCalledOnce();
    expect(harness.registry.queryByTag).toHaveBeenCalledOnce();
  });

  test('clears the deletion tombstone when archival permission fails', async () => {
    const error = new Error('permission denied');
    const harness = createLifecycleHarness(
      ['active'],
      vi.fn(async () => {
        throw error;
      })
    );

    await expect(harness.lifecycle.beforeDeleteTag('tag-1')).rejects.toBe(
      error
    );
    expect(harness.records.get('section-0')?.state).toBe('active');
    expect(harness.deletionLease.complete).toHaveBeenCalledWith(false);
  });

  test('compensates only sections archived by a failed store deletion', async () => {
    const harness = createLifecycleHarness(['active', 'archived', 'orphaned']);
    harness.deletionLease.complete.mockImplementation(deleted => {
      if (!deleted) {
        expect(harness.records.get('section-0')?.state).toBe('active');
      }
    });

    await harness.lifecycle.beforeDeleteTag('tag-1');
    expect(harness.records.get('section-0')?.state).toBe('archived');
    expect(harness.records.get('section-1')?.state).toBe('archived');
    expect(harness.records.get('section-2')?.state).toBe('orphaned');

    await harness.lifecycle.afterDeleteTag('tag-1', false);
    expect(harness.records.get('section-0')?.state).toBe('active');
    expect(harness.records.get('section-1')?.state).toBe('archived');
    expect(harness.records.get('section-2')?.state).toBe('orphaned');
    expect(harness.deletionLease.complete).toHaveBeenCalledWith(false);
    expect(harness.deletionLease.assertOwner).toHaveBeenCalled();
  });

  test('does not revive a transitioned section changed after archival', async () => {
    const harness = createLifecycleHarness(['active']);
    await harness.lifecycle.beforeDeleteTag('tag-1');
    const archived = harness.records.get('section-0');
    harness.records.set('section-0', {
      ...archived!,
      state: 'orphaned',
      updatedAt: archived!.updatedAt + 1,
    });

    await harness.lifecycle.afterDeleteTag('tag-1', false);
    expect(harness.records.get('section-0')?.state).toBe('orphaned');
    expect(harness.deletionLease.complete).toHaveBeenCalledWith(false);
  });
});
