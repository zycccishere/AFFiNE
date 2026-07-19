import {
  getTodoCheckedProps,
  type ListBlockModel,
} from '@blocksuite/affine/model';
import { LiveData, Service } from '@toeverything/infra';
import type { Subscription } from 'rxjs';

import type { DocsService } from '../../doc';
import { isHiddenSystemDocProperties } from '../../doc/utils/is-hidden-system-doc';
import type { DocsSearchService } from '../../docs-search';
import type { GuardService } from '../../permissions';
import { getTagJournalSectionIdentity } from '../../tag-journal/identity';
import type { TagJournalSectionService } from '../../tag-journal/service';
import { TAG_JOURNAL_SYSTEM_TYPE } from '../../tag-journal/types';
import type { WorkspaceService } from '../../workspace';
import { sortWorkspaceTodos } from '../query';
import type {
  WorkspaceTodoDocumentChange,
  WorkspaceTodoDocumentQueryResult,
  WorkspaceTodoItem,
  WorkspaceTodoMutationResult,
  WorkspaceTodoRef,
  WorkspaceTodosCompleteness,
  WorkspaceTodosQueryResult,
  WorkspaceTodoUpdate,
} from '../types';

const CANDIDATE_LIMIT = 2000;
const DOC_OPEN_CONCURRENCY = 6;
const INDEX_WAIT_TIMEOUT = 2500;
const DOC_SYNC_TIMEOUT = 5000;
const SEARCH_TIMEOUT = 5000;
const PERMISSION_TIMEOUT = 5000;

const firstString = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;

const normalizedSignatureField = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? [...value].sort() : [value])
    .map(part => (part ?? '').normalize('NFC').replace(/\r\n?/g, '\n'))
    .join('\u0000');

const validTimestamp = (value: unknown) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return undefined;
  }
  return Number.isNaN(new Date(value).getTime()) ? undefined : value;
};

const validDateKey = (value: unknown) => {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? value
    : undefined;
};

type WorkspaceTodoSourceProperties = {
  hidden?: unknown;
  systemType?: unknown;
  tagJournalSectionId?: unknown;
  ownerTagId?: unknown;
  journalDate?: unknown;
};

const tagJournalSourceMetadata = (
  properties: WorkspaceTodoSourceProperties,
  workspaceId: string,
  docId: string
) => {
  if (
    properties.systemType !== TAG_JOURNAL_SYSTEM_TYPE ||
    typeof properties.tagJournalSectionId !== 'string' ||
    typeof properties.ownerTagId !== 'string' ||
    properties.ownerTagId.length === 0
  ) {
    return undefined;
  }
  const journalDate = validDateKey(properties.journalDate);
  if (!journalDate) return undefined;
  const identity = getTagJournalSectionIdentity(
    workspaceId,
    properties.ownerTagId,
    journalDate
  );
  if (
    properties.tagJournalSectionId !== identity.sectionId ||
    docId !== identity.contentDocId
  ) {
    return undefined;
  }
  return { ownerTagId: properties.ownerTagId, journalDate };
};

const documentTagIdsForSource = (
  properties: WorkspaceTodoSourceProperties,
  ordinaryTagIds: unknown,
  workspaceId: string,
  docId: string
) => {
  const journal = tagJournalSourceMetadata(properties, workspaceId, docId);
  return journal ? [journal.ownerTagId] : ordinaryTagIds;
};

const titleForSource = (
  properties: WorkspaceTodoSourceProperties,
  ordinaryTitle: string,
  workspaceId: string,
  docId: string
) => {
  const journal = tagJournalSourceMetadata(properties, workspaceId, docId);
  return journal ? `Tag Journal · ${journal.journalDate}` : ordinaryTitle;
};

const sourcePropertiesSignature = (properties: WorkspaceTodoSourceProperties) =>
  JSON.stringify([
    properties.hidden,
    properties.systemType,
    properties.tagJournalSectionId,
    properties.ownerTagId,
    properties.journalDate,
  ]);

const sourceMetaSignature = (meta: { title?: string; tags?: string[] }) =>
  JSON.stringify([meta.title ?? '', normalizedSignatureField(meta.tags)]);

const normalizedTagIds = (value: unknown): readonly string[] =>
  Object.freeze(
    typeof value === 'object' && Array.isArray(value)
      ? [
          ...new Set(
            value.filter(
              (tagId): tagId is string =>
                typeof tagId === 'string' && tagId.length > 0
            )
          ),
        ]
      : []
  );

const makeRef = (
  workspaceId: string,
  docId: string,
  blockId: string
): WorkspaceTodoRef => Object.freeze({ workspaceId, docId, blockId });

const makeItem = (
  ref: WorkspaceTodoRef,
  text: string,
  checked: boolean,
  docTitle: string,
  editable: boolean,
  props: TodoProjectionProps,
  documentTagIds: unknown,
  journal?: Readonly<{ ownerTagId: string; journalDate: string }>
): WorkspaceTodoItem => {
  const legacyDueAt = validTimestamp(props.dueAt);
  const legacyDueDate = validDateKey(props.dueDate);
  const dueAt =
    props.dueKind === 'instant'
      ? legacyDueAt
      : props.dueKind === undefined
        ? legacyDueAt
        : undefined;
  const dueDate =
    props.dueKind === 'date'
      ? legacyDueDate
      : props.dueKind === undefined && dueAt === undefined
        ? legacyDueDate
        : undefined;
  return Object.freeze({
    ref,
    text,
    checked,
    docTitle,
    editable,
    dueDate,
    dueAt,
    dueTimezone:
      dueAt !== undefined && typeof props.dueTimezone === 'string'
        ? props.dueTimezone
        : undefined,
    completedAt: checked ? validTimestamp(props.completedAt) : undefined,
    documentTagIds: normalizedTagIds(documentTagIds),
    journal: journal
      ? Object.freeze({
          ownerTagId: journal.ownerTagId,
          dateKey: journal.journalDate,
        })
      : undefined,
  });
};

const warningFor = (
  completeness: WorkspaceTodosCompleteness,
  detail?: string
) => {
  switch (completeness) {
    case 'complete':
      return undefined;
    case 'building':
      return 'Workspace indexing is still in progress. This list may be incomplete.';
    case 'failed':
      return `Workspace task scan failed. This list may be incomplete.${detail ? ` ${detail}` : ''}`;
    case 'truncated':
      return `More than ${CANDIDATE_LIMIT.toLocaleString()} list blocks were found. Refine the workspace before relying on this view as complete.`;
    case 'stale':
      return 'Some indexed blocks could not be verified or read in their source documents. This list may be stale or incomplete.';
  }
};

type Candidate = { docId: string; blockId: string };

type TodoProjectionProps = ListBlockModel['props'] & {
  dueDate?: string;
  dueAt?: number;
  dueKind?: 'date' | 'instant';
  dueTimezone?: string;
  completedAt?: number;
};

/**
 * A workspace projection over authoritative `affine:list[type=todo]` blocks.
 *
 * The index is only used to find candidates. Every candidate is verified after
 * opening the source document, and every mutation resolves the frozen
 * workspace/doc/block reference again before writing.
 */
export class WorkspaceTodosService extends Service {
  private queryInFlight: Promise<WorkspaceTodosQueryResult> | null = null;
  private readonly documentQueryInFlight = new Map<
    string,
    Promise<WorkspaceTodoDocumentQueryResult>
  >();
  private readonly documentQueryInvalidated = new Set<string>();
  private readonly lifecycleController = new AbortController();
  readonly documentChange$ = new LiveData<WorkspaceTodoDocumentChange | null>(
    null
  );
  private documentRevision = 0;
  private readonly dirtyDocumentRevisions = new Map<string, number>();
  private readonly permissionSubscriptions = new Map<string, Subscription[]>();
  private readonly candidateLifecycleSubscriptions = new Map<
    string,
    () => void
  >();
  private readonly fullQueryCandidateDocIds = new Set<string>();
  private readonly incrementallyTrackedDocIds = new Set<string>();
  private readonly deterministicJournalLifecycleDocIds = new Set<string>();
  private readonly allWorkspaceDocIds = new Set<string>();
  private readonly allDocumentsReady$ = new LiveData(false);
  private initialReconciliationComplete = false;
  private activeDocumentOperations = 0;
  private readonly documentOperationWaiters: ((acquired: boolean) => void)[] =
    [];
  private readonly documentOperationLocks = new Map<
    string,
    { held: boolean; waiters: ((acquired: boolean) => void)[] }
  >();
  private readonly allDocumentsSubscription: Subscription;
  private readonly hydrationSubscription: Subscription;
  private readonly sourceValidationReady$: LiveData<boolean>;
  /** Initial local hydration is a one-way milestone for this service. */
  private readonly ready$ = new LiveData(false);

  constructor(
    private readonly workspaceService: WorkspaceService,
    private readonly docsService: DocsService,
    private readonly docsSearchService: DocsSearchService,
    private readonly guardService: GuardService,
    private readonly tagJournalService: TagJournalSectionService
  ) {
    super();
    this.sourceValidationReady$ = LiveData.computed(
      get =>
        get(this.docsService.list.isLoaded$) &&
        get(this.docsService.propertiesReady$) &&
        get(this.tagJournalService.registryLoaded$)
    );
    const hydration$ = LiveData.computed(
      get =>
        get(this.docsService.list.isLoaded$) &&
        get(this.docsService.propertiesReady$) &&
        get(this.tagJournalService.registryReady$) &&
        get(this.allDocumentsReady$)
    );
    let initialized = false;
    let previous = new Map<string, number | undefined>();
    this.allDocumentsSubscription = this.docsService
      .allDocsUpdatedDate$()
      .subscribe(records => {
        const current = new Map(
          records.map(record => [record.id, record.updatedDate])
        );
        this.allWorkspaceDocIds.clear();
        for (const docId of current.keys()) this.allWorkspaceDocIds.add(docId);
        this.allDocumentsReady$.next(true);
        if (initialized) {
          for (const [docId, updatedDate] of current) {
            if (!previous.has(docId) || previous.get(docId) !== updatedDate) {
              this.emitDocumentChange(docId, false);
            }
          }
          for (const docId of previous.keys()) {
            if (!current.has(docId)) this.emitDocumentChange(docId, true);
          }
        }
        initialized = true;
        previous = current;
      });
    this.hydrationSubscription = hydration$.subscribe(ready => {
      if (ready) this.ready$.next(true);
    });
  }

  get indexerState$() {
    return this.docsSearchService.indexerState$;
  }

  get docsListReady$() {
    return this.ready$;
  }

  /**
   * Current local catalog readability. This signal may pulse false after the
   * one-way initial hydration milestone and lets the UI retry projections that
   * were deliberately preserved during that interval.
   */
  get sourceCatalogReady$() {
    return this.sourceValidationReady$;
  }

  private isWorkspaceTodoSource(
    properties: WorkspaceTodoSourceProperties,
    docId: string
  ) {
    if (!isHiddenSystemDocProperties(properties)) return true;
    return (
      tagJournalSourceMetadata(
        properties,
        this.workspaceService.workspace.id,
        docId
      ) !== undefined &&
      this.tagJournalService.isActiveContentSource(
        docId,
        properties as Record<string, unknown>
      )
    );
  }

  /**
   * A deterministic Tag Journal source cannot be authoritatively classified
   * while one of its backing catalogs is briefly synchronizing. Callers must
   * preserve the last known projection and retry instead of interpreting that
   * interval as an archived/deleted source.
   */
  private isSourceValidationTemporarilyUnavailable(
    properties: WorkspaceTodoSourceProperties | undefined,
    docId: string
  ) {
    // The document and properties catalogs classify every source. If either is
    // unreadable, no document can be authoritatively removed or reclassified.
    if (
      !this.docsService.list.isLoaded$.value ||
      !this.docsService.propertiesReady$.value
    ) {
      return true;
    }
    const isKnownDeterministicSource =
      (properties !== undefined &&
        this.isDeterministicTagJournalSource(properties, docId)) ||
      this.deterministicJournalLifecycleDocIds.has(docId);
    return (
      isKnownDeterministicSource &&
      !this.tagJournalService.registryLoaded$.value
    );
  }

  private isDeterministicTagJournalSource(
    properties: WorkspaceTodoSourceProperties,
    docId: string
  ) {
    return (
      properties.hidden === true &&
      tagJournalSourceMetadata(
        properties,
        this.workspaceService.workspace.id,
        docId
      ) !== undefined
    );
  }

  revalidatePermissions(): boolean {
    if (this.workspaceService.workspace.flavour === 'local') return false;
    if (this.permissionSubscriptions.size === 0) return false;
    for (const docId of this.permissionSubscriptions.keys()) {
      // Loading one document permission record refreshes both Read and Update;
      // their LiveData subscriptions below emit only the affected document.
      this.guardService.revalidateCan('Doc_Read', docId);
    }
    return true;
  }

  query(): Promise<WorkspaceTodosQueryResult> {
    if (this.lifecycleController.signal.aborted) {
      return Promise.resolve(this.disposedResult());
    }
    if (this.queryInFlight) {
      // Ordinary concurrent callers share one snapshot. Only an actual source
      // change, signaled by emitDocumentChange, requests a trailing scan.
      return this.queryInFlight;
    }
    const current = this.runQuery(0).finally(() => {
      if (this.queryInFlight === current) this.queryInFlight = null;
    });
    this.queryInFlight = current;
    return current;
  }

  private disposedResult(): WorkspaceTodosQueryResult {
    return {
      items: [],
      completeness: 'failed',
      warning: warningFor('failed', 'The workspace task service was closed.'),
    };
  }

  private async waitForIndex(): Promise<boolean> {
    const controller = new AbortController();
    const abortForDispose = () => controller.abort();
    this.lifecycleController.signal.addEventListener('abort', abortForDispose);
    if (this.lifecycleController.signal.aborted) controller.abort();
    try {
      await this.waitForExternal(
        () =>
          this.docsSearchService.indexer.waitForCompleted(controller.signal),
        INDEX_WAIT_TIMEOUT,
        'Workspace index wait timed out'
      );
      return true;
    } catch {
      return false;
    } finally {
      controller.abort();
      this.lifecycleController.signal.removeEventListener(
        'abort',
        abortForDispose
      );
    }
  }

  private async waitForDocSync(
    docId: string,
    wait: () => Promise<void>
  ): Promise<void> {
    const eventualReadiness = Promise.resolve().then(wait);
    try {
      await this.waitForExternal(
        () => eventualReadiness,
        DOC_SYNC_TIMEOUT,
        'Document sync timed out'
      );
    } catch (error) {
      // A timeout bounds the caller, but the underlying local-load wait may
      // still become ready later. Publish that concrete recovery instead of
      // leaving the UI dependent on focus or unbounded polling.
      void eventualReadiness.then(
        () => this.emitDocumentChange(docId, false),
        () => {}
      );
      throw error;
    }
  }

  private async waitForExternal<T>(
    wait: () => Promise<T>,
    timeoutMs: number,
    timeoutMessage: string
  ): Promise<T> {
    const signal = this.lifecycleController.signal;
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal.removeEventListener('abort', onAbort);
        callback();
      };
      const onAbort = () =>
        finish(() => reject(new Error('Workspace task service disposed')));
      const timeout = setTimeout(
        () => finish(() => reject(new Error(timeoutMessage))),
        timeoutMs
      );
      signal.addEventListener('abort', onAbort);
      if (signal.aborted) {
        onAbort();
        return;
      }
      void Promise.resolve()
        .then(wait)
        .then(
          value => finish(() => resolve(value)),
          error => finish(() => reject(error))
        );
    });
  }

  private emitDocumentChange(docId: string, removeImmediately: boolean) {
    if (this.lifecycleController.signal.aborted) return;
    // Only a real source event requests a trailing single-document read.
    // Multiple consumers asking for the same in-flight snapshot simply share
    // it and must not manufacture an extra document scan.
    if (this.documentQueryInFlight.has(docId)) {
      this.documentQueryInvalidated.add(docId);
    }
    const wasDirty = this.dirtyDocumentRevisions.has(docId);
    const revision = ++this.documentRevision;
    this.dirtyDocumentRevisions.set(docId, revision);
    this.documentChange$.next({
      docId,
      removeImmediately,
      revision,
    });
    if (!wasDirty) this.syncProjectionSubscriptions();
  }

  private syncPermissionSubscriptions(docIds: ReadonlySet<string>) {
    if (this.lifecycleController.signal.aborted) return;
    if (this.workspaceService.workspace.flavour === 'local') {
      this.clearPermissionSubscriptions();
      return;
    }

    const desiredDocIds = docIds;
    for (const [docId, subscriptions] of this.permissionSubscriptions) {
      if (!desiredDocIds.has(docId)) {
        subscriptions.forEach(subscription => subscription.unsubscribe());
        this.permissionSubscriptions.delete(docId);
      }
    }
    for (const docId of desiredDocIds) {
      if (this.permissionSubscriptions.has(docId)) continue;
      const read$ = this.guardService.can$('Doc_Read', docId);
      const update$ = this.guardService.can$('Doc_Update', docId);
      let previousRead = read$.value;
      let previousUpdate = update$.value;
      const readSubscription = read$.subscribe(current => {
        if (current === previousRead) return;
        previousRead = current;
        // `undefined` is the loading state used during a permission refresh,
        // not a confirmed revocation. Keep the previous rows until the
        // authoritative lookup settles; only explicit `false` redacts now.
        this.emitDocumentChange(docId, current === false);
      });
      const updateSubscription = update$.subscribe(current => {
        if (current === previousUpdate) return;
        previousUpdate = current;
        this.emitDocumentChange(docId, false);
      });
      this.permissionSubscriptions.set(docId, [
        readSubscription,
        updateSubscription,
      ]);
    }
  }

  private clearPermissionSubscriptions() {
    for (const subscriptions of this.permissionSubscriptions.values()) {
      subscriptions.forEach(subscription => subscription.unsubscribe());
    }
    this.permissionSubscriptions.clear();
  }

  private syncCandidateLifecycleSubscriptions(docIds: ReadonlySet<string>) {
    if (this.lifecycleController.signal.aborted) return;
    const desiredDocIds = docIds;
    for (const [docId, dispose] of this.candidateLifecycleSubscriptions) {
      if (!desiredDocIds.has(docId)) {
        dispose();
        this.candidateLifecycleSubscriptions.delete(docId);
      }
    }
    for (const docId of desiredDocIds) {
      if (this.candidateLifecycleSubscriptions.has(docId)) continue;

      const record$ = this.docsService.list.doc$(docId);
      let currentRecord = record$.value;
      let recordSubscriptions: Subscription[] = [];
      let journalSubscription: Subscription | undefined;
      const clearRecordSubscriptions = () => {
        recordSubscriptions.forEach(subscription => subscription.unsubscribe());
        recordSubscriptions = [];
        journalSubscription?.unsubscribe();
        journalSubscription = undefined;
      };
      const watchRecord = (record: typeof currentRecord) => {
        clearRecordSubscriptions();
        if (!record) return;

        const watchJournalRecord = (
          properties: WorkspaceTodoSourceProperties
        ) => {
          journalSubscription?.unsubscribe();
          journalSubscription = undefined;
          const journal = tagJournalSourceMetadata(
            properties,
            this.workspaceService.workspace.id,
            docId
          );
          if (!journal || typeof properties.tagJournalSectionId !== 'string') {
            return;
          }
          const recordState$ = this.tagJournalService.sectionState$(
            properties.tagJournalSectionId
          );
          const signature = (value: typeof recordState$.value) =>
            JSON.stringify([
              value.status,
              value.record?.state,
              value.record?.sectionId,
              value.record?.contentDocId,
              value.record?.tagId,
              value.record?.dateKey,
            ]);
          let previous = signature(recordState$.value);
          journalSubscription = recordState$.subscribe(current => {
            const next = signature(current);
            if (next === previous) return;
            previous = next;
            this.emitDocumentChange(
              docId,
              current.status === 'error' ||
                (current.status === 'ready' &&
                  !this.isWorkspaceTodoSource(record.properties$.value, docId))
            );
          });
        };
        watchJournalRecord(record.properties$.value);

        let previousTrash = record.trash$.value;
        recordSubscriptions.push(
          record.trash$.subscribe(current => {
            if (current === previousTrash) return;
            previousTrash = current;
            this.emitDocumentChange(docId, current);
          })
        );

        let previousProperties = sourcePropertiesSignature(
          record.properties$.value
        );
        recordSubscriptions.push(
          record.properties$.subscribe(current => {
            const signature = sourcePropertiesSignature(current);
            if (signature === previousProperties) return;
            previousProperties = signature;
            watchJournalRecord(current);
            this.emitDocumentChange(
              docId,
              !this.isSourceValidationTemporarilyUnavailable(current, docId) &&
                !this.isWorkspaceTodoSource(current, docId)
            );
          })
        );

        let previousMeta = sourceMetaSignature(record.meta$.value);
        recordSubscriptions.push(
          record.meta$.subscribe(current => {
            const signature = sourceMetaSignature(current);
            if (signature === previousMeta) return;
            previousMeta = signature;
            this.emitDocumentChange(docId, current.trash === true);
          })
        );
      };
      watchRecord(currentRecord);
      const recordSubscription = record$.subscribe(record => {
        if (record === currentRecord) return;
        currentRecord = record;
        watchRecord(record);
        this.emitDocumentChange(
          docId,
          !record &&
            !this.isSourceValidationTemporarilyUnavailable(undefined, docId)
        );
      });

      this.candidateLifecycleSubscriptions.set(docId, () => {
        recordSubscription.unsubscribe();
        clearRecordSubscriptions();
      });
    }
  }

  private clearCandidateLifecycleSubscriptions() {
    for (const dispose of this.candidateLifecycleSubscriptions.values()) {
      dispose();
    }
    this.candidateLifecycleSubscriptions.clear();
  }

  private clearProjectionSubscriptions() {
    this.clearPermissionSubscriptions();
    this.clearCandidateLifecycleSubscriptions();
  }

  private projectionDocumentIds() {
    return new Set([
      ...this.fullQueryCandidateDocIds,
      ...this.incrementallyTrackedDocIds,
      ...this.deterministicJournalLifecycleDocIds,
      ...this.dirtyDocumentRevisions.keys(),
    ]);
  }

  private clearDirtyDocumentIfUnchanged(
    docId: string,
    observedRevision: number | undefined
  ) {
    if (
      observedRevision === undefined ||
      this.dirtyDocumentRevisions.get(docId) !== observedRevision
    ) {
      return;
    }
    this.dirtyDocumentRevisions.delete(docId);
    this.syncProjectionSubscriptions();
  }

  private syncDeterministicJournalLifecycleDocument(
    docId: string,
    properties: WorkspaceTodoSourceProperties | undefined
  ) {
    if (this.lifecycleController.signal.aborted) return;
    if (
      !this.docsService.list.isLoaded$.value ||
      !this.docsService.propertiesReady$.value
    ) {
      return;
    }
    const shouldTrack =
      properties !== undefined &&
      this.isDeterministicTagJournalSource(properties, docId);
    let changed = false;
    if (shouldTrack) {
      if (!this.deterministicJournalLifecycleDocIds.has(docId)) {
        this.deterministicJournalLifecycleDocIds.add(docId);
        changed = true;
      }
    } else {
      changed = this.deterministicJournalLifecycleDocIds.delete(docId);
    }
    if (changed) this.syncProjectionSubscriptions();
  }

  private permissionDocumentIds() {
    return new Set(
      [...this.projectionDocumentIds()].filter(docId => {
        const record = this.docsService.list.doc$(docId).value;
        return (
          record !== undefined &&
          !record.trash$.value &&
          (this.isWorkspaceTodoSource(record.properties$.value, docId) ||
            this.isSourceValidationTemporarilyUnavailable(
              record.properties$.value,
              docId
            ))
        );
      })
    );
  }

  private syncProjectionSubscriptions() {
    if (this.lifecycleController.signal.aborted) return;
    const desiredDocIds = this.projectionDocumentIds();
    this.syncCandidateLifecycleSubscriptions(desiredDocIds);
    this.syncPermissionSubscriptions(this.permissionDocumentIds());
  }

  private trackIncrementalDocument(docId: string) {
    if (this.lifecycleController.signal.aborted) return;
    if (this.incrementallyTrackedDocIds.has(docId)) return;
    this.incrementallyTrackedDocIds.add(docId);
    this.syncProjectionSubscriptions();
  }

  private untrackIncrementalDocument(docId: string) {
    if (this.lifecycleController.signal.aborted) return;
    if (!this.incrementallyTrackedDocIds.delete(docId)) return;
    this.syncProjectionSubscriptions();
  }

  private finalAccessProjection(items: readonly WorkspaceTodoItem[]) {
    const isLocal = this.workspaceService.workspace.flavour === 'local';
    const readableByDoc = new Map<string, boolean | 'loading'>();
    const redactedDocIds = new Set<string>();
    const transientDocIds = new Set<string>();
    const visibleItems = items.filter(item => {
      const docRecord = this.docsService.list.doc$(item.ref.docId).value;
      if (
        this.isSourceValidationTemporarilyUnavailable(
          docRecord?.properties$.value,
          item.ref.docId
        )
      ) {
        transientDocIds.add(item.ref.docId);
        return false;
      }
      if (
        !docRecord ||
        docRecord.trash$.value ||
        !this.isWorkspaceTodoSource(docRecord.properties$.value, item.ref.docId)
      ) {
        redactedDocIds.add(item.ref.docId);
        return false;
      }
      if (isLocal) return true;

      let readable = readableByDoc.get(item.ref.docId);
      if (readable === undefined) {
        try {
          // This is a synchronous cache read. Do not start another network
          // request here: there must be no asynchronous gap after this final
          // access filter and before returning the projection.
          const cached = this.guardService.can$(
            'Doc_Read',
            item.ref.docId
          ).value;
          readable = cached === undefined ? 'loading' : cached;
        } catch {
          readable = false;
        }
        readableByDoc.set(item.ref.docId, readable);
      }
      if (readable === 'loading') {
        // GuardService exposes `undefined` while revalidating. It is neither
        // proof of access nor proof of revocation: omit the just-scanned row
        // and ask the UI to preserve its last known document projection until
        // the permission subscription supplies an authoritative value.
        transientDocIds.add(item.ref.docId);
        return false;
      }
      if (!readable) redactedDocIds.add(item.ref.docId);
      return readable;
    });
    return { items: visibleItems, redactedDocIds, transientDocIds };
  }

  private async searchCandidates() {
    return await this.waitForExternal(
      () =>
        this.docsSearchService.indexer.search(
          'block',
          {
            type: 'match',
            field: 'flavour',
            match: 'affine:list',
          },
          {
            // Reader stores list semantics in `additional` for every list
            // block. `markdownPreview` exists only for inline-reference
            // blocks, so it is defense in depth rather than the source of
            // truth for candidate confirmation.
            fields: [
              'docId',
              'blockId',
              'content',
              'additional',
              'markdownPreview',
            ],
            pagination: { skip: 0, limit: CANDIDATE_LIMIT },
            prefer: 'local',
          }
        ),
      SEARCH_TIMEOUT,
      'Workspace candidate search timed out'
    );
  }

  private candidateSignature(
    result: Awaited<ReturnType<WorkspaceTodosService['searchCandidates']>>
  ) {
    return JSON.stringify({
      hasMore: result.pagination.hasMore,
      count: result.pagination.count,
      candidates: result.nodes
        .map(node => [
          normalizedSignatureField(node.fields.docId),
          normalizedSignatureField(node.fields.blockId),
          normalizedSignatureField(node.fields.content),
          normalizedSignatureField(node.fields.additional),
          normalizedSignatureField(node.fields.markdownPreview),
        ])
        .sort((a, b) => a.join('\u0001').localeCompare(b.join('\u0001'))),
    });
  }

  private async permissionsForScan(
    docId: string
  ): Promise<
    | { readable: true; editable: boolean }
    | { readable: false; error: boolean; transient?: boolean }
  > {
    // Local workspaces have no server permission record. GuardService
    // deliberately returns false for their empty record, but local documents
    // are owned by the user and remain governed by trash/readonly state.
    if (this.workspaceService.workspace.flavour === 'local') {
      return { readable: true, editable: true };
    }

    let readable = false;
    try {
      readable = await this.waitForExternal(
        () => this.guardService.can('Doc_Read', docId),
        PERMISSION_TIMEOUT,
        'Document read permission timed out'
      );
    } catch {
      return { readable: false, error: true };
    }
    if (!readable) {
      try {
        // Permission LiveData uses `undefined` while revalidating. That is not
        // an authoritative revocation and must not erase an already-rendered
        // document projection. A settled explicit `false` remains terminal.
        if (this.guardService.can$('Doc_Read', docId).value === undefined) {
          return { readable: false, error: false, transient: true };
        }
      } catch {
        return { readable: false, error: true };
      }
      return { readable: false, error: false };
    }

    // GuardService's Doc_Read request populates the complete permission
    // record. Reuse Doc_Update from that record instead of issuing a second
    // serial GraphQL request. An unexpectedly absent or poisoned value fails
    // closed for editing without hiding an otherwise-readable document;
    // setChecked performs a fresh authoritative check later.
    try {
      const cachedUpdate = this.guardService.can$('Doc_Update', docId).value;
      return { readable: true, editable: cachedUpdate === true };
    } catch {
      return { readable: true, editable: false };
    }
  }

  private async runQuery(attempt: number): Promise<WorkspaceTodosQueryResult> {
    if (this.lifecycleController.signal.aborted) return this.disposedResult();
    if (!this.ready$.value) {
      return {
        items: [],
        completeness: 'building',
        warning: warningFor('building'),
      };
    }
    const indexReadyBefore = await this.waitForIndex();
    if (this.lifecycleController.signal.aborted) return this.disposedResult();
    let searchResult;
    try {
      searchResult = await this.searchCandidates();
    } catch (error) {
      return {
        items: [],
        completeness: 'failed',
        warning: warningFor(
          'failed',
          error instanceof Error ? error.message : String(error)
        ),
      };
    }

    const candidates: Candidate[] = [];
    let staleCandidates = 0;
    for (const node of searchResult.nodes) {
      const docId = firstString(node.fields.docId);
      const blockId = firstString(node.fields.blockId);
      if (!docId || !blockId) {
        staleCandidates++;
        continue;
      }
      candidates.push({ docId, blockId });
    }

    const byDoc = new Map<string, string[]>();
    for (const { docId, blockId } of candidates) {
      const ids = byDoc.get(docId) ?? [];
      ids.push(blockId);
      byDoc.set(docId, ids);
    }
    const indexedDocIds = new Set(byDoc.keys());
    const initialScanDocIds = this.initialReconciliationComplete
      ? new Set<string>()
      : new Set(this.allWorkspaceDocIds);
    const dirtyScanRevisions = new Map(this.dirtyDocumentRevisions);
    const scanAllDocIds = new Set([
      ...this.incrementallyTrackedDocIds,
      ...initialScanDocIds,
      ...dirtyScanRevisions.keys(),
    ]);
    for (const docId of scanAllDocIds) {
      if (!byDoc.has(docId)) byDoc.set(docId, []);
    }
    if (
      this.docsService.list.isLoaded$.value &&
      this.docsService.propertiesReady$.value
    ) {
      for (const docId of this.deterministicJournalLifecycleDocIds) {
        const record = this.docsService.list.doc$(docId).value;
        if (
          !record ||
          !this.isDeterministicTagJournalSource(record.properties$.value, docId)
        ) {
          this.deterministicJournalLifecycleDocIds.delete(docId);
        }
      }
      for (const docId of this.allWorkspaceDocIds) {
        const record = this.docsService.list.doc$(docId).value;
        if (
          record &&
          this.isDeterministicTagJournalSource(record.properties$.value, docId)
        ) {
          this.deterministicJournalLifecycleDocIds.add(docId);
        }
      }
    }
    this.fullQueryCandidateDocIds.clear();
    for (const docId of indexedDocIds) {
      const record = this.docsService.list.doc$(docId).value;
      if (
        record &&
        !record.trash$.value &&
        this.isWorkspaceTodoSource(record.properties$.value, docId)
      ) {
        this.fullQueryCandidateDocIds.add(docId);
      }
    }
    this.syncCandidateLifecycleSubscriptions(this.projectionDocumentIds());

    const items: WorkspaceTodoItem[] = [];
    let permissionDenied = 0;
    let permissionErrors = 0;
    const failClosedDocIds = new Set<string>();
    const preserveDocIds = new Set<string>();
    const scanAllSuccessfulDocIds = new Set<string>();
    const scanAllFullyIndexedDocIds = new Set<string>();
    const scanAllAuthoritativeDocIds = new Set<string>();
    const terminalIncrementalDocIds = new Set<string>();
    const failedInitialDocIds = new Set<string>();
    let initialReconciliationCoveredThisRun = false;
    const entries = Array.from(byDoc.entries());
    for (
      let offset = 0;
      offset < entries.length;
      offset += DOC_OPEN_CONCURRENCY
    ) {
      const batch = entries.slice(offset, offset + DOC_OPEN_CONCURRENCY);
      const verified = await Promise.all(
        batch.map(async ([docId, blockIds]) => {
          const docRecord = this.docsService.list.doc$(docId).value;
          if (
            this.isSourceValidationTemporarilyUnavailable(
              docRecord?.properties$.value,
              docId
            )
          ) {
            preserveDocIds.add(docId);
            if (initialScanDocIds.has(docId)) failedInitialDocIds.add(docId);
            return {
              items: [] as WorkspaceTodoItem[],
              stale: Math.max(1, blockIds.length),
              permissionDenied: 0,
              permissionErrors: 0,
            };
          }
          if (!docRecord) {
            if (scanAllDocIds.has(docId)) {
              terminalIncrementalDocIds.add(docId);
              scanAllAuthoritativeDocIds.add(docId);
            }
            return {
              items: [] as WorkspaceTodoItem[],
              // Once the local catalog is readable, an indexed document that
              // no longer exists is an authoritative tombstone, not an
              // incomplete Todo projection.
              stale: this.docsService.list.isLoaded$.value
                ? 0
                : blockIds.length,
              permissionDenied: 0,
              permissionErrors: 0,
            };
          }
          if (docRecord.trash$.value) {
            if (scanAllDocIds.has(docId)) {
              scanAllAuthoritativeDocIds.add(docId);
            }
            return {
              items: [] as WorkspaceTodoItem[],
              stale: 0,
              permissionDenied: 0,
              permissionErrors: 0,
            };
          }
          if (!this.isWorkspaceTodoSource(docRecord.properties$.value, docId)) {
            if (scanAllDocIds.has(docId)) {
              scanAllAuthoritativeDocIds.add(docId);
            }
            return {
              items: [] as WorkspaceTodoItem[],
              stale: 0,
              permissionDenied: 0,
              permissionErrors: 0,
            };
          }

          let permission = await this.permissionsForScan(docId);
          if (!permission.readable) {
            if (initialScanDocIds.has(docId)) failedInitialDocIds.add(docId);
            if (permission.transient) preserveDocIds.add(docId);
            if (permission.error) failClosedDocIds.add(docId);
            return {
              items: [] as WorkspaceTodoItem[],
              stale: permission.transient
                ? Math.max(1, blockIds.length)
                : blockIds.length,
              permissionDenied: permission.error ? 0 : 1,
              permissionErrors: permission.error ? 1 : 0,
            };
          }

          const operationAcquired = await this.acquireDocumentOperation(docId);
          if (!operationAcquired) {
            preserveDocIds.add(docId);
            if (initialScanDocIds.has(docId)) failedInitialDocIds.add(docId);
            return {
              items: [] as WorkspaceTodoItem[],
              stale: scanAllDocIds.has(docId)
                ? Math.max(1, blockIds.length)
                : blockIds.length,
              permissionDenied: 0,
              permissionErrors: 0,
            };
          }
          if (this.lifecycleController.signal.aborted) {
            this.releaseDocumentOperation(docId);
            return {
              items: [] as WorkspaceTodoItem[],
              stale: scanAllDocIds.has(docId)
                ? Math.max(1, blockIds.length)
                : blockIds.length,
              permissionDenied: 0,
              permissionErrors: 0,
            };
          }
          let opened: ReturnType<DocsService['open']> | undefined;
          try {
            opened = this.docsService.open(docId);
            const openedDoc = opened.doc;
            const undoPriority = openedDoc.addPriorityLoad(10);
            try {
              await this.waitForDocSync(docId, () =>
                openedDoc.waitForSyncReady()
              );
            } finally {
              undoPriority();
            }
            if (
              docRecord.trash$.value ||
              !this.isWorkspaceTodoSource(docRecord.properties$.value, docId)
            ) {
              if (
                !docRecord.trash$.value &&
                this.isSourceValidationTemporarilyUnavailable(
                  docRecord.properties$.value,
                  docId
                )
              ) {
                preserveDocIds.add(docId);
                if (initialScanDocIds.has(docId)) {
                  failedInitialDocIds.add(docId);
                }
                return {
                  items: [] as WorkspaceTodoItem[],
                  stale: Math.max(1, blockIds.length),
                  permissionDenied: 0,
                  permissionErrors: 0,
                };
              }
              if (scanAllDocIds.has(docId)) {
                scanAllAuthoritativeDocIds.add(docId);
              }
              return {
                items: [] as WorkspaceTodoItem[],
                stale: 0,
                permissionDenied: 0,
                permissionErrors: 0,
              };
            }
            permission = await this.permissionsForScan(docId);
            if (!permission.readable) {
              if (initialScanDocIds.has(docId)) failedInitialDocIds.add(docId);
              if (permission.transient) preserveDocIds.add(docId);
              if (permission.error) failClosedDocIds.add(docId);
              return {
                items: [] as WorkspaceTodoItem[],
                stale: permission.transient
                  ? Math.max(1, blockIds.length)
                  : blockIds.length,
                permissionDenied: permission.error ? 0 : 1,
                permissionErrors: permission.error ? 1 : 0,
              };
            }
            // The permission refresh above is asynchronous. Recheck local
            // metadata once more so a concurrent hide/trash transition cannot
            // race the final synchronous block projection.
            if (
              docRecord.trash$.value ||
              !this.isWorkspaceTodoSource(docRecord.properties$.value, docId)
            ) {
              if (
                !docRecord.trash$.value &&
                this.isSourceValidationTemporarilyUnavailable(
                  docRecord.properties$.value,
                  docId
                )
              ) {
                preserveDocIds.add(docId);
                if (initialScanDocIds.has(docId)) {
                  failedInitialDocIds.add(docId);
                }
                return {
                  items: [] as WorkspaceTodoItem[],
                  stale: Math.max(1, blockIds.length),
                  permissionDenied: 0,
                  permissionErrors: 0,
                };
              }
              if (scanAllDocIds.has(docId)) {
                scanAllAuthoritativeDocIds.add(docId);
              }
              return {
                items: [] as WorkspaceTodoItem[],
                stale: 0,
                permissionDenied: 0,
                permissionErrors: 0,
              };
            }

            const docItems: WorkspaceTodoItem[] = [];
            let stale = 0;
            const blocks = scanAllDocIds.has(docId)
              ? openedDoc.blockSuiteDoc
                  .getBlocksByFlavour('affine:list')
                  .map(block => ({ blockId: block.id, block }))
              : [...new Set(blockIds)].map(blockId => ({
                  blockId,
                  block: openedDoc.blockSuiteDoc.getBlock(blockId),
                }));
            for (const { blockId, block } of blocks) {
              if (!block || block.flavour !== 'affine:list') {
                stale++;
                continue;
              }
              if ((block.model as ListBlockModel).props.type !== 'todo') {
                // The index only stores flavour, so ordinary list blocks are
                // expected candidates rather than evidence of staleness.
                continue;
              }
              const model = block.model as ListBlockModel;
              docItems.push(
                makeItem(
                  makeRef(this.workspaceService.workspace.id, docId, blockId),
                  model.props.text.toString(),
                  model.props.checked,
                  titleForSource(
                    docRecord.properties$.value,
                    docRecord.title$.value,
                    this.workspaceService.workspace.id,
                    docId
                  ),
                  permission.editable && !opened.doc.blockSuiteDoc.readonly,
                  model.props as TodoProjectionProps,
                  documentTagIdsForSource(
                    docRecord.properties$.value,
                    docRecord.meta$.value.tags,
                    this.workspaceService.workspace.id,
                    docId
                  ),
                  tagJournalSourceMetadata(
                    docRecord.properties$.value,
                    this.workspaceService.workspace.id,
                    docId
                  )
                )
              );
            }
            if (scanAllDocIds.has(docId)) {
              scanAllSuccessfulDocIds.add(docId);
              scanAllAuthoritativeDocIds.add(docId);
              const indexedBlockIds = new Set(blockIds);
              const sourceBlockIds = new Set(
                blocks.map(({ blockId }) => blockId)
              );
              if (
                docItems.every(item => indexedBlockIds.has(item.ref.blockId)) &&
                [...indexedBlockIds].every(blockId =>
                  sourceBlockIds.has(blockId)
                )
              ) {
                scanAllFullyIndexedDocIds.add(docId);
              }
            }
            return {
              items: docItems,
              stale,
              permissionDenied: 0,
              permissionErrors: 0,
            };
          } catch {
            preserveDocIds.add(docId);
            if (initialScanDocIds.has(docId)) failedInitialDocIds.add(docId);
            return {
              items: [] as WorkspaceTodoItem[],
              stale: scanAllDocIds.has(docId)
                ? Math.max(1, blockIds.length)
                : blockIds.length,
              permissionDenied: 0,
              permissionErrors: 0,
            };
          } finally {
            opened?.release();
            this.releaseDocumentOperation(docId);
          }
        })
      );

      for (const result of verified) {
        items.push(...result.items);
        staleCandidates += result.stale;
        permissionDenied += result.permissionDenied;
        permissionErrors += result.permissionErrors;
      }
    }

    if (this.lifecycleController.signal.aborted) return this.disposedResult();
    let incrementalTrackingChanged = false;
    for (const docId of scanAllSuccessfulDocIds) {
      if (!scanAllFullyIndexedDocIds.has(docId)) {
        if (!this.incrementallyTrackedDocIds.has(docId)) {
          this.incrementallyTrackedDocIds.add(docId);
          incrementalTrackingChanged = true;
        }
      } else {
        incrementalTrackingChanged =
          this.incrementallyTrackedDocIds.delete(docId) ||
          incrementalTrackingChanged;
      }
    }
    for (const docId of terminalIncrementalDocIds) {
      incrementalTrackingChanged =
        this.incrementallyTrackedDocIds.delete(docId) ||
        incrementalTrackingChanged;
    }
    for (const docId of failedInitialDocIds) {
      if (
        this.allWorkspaceDocIds.has(docId) &&
        !this.incrementallyTrackedDocIds.has(docId)
      ) {
        this.incrementallyTrackedDocIds.add(docId);
        incrementalTrackingChanged = true;
      }
    }
    if (
      initialScanDocIds.size > 0 ||
      (!this.initialReconciliationComplete &&
        this.allWorkspaceDocIds.size === 0)
    ) {
      const currentDocsWereCovered = [...this.allWorkspaceDocIds].every(docId =>
        initialScanDocIds.has(docId)
      );
      // Failed or denied documents were moved into the incremental retry set
      // above. The workspace-wide bootstrap is therefore complete once every
      // current document was either reconciled or assigned that bounded retry
      // path; later full queries must not reopen the entire workspace.
      if (currentDocsWereCovered) {
        initialReconciliationCoveredThisRun = true;
      }
    }
    if (incrementalTrackingChanged) this.syncProjectionSubscriptions();
    else this.syncPermissionSubscriptions(this.permissionDocumentIds());
    const sortedItems = sortWorkspaceTodos(items);

    const indexReadyAfter = await this.waitForIndex();
    let indexStable = false;
    let indexConfirmationError = false;
    if (indexReadyBefore && indexReadyAfter) {
      try {
        const confirmation = await this.searchCandidates();
        indexStable =
          this.candidateSignature(searchResult) ===
          this.candidateSignature(confirmation);
      } catch {
        indexStable = false;
        indexConfirmationError = true;
      }
    }

    if (
      attempt === 0 &&
      indexReadyAfter &&
      (!indexReadyBefore || !indexStable)
    ) {
      // The index completed or changed while this projection was being read.
      // Re-run once from the newly completed generation rather than presenting
      // a result gathered across generations.
      return await this.runQuery(1);
    }

    if (
      initialReconciliationCoveredThisRun &&
      !this.lifecycleController.signal.aborted
    ) {
      this.initialReconciliationComplete = true;
    }

    let clearedDirtyDocument = false;
    for (const docId of scanAllAuthoritativeDocIds) {
      const observedRevision = dirtyScanRevisions.get(docId);
      if (
        observedRevision !== undefined &&
        this.dirtyDocumentRevisions.get(docId) === observedRevision
      ) {
        this.dirtyDocumentRevisions.delete(docId);
        clearedDirtyDocument = true;
      }
    }
    if (clearedDirtyDocument) this.syncProjectionSubscriptions();

    const indexState = this.docsSearchService.indexerState$.value;
    let completeness: WorkspaceTodosCompleteness = 'complete';
    let detail: string | undefined;
    if (
      indexState?.errorMessage ||
      indexConfirmationError ||
      permissionErrors > 0
    ) {
      completeness = 'failed';
      detail =
        indexState?.errorMessage ??
        (indexConfirmationError
          ? 'The workspace index could not be verified after reading.'
          : 'Document read permission lookup failed.');
    } else if (searchResult.pagination.limit === 0) {
      completeness = 'failed';
      detail = 'The local workspace index is unavailable.';
    } else if (
      !this.ready$.value ||
      !indexReadyBefore ||
      !indexReadyAfter ||
      (indexState?.indexing ?? 0) > 0
    ) {
      completeness = 'building';
    } else if (searchResult.pagination.hasMore) {
      completeness = 'truncated';
    } else if (!indexStable || staleCandidates > 0 || permissionDenied > 0) {
      completeness = 'stale';
    }

    const finalAccess = this.finalAccessProjection(sortedItems);
    for (const docId of finalAccess.redactedDocIds) {
      failClosedDocIds.add(docId);
    }
    for (const docId of finalAccess.transientDocIds) {
      preserveDocIds.add(docId);
    }
    if (finalAccess.transientDocIds.size > 0 && completeness === 'complete') {
      completeness = 'stale';
    }
    return {
      // Index confirmation is asynchronous, so metadata or cached permission
      // may have changed after source verification. Re-resolve and filter in
      // the final synchronous step; nothing may await after this point.
      items: completeness === 'failed' ? [] : finalAccess.items,
      completeness,
      warning: warningFor(completeness, detail),
      failClosedDocIds:
        failClosedDocIds.size > 0 ? [...failClosedDocIds] : undefined,
      preserveDocIds: preserveDocIds.size > 0 ? [...preserveDocIds] : undefined,
    };
  }

  queryDocument(docId: string): Promise<WorkspaceTodoDocumentQueryResult> {
    if (this.lifecycleController.signal.aborted) {
      return Promise.resolve({
        ok: false,
        reason: 'sync-failed',
        failClosed: false,
      });
    }
    if (!this.ready$.value) {
      return Promise.resolve({
        ok: false,
        reason: 'sync-failed',
        // Readiness is a hydration/loading fact, never proof that access or
        // source identity was revoked. Preserve the last known document rows.
        failClosed: false,
      });
    }
    const inFlight = this.documentQueryInFlight.get(docId);
    if (inFlight) return inFlight;
    const current = this.runDocumentQueryWithTrailingInvalidation(
      docId
    ).finally(() => {
      if (this.documentQueryInFlight.get(docId) === current) {
        this.documentQueryInFlight.delete(docId);
      }
    });
    this.documentQueryInFlight.set(docId, current);
    return current;
  }

  private async acquireGlobalDocumentOperationSlot() {
    if (this.lifecycleController.signal.aborted) return false;
    if (this.activeDocumentOperations < DOC_OPEN_CONCURRENCY) {
      this.activeDocumentOperations++;
      return true;
    }
    return await new Promise<boolean>(resolve => {
      this.documentOperationWaiters.push(resolve);
    });
  }

  private releaseGlobalDocumentOperationSlot() {
    const next = this.documentOperationWaiters.shift();
    if (next) {
      next(true);
    } else {
      this.activeDocumentOperations = Math.max(
        0,
        this.activeDocumentOperations - 1
      );
    }
  }

  private async acquireDocumentLock(docId: string) {
    if (this.lifecycleController.signal.aborted) return false;
    let lock = this.documentOperationLocks.get(docId);
    if (!lock) {
      lock = { held: false, waiters: [] };
      this.documentOperationLocks.set(docId, lock);
    }
    if (!lock.held) {
      lock.held = true;
      return true;
    }
    return await new Promise<boolean>(resolve => {
      lock.waiters.push(resolve);
    });
  }

  private releaseDocumentLock(docId: string) {
    const lock = this.documentOperationLocks.get(docId);
    if (!lock) return;
    const next = lock.waiters.shift();
    if (next) {
      next(true);
    } else {
      this.documentOperationLocks.delete(docId);
    }
  }

  private async acquireDocumentOperation(docId: string) {
    const locked = await this.acquireDocumentLock(docId);
    if (!locked) return false;
    const acquired = await this.acquireGlobalDocumentOperationSlot();
    if (!acquired) {
      this.releaseDocumentLock(docId);
      return false;
    }
    if (this.lifecycleController.signal.aborted) {
      this.releaseGlobalDocumentOperationSlot();
      this.releaseDocumentLock(docId);
      return false;
    }
    return true;
  }

  private releaseDocumentOperation(docId: string) {
    this.releaseGlobalDocumentOperationSlot();
    this.releaseDocumentLock(docId);
  }

  private async runDocumentQueryWithTrailingInvalidation(docId: string) {
    const acquired = await this.acquireDocumentOperation(docId);
    if (!acquired) {
      return {
        ok: false as const,
        reason: 'sync-failed' as const,
        failClosed: false,
      };
    }
    if (this.lifecycleController.signal.aborted) {
      this.releaseDocumentOperation(docId);
      return {
        ok: false as const,
        reason: 'sync-failed' as const,
        failClosed: false,
      };
    }
    try {
      this.documentQueryInvalidated.delete(docId);
      let observedDirtyRevision = this.dirtyDocumentRevisions.get(docId);
      let result = await this.runDocumentQuery(docId);
      if (result.ok) {
        this.clearDirtyDocumentIfUnchanged(docId, observedDirtyRevision);
      }
      if (
        this.documentQueryInvalidated.has(docId) &&
        !this.lifecycleController.signal.aborted
      ) {
        this.documentQueryInvalidated.delete(docId);
        observedDirtyRevision = this.dirtyDocumentRevisions.get(docId);
        result = await this.runDocumentQuery(docId);
        if (result.ok) {
          this.clearDirtyDocumentIfUnchanged(docId, observedDirtyRevision);
        }
      }
      if (
        this.documentQueryInvalidated.has(docId) &&
        !this.lifecycleController.signal.aborted
      ) {
        this.documentQueryInvalidated.delete(docId);
        // Do not hold the caller open indefinitely under continuous edits.
        // A fresh event after this promise settles performs the next bounded
        // reconciliation pass.
        setTimeout(() => this.emitDocumentChange(docId, false), 0);
      }
      return result;
    } finally {
      this.releaseDocumentOperation(docId);
    }
  }

  private async runDocumentQuery(
    docId: string
  ): Promise<WorkspaceTodoDocumentQueryResult> {
    if (!this.ready$.value) {
      return { ok: false, reason: 'sync-failed', failClosed: false };
    }
    const docRecord = this.docsService.list.doc$(docId).value;
    this.syncDeterministicJournalLifecycleDocument(
      docId,
      docRecord?.properties$.value
    );
    if (
      this.isSourceValidationTemporarilyUnavailable(
        docRecord?.properties$.value,
        docId
      )
    ) {
      this.trackIncrementalDocument(docId);
      return { ok: false, reason: 'sync-failed', failClosed: false };
    }
    if (
      !docRecord ||
      docRecord.trash$.value ||
      !this.isWorkspaceTodoSource(docRecord.properties$.value, docId)
    ) {
      this.untrackIncrementalDocument(docId);
      return { ok: true, items: [] };
    }

    let permission = await this.permissionsForScan(docId);
    if (!permission.readable) {
      this.trackIncrementalDocument(docId);
      if (permission.transient) {
        return { ok: false, reason: 'sync-failed', failClosed: false };
      }
      return permission.error
        ? { ok: false, reason: 'no-permission', failClosed: true }
        : { ok: true, items: [] };
    }

    let opened: ReturnType<DocsService['open']> | undefined;
    try {
      opened = this.docsService.open(docId);
      const openedDoc = opened.doc;
      const undoPriority = openedDoc.addPriorityLoad(10);
      try {
        await this.waitForDocSync(docId, () => openedDoc.waitForSyncReady());
      } finally {
        undoPriority();
      }

      const currentRecord = this.docsService.list.doc$(docId).value;
      if (
        this.isSourceValidationTemporarilyUnavailable(
          currentRecord?.properties$.value,
          docId
        )
      ) {
        this.trackIncrementalDocument(docId);
        return { ok: false, reason: 'sync-failed', failClosed: false };
      }
      if (
        !currentRecord ||
        currentRecord.trash$.value ||
        !this.isWorkspaceTodoSource(currentRecord.properties$.value, docId)
      ) {
        this.untrackIncrementalDocument(docId);
        return { ok: true, items: [] };
      }

      permission = await this.permissionsForScan(docId);
      if (!permission.readable) {
        this.trackIncrementalDocument(docId);
        if (permission.transient) {
          return { ok: false, reason: 'sync-failed', failClosed: false };
        }
        return permission.error
          ? { ok: false, reason: 'no-permission', failClosed: true }
          : { ok: true, items: [] };
      }

      const finalRecord = this.docsService.list.doc$(docId).value;
      if (
        this.isSourceValidationTemporarilyUnavailable(
          finalRecord?.properties$.value,
          docId
        )
      ) {
        this.trackIncrementalDocument(docId);
        return { ok: false, reason: 'sync-failed', failClosed: false };
      }
      if (
        !finalRecord ||
        finalRecord.trash$.value ||
        !this.isWorkspaceTodoSource(finalRecord.properties$.value, docId)
      ) {
        this.untrackIncrementalDocument(docId);
        return { ok: true, items: [] };
      }

      let editable = permission.editable && !openedDoc.blockSuiteDoc.readonly;
      if (this.workspaceService.workspace.flavour !== 'local') {
        try {
          const readable = this.guardService.can$('Doc_Read', docId).value;
          if (readable !== true) {
            this.trackIncrementalDocument(docId);
            return readable === false
              ? { ok: true, items: [] }
              : { ok: false, reason: 'sync-failed', failClosed: false };
          }
          editable =
            this.guardService.can$('Doc_Update', docId).value === true &&
            !openedDoc.blockSuiteDoc.readonly;
        } catch {
          this.trackIncrementalDocument(docId);
          return { ok: false, reason: 'no-permission', failClosed: true };
        }
      }
      const items = openedDoc.blockSuiteDoc
        .getBlocksByFlavour('affine:list')
        .flatMap(block => {
          const model = block.model as ListBlockModel;
          if (model.props.type !== 'todo') return [];
          return [
            makeItem(
              makeRef(this.workspaceService.workspace.id, docId, block.id),
              model.props.text.toString(),
              model.props.checked,
              titleForSource(
                finalRecord.properties$.value,
                finalRecord.title$.value,
                this.workspaceService.workspace.id,
                docId
              ),
              editable,
              model.props as TodoProjectionProps,
              documentTagIdsForSource(
                finalRecord.properties$.value,
                finalRecord.meta$.value.tags,
                this.workspaceService.workspace.id,
                docId
              ),
              tagJournalSourceMetadata(
                finalRecord.properties$.value,
                this.workspaceService.workspace.id,
                docId
              )
            ),
          ];
        });

      // A document-local refresh cannot prove that the asynchronous search
      // index has incorporated additions or tombstones. Keep it in the next
      // bounded scan-all reconciliation even when the last Todo was deleted.
      this.trackIncrementalDocument(docId);
      return { ok: true, items };
    } catch {
      return { ok: false, reason: 'sync-failed', failClosed: false };
    } finally {
      opened?.release();
    }
  }

  async setChecked(
    ref: WorkspaceTodoRef,
    checked: boolean
  ): Promise<WorkspaceTodoMutationResult> {
    return await this.updateTodo(ref, { checked });
  }

  async setDueDate(
    ref: WorkspaceTodoRef,
    dueDate: string | undefined
  ): Promise<WorkspaceTodoMutationResult> {
    return await this.updateTodo(ref, { dueDate: dueDate ?? null });
  }

  async updateTodo(
    ref: WorkspaceTodoRef,
    update: WorkspaceTodoUpdate
  ): Promise<WorkspaceTodoMutationResult> {
    if (!this.ready$.value) {
      return { ok: false, reason: 'sync-failed' };
    }
    if (
      (update.dueDate !== undefined && update.dueAt !== undefined) ||
      (update.dueDate !== undefined &&
        update.dueDate !== null &&
        !validDateKey(update.dueDate)) ||
      (update.dueAt !== undefined &&
        update.dueAt !== null &&
        validTimestamp(update.dueAt.timestamp) === undefined)
    ) {
      return { ok: false, reason: 'invalid-input' };
    }
    if (ref.workspaceId !== this.workspaceService.workspace.id) {
      return { ok: false, reason: 'wrong-workspace' };
    }
    const resolveCurrentSource = () => {
      const record = this.docsService.list.doc$(ref.docId).value;
      if (
        this.isSourceValidationTemporarilyUnavailable(
          record?.properties$.value,
          ref.docId
        )
      ) {
        return { ok: false as const, reason: 'sync-failed' as const };
      }
      if (!record) {
        return { ok: false as const, reason: 'missing-doc' as const };
      }
      if (record.trash$.value) {
        return { ok: false as const, reason: 'trashed-doc' as const };
      }
      if (!this.isWorkspaceTodoSource(record.properties$.value, ref.docId)) {
        return { ok: false as const, reason: 'stale-block' as const };
      }
      return { ok: true as const, record };
    };
    const initialSource = resolveCurrentSource();
    if (!initialSource.ok) {
      return { ok: false, reason: initialSource.reason };
    }
    if (this.workspaceService.workspace.flavour !== 'local') {
      let canEdit = false;
      try {
        // Mutations intentionally revalidate instead of trusting the scan's
        // cached permission projection.
        canEdit = await this.waitForExternal(
          () => this.guardService.can('Doc_Update', ref.docId),
          PERMISSION_TIMEOUT,
          'Document update permission timed out'
        );
      } catch {
        const afterPermissionSource = resolveCurrentSource();
        if (!afterPermissionSource.ok) {
          return { ok: false, reason: afterPermissionSource.reason };
        }
        // Permission lookup failures must fail closed.
        return {
          ok: false,
          reason: this.lifecycleController.signal.aborted
            ? 'sync-failed'
            : 'no-permission',
        };
      }
      const afterPermissionSource = resolveCurrentSource();
      if (!afterPermissionSource.ok) {
        return { ok: false, reason: afterPermissionSource.reason };
      }
      if (!canEdit) {
        return { ok: false, reason: 'no-permission' };
      }
    }

    const operationAcquired = await this.acquireDocumentOperation(ref.docId);
    if (!operationAcquired) {
      return { ok: false, reason: 'sync-failed' };
    }
    if (this.lifecycleController.signal.aborted) {
      this.releaseDocumentOperation(ref.docId);
      return { ok: false, reason: 'sync-failed' };
    }
    let opened: ReturnType<DocsService['open']> | undefined;
    try {
      const afterOperationSlotSource = resolveCurrentSource();
      if (!afterOperationSlotSource.ok) {
        return { ok: false, reason: afterOperationSlotSource.reason };
      }
      opened = this.docsService.open(ref.docId);
      const openedDoc = opened.doc;
      const undoPriority = openedDoc.addPriorityLoad(10);
      try {
        try {
          await this.waitForDocSync(ref.docId, () =>
            openedDoc.waitForSyncReady()
          );
        } catch {
          const afterSyncSource = resolveCurrentSource();
          if (!afterSyncSource.ok) {
            return { ok: false, reason: afterSyncSource.reason };
          }
          return { ok: false, reason: 'sync-failed' };
        }
      } finally {
        undoPriority();
      }

      const afterSyncSource = resolveCurrentSource();
      if (!afterSyncSource.ok) {
        return { ok: false, reason: afterSyncSource.reason };
      }

      if (this.workspaceService.workspace.flavour !== 'local') {
        let canEdit = false;
        try {
          canEdit = await this.waitForExternal(
            () => this.guardService.can('Doc_Update', ref.docId),
            PERMISSION_TIMEOUT,
            'Document update permission timed out'
          );
        } catch {
          const afterPermissionSource = resolveCurrentSource();
          if (!afterPermissionSource.ok) {
            return { ok: false, reason: afterPermissionSource.reason };
          }
          return {
            ok: false,
            reason: this.lifecycleController.signal.aborted
              ? 'sync-failed'
              : 'no-permission',
          };
        }
        const afterPermissionSource = resolveCurrentSource();
        if (!afterPermissionSource.ok) {
          return { ok: false, reason: afterPermissionSource.reason };
        }
        if (!canEdit) {
          return { ok: false, reason: 'no-permission' };
        }
      }
      if (this.lifecycleController.signal.aborted) {
        return { ok: false, reason: 'sync-failed' };
      }
      // The permission check above is asynchronous, so close the final
      // trash/hidden race immediately before the synchronous source write.
      const beforeFinalAccessSource = resolveCurrentSource();
      if (!beforeFinalAccessSource.ok) {
        return { ok: false, reason: beforeFinalAccessSource.reason };
      }
      if (this.workspaceService.workspace.flavour !== 'local') {
        try {
          if (this.guardService.can$('Doc_Update', ref.docId).value !== true) {
            return { ok: false, reason: 'no-permission' };
          }
        } catch {
          return { ok: false, reason: 'no-permission' };
        }
      }
      if (opened.doc.blockSuiteDoc.readonly) {
        return { ok: false, reason: 'readonly' };
      }
      const finalSource = resolveCurrentSource();
      if (!finalSource.ok) {
        return { ok: false, reason: finalSource.reason };
      }
      const finalRecord = finalSource.record;
      const block = opened.doc.blockSuiteDoc.getBlock(ref.blockId);
      if (
        block?.flavour !== 'affine:list' ||
        (block.model as ListBlockModel).props.type !== 'todo'
      ) {
        return { ok: false, reason: 'stale-block' };
      }

      const model = block.model as ListBlockModel;
      const props = model.props as TodoProjectionProps;
      opened.doc.blockSuiteDoc.captureSync();
      const checkedProps =
        update.checked === undefined
          ? undefined
          : getTodoCheckedProps(props, update.checked);
      opened.doc.blockSuiteDoc.updateBlock(model, () => {
        if (checkedProps) {
          props.checked = checkedProps.checked;
          if (checkedProps.completedAt === undefined) {
            model.yBlock.delete('prop:completedAt');
          } else {
            props.completedAt = checkedProps.completedAt;
          }
        }

        if (update.dueDate !== undefined) {
          model.yBlock.delete('prop:dueAt');
          model.yBlock.delete('prop:dueTimezone');
          if (update.dueDate === null) {
            model.yBlock.delete('prop:dueDate');
            model.yBlock.delete('prop:dueKind');
          } else {
            props.dueKind = 'date';
            props.dueDate = update.dueDate;
          }
        }

        if (update.dueAt !== undefined) {
          model.yBlock.delete('prop:dueDate');
          if (update.dueAt === null) {
            model.yBlock.delete('prop:dueAt');
            model.yBlock.delete('prop:dueTimezone');
            model.yBlock.delete('prop:dueKind');
          } else {
            props.dueKind = 'instant';
            props.dueAt = update.dueAt.timestamp;
            if (update.dueAt.timezone) {
              props.dueTimezone = update.dueAt.timezone;
            } else {
              model.yBlock.delete('prop:dueTimezone');
            }
          }
        }
      });
      return {
        ok: true,
        item: makeItem(
          makeRef(ref.workspaceId, ref.docId, ref.blockId),
          model.props.text.toString(),
          model.props.checked,
          titleForSource(
            finalRecord.properties$.value,
            finalRecord.title$.value,
            this.workspaceService.workspace.id,
            ref.docId
          ),
          true,
          props,
          documentTagIdsForSource(
            finalRecord.properties$.value,
            finalRecord.meta$.value.tags,
            this.workspaceService.workspace.id,
            ref.docId
          ),
          tagJournalSourceMetadata(
            finalRecord.properties$.value,
            this.workspaceService.workspace.id,
            ref.docId
          )
        ),
      };
    } catch {
      return { ok: false, reason: 'sync-failed' };
    } finally {
      opened?.release();
      this.releaseDocumentOperation(ref.docId);
    }
  }

  override dispose() {
    this.lifecycleController.abort();
    this.documentQueryInvalidated.clear();
    for (const resolve of this.documentOperationWaiters.splice(0)) {
      resolve(false);
    }
    for (const lock of this.documentOperationLocks.values()) {
      for (const resolve of lock.waiters.splice(0)) resolve(false);
    }
    this.documentOperationLocks.clear();
    this.fullQueryCandidateDocIds.clear();
    this.incrementallyTrackedDocIds.clear();
    this.deterministicJournalLifecycleDocIds.clear();
    this.dirtyDocumentRevisions.clear();
    this.allDocumentsSubscription.unsubscribe();
    this.hydrationSubscription.unsubscribe();
    this.clearProjectionSubscriptions();
    super.dispose();
  }
}
