import { LiveData, Service } from '@toeverything/infra';
import { combineLatest, filter, firstValueFrom, timeout } from 'rxjs';
import { type Doc as YDoc, encodeStateVector } from 'yjs';

import type { WorkspaceDBService } from '../db';
import type { DocsService } from '../doc';
import type { TagService } from '../tag/service/tag';
import type { WorkspaceService } from '../workspace';
import type {
  TagJournalEnsureLease,
  TagJournalLifecycleCoordinator,
} from './coordinator';
import {
  assertTagJournalDateKey,
  getShanghaiDateKey,
  isValidTagJournalDateKey,
} from './date';
import {
  TagJournalContentConflictError,
  TagJournalDocumentCatalogNotReadyError,
  TagJournalDocumentMetadataNotReadyError,
  TagJournalIdentityConflictError,
  TagJournalRegistryNotReadyError,
  TagJournalSectionArchivedError,
  TagJournalSectionOrphanedError,
  TagJournalSyncPendingError,
  TagJournalTagNotFoundError,
} from './errors';
import { getTagJournalSectionIdentity } from './identity';
import { getPageMetaEntries, reconcileTagJournalPageMeta } from './page-meta';
import type { TagJournalPermissionService } from './permission';
import type { TagJournalSectionRegistry } from './registry';
import {
  TAG_JOURNAL_SCHEMA_VERSION,
  TAG_JOURNAL_SYSTEM_TYPE,
  TAG_JOURNAL_TIMEZONE,
  type TagJournalContentMetadata,
  type TagJournalSectionRecord,
} from './types';

const EMPTY_SECTION_RETENTION_MS = 24 * 60 * 60 * 1000;
const CONTENT_SYNC_TIMEOUT_MS = 15_000;

type EmptySectionCleanupOutcome = {
  archived?: TagJournalSectionRecord;
  /** Stops the current bulk sweep, but is deliberately never cached. */
  synchronizationFailed?: true;
};

type NonEmptyEvidence = {
  contentUpdatedDate: number;
  recordUpdatedAt: number;
};

class TagJournalCleanupSynchronizationError extends Error {
  constructor(cause?: unknown) {
    super('Tag Journal cleanup synchronization is not current', { cause });
    this.name = 'TagJournalCleanupSynchronizationError';
  }
}

type ContentText = {
  toString(): string;
};

type ContentBlock = {
  flavour: string;
  children: ContentBlock[];
  props?: {
    text?: ContentText;
    title?: ContentText;
    type?: unknown;
    textAlign?: unknown;
    comments?: Record<string, boolean>;
  };
  isEmpty(): boolean;
};

type ContentStore = {
  root: ContentBlock | null;
};

type CleanupContentDoc = {
  blockSuiteDoc: ContentStore;
  yDoc: YDoc;
};

type CleanupContentRecord = {
  id: string;
  // eslint-disable-next-line rxjs/finnish -- structural view of DocRecord
  meta$: { value: { updatedDate?: number } };
  // eslint-disable-next-line rxjs/finnish -- structural view of DocRecord
  trash$: { value: boolean };
  getProperties(): Record<string, unknown>;
};

type EmptyContentInspection =
  | { kind: 'ineligible' }
  | { kind: 'non-empty'; contentVersion: string }
  | { kind: 'empty'; contentVersion: string };

type CleanupDocSyncState = {
  loaded: boolean;
  updating: boolean;
  synced: boolean;
  syncing: boolean;
  syncErrorMessage: string | null;
};

function isCleanupDocSynchronized(state: CleanupDocSyncState) {
  return (
    state.loaded &&
    !state.updating &&
    state.synced &&
    !state.syncing &&
    state.syncErrorMessage === null
  );
}

/**
 * A deliberately narrow, fail-closed empty check. Tag Journal housekeeping
 * only accepts the default page/note/surface structure and plain ASCII
 * whitespace paragraphs. Unknown blocks, inline attributes, multiple notes,
 * attachments and canvas elements all count as content.
 */
function isTagJournalContentPlainWhitespace(store: ContentStore) {
  const root = store.root;
  // A missing root can also mean that an inaccessible document has not
  // loaded, so it is never sufficient evidence for destructive housekeeping.
  if (!root || root.flavour !== 'affine:page') return false;
  if (!isPlainWhitespaceText(root.props?.title)) return false;

  let noteCount = 0;
  let surfaceCount = 0;
  for (const child of root.children) {
    if (hasComments(child.props?.comments)) return false;
    if (child.flavour === 'affine:surface') {
      surfaceCount++;
      if (surfaceCount > 1 || !child.isEmpty()) return false;
      continue;
    }
    if (child.flavour !== 'affine:note') return false;
    noteCount++;
    if (noteCount > 1) return false;
    for (const paragraph of child.children) {
      if (
        paragraph.flavour !== 'affine:paragraph' ||
        paragraph.children.length > 0 ||
        paragraph.props?.type !== 'text' ||
        paragraph.props?.textAlign !== undefined ||
        hasComments(paragraph.props?.comments) ||
        !isPlainWhitespaceText(paragraph.props?.text)
      ) {
        return false;
      }
    }
  }
  return true;
}

function hasComments(comments: Record<string, boolean> | undefined) {
  return !!comments && Object.keys(comments).length > 0;
}

function isPlainWhitespaceText(text: ContentText | undefined) {
  if (!text || !/^[ \t\r\n]*$/.test(text.toString())) return false;
  const deltaSignal = (
    text as unknown as Record<
      string,
      { value?: { insert?: string; attributes?: unknown }[] }
    >
  )['deltas' + '$'];
  if (!Array.isArray(deltaSignal?.value)) return false;
  return deltaSignal.value.every(
    delta =>
      typeof delta.insert === 'string' &&
      /^[ \t\r\n]*$/.test(delta.insert) &&
      (delta.attributes === undefined ||
        (typeof delta.attributes === 'object' &&
          delta.attributes !== null &&
          Object.keys(delta.attributes).length === 0))
  );
}

function getContentVersion(doc: YDoc) {
  return Array.from(encodeStateVector(doc), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

function identityMatches(
  record: TagJournalSectionRecord,
  expected: Omit<TagJournalSectionRecord, 'state' | 'createdAt' | 'updatedAt'>
) {
  return (
    record.version === expected.version &&
    record.sectionId === expected.sectionId &&
    record.tagId === expected.tagId &&
    record.dateKey === expected.dateKey &&
    record.timezone === expected.timezone &&
    record.contentDocId === expected.contentDocId
  );
}

/**
 * `markOrphaned` is an optimistic transition: after its asynchronous
 * permission check it may only act on the exact logical snapshot that was
 * inspected before yielding. Registry reads do not expose a storage revision,
 * so a delete/recreate that reproduces every persisted field is intentionally
 * indistinguishable from the same logical record. Any observable change,
 * including a monotonic `updatedAt` advance or empty-observation update, makes
 * the stale transition give up.
 */
function isSameSectionSnapshot(
  actual: TagJournalSectionRecord,
  expected: TagJournalSectionRecord
) {
  return (
    identityMatches(actual, expected) &&
    actual.state === expected.state &&
    actual.createdAt === expected.createdAt &&
    actual.updatedAt === expected.updatedAt &&
    actual.emptySince === expected.emptySince &&
    actual.emptyContentVersion === expected.emptyContentVersion
  );
}

export class TagJournalSectionService extends Service {
  /**
   * A workspace-scoped local hydration latch, deliberately distinct from
   * remote synchronization. Existing sections become usable as soon as the
   * root catalog, properties table, and registry have loaded from local
   * storage; an offline peer or a pending upload must not block the editor.
   */
  readonly storageReady$ = new LiveData(false);

  private readonly emptyHousekeepingFlights = new Map<
    string,
    Promise<string[]>
  >();
  private readonly emptySectionFlights = new Map<
    string,
    Promise<EmptySectionCleanupOutcome>
  >();
  /**
   * A process-local negative cache. A remotely synchronized, fully loaded
   * section that is not plain whitespace need not be reopened every hour.
   * Either registry activity or a document edit changes the signature and
   * makes the section eligible for inspection again.
   */
  private readonly nonEmptyEvidence = new Map<string, NonEmptyEvidence>();
  private workspaceEmptyHousekeepingFlight: Promise<string[]> | undefined;

  constructor(
    private readonly registry: TagJournalSectionRegistry,
    private readonly docsService: DocsService,
    private readonly dbService: WorkspaceDBService,
    private readonly workspaceService: WorkspaceService,
    private readonly tagService: TagService,
    private readonly permission: TagJournalPermissionService,
    private readonly coordinator: TagJournalLifecycleCoordinator
  ) {
    super();
    const subscription = combineLatest([
      this.docsService.list.isLoaded$,
      this.dbService.db.docProperties.isLoaded$,
      this.registry.hydrationReady$,
    ]).subscribe(readiness => {
      if (readiness.every(Boolean) && !this.storageReady$.value) {
        this.storageReady$.next(true);
      }
    });
    this.disposables.push(() => subscription.unsubscribe());
  }

  todayDateKey(instant: Date | number = Date.now()) {
    return getShanghaiDateKey(instant);
  }

  /**
   * Whether the local registry document has finished loading. Consumers must
   * not interpret an initial empty query as a genuinely empty registry before
   * this becomes true.
   */
  get registryReady$() {
    return this.registry.hydrationReady$;
  }

  /**
   * Current local readability of the registry table. Unlike
   * {@link registryReady$}, this may briefly become false while NBStore
   * reconnects. Consumers that validate existing registry rows must preserve
   * their last known result during that interval.
   */
  get registryLoaded$() {
    return this.registry.isReady$;
  }

  section$(sectionId: string) {
    return this.registry.record$(sectionId);
  }

  sectionState$(sectionId: string) {
    return this.registry.recordState$(sectionId);
  }

  sectionsByTag$(tagId: string) {
    return this.registry
      .sectionsByTag$(tagId)
      .map(records => records.filter(record => record.state === 'active'));
  }

  sectionsByTagState$(tagId: string) {
    return this.registry.sectionsByTagState$(tagId);
  }

  sectionsByDate$(dateKey: string) {
    assertTagJournalDateKey(dateKey);
    return this.registry
      .sectionsByDate$(dateKey)
      .map(records => records.filter(record => record.state === 'active'));
  }

  sectionsByDateAllStates$(dateKey: string) {
    assertTagJournalDateKey(dateKey);
    return this.registry.sectionsByDateAllStates$(dateKey);
  }

  getSection(sectionId: string) {
    return this.registry.get(sectionId);
  }

  getSectionsByTag(tagId: string) {
    return this.registry
      .queryByTag(tagId)
      .filter(record => record.state === 'active');
  }

  getSectionsByDate(dateKey: string) {
    assertTagJournalDateKey(dateKey);
    return this.registry
      .queryByDate(dateKey)
      .filter(record => record.state === 'active');
  }

  getSectionsByDateAllStates(dateKey: string) {
    assertTagJournalDateKey(dateKey);
    return this.registry.queryByDateAllStates(dateKey);
  }

  getIdentity(tagId: string, dateKey: string) {
    return getTagJournalSectionIdentity(
      this.workspaceService.workspace.id,
      tagId,
      dateKey
    );
  }

  /**
   * Fail-closed validation shared by optional projections and embedded
   * editors. A deterministic document is still not usable unless its active
   * registry record, owner Tag, document catalog entry, page metadata and
   * system properties all agree.
   */
  isActiveContentSource(
    contentDocId: string,
    properties: Record<string, unknown>,
    knownRecord?: TagJournalSectionRecord
  ) {
    if (!this.storageReady$.value) return false;
    if (
      properties.hidden !== true ||
      properties.systemType !== TAG_JOURNAL_SYSTEM_TYPE ||
      typeof properties.tagJournalSectionId !== 'string' ||
      typeof properties.ownerTagId !== 'string' ||
      typeof properties.journalDate !== 'string' ||
      !isValidTagJournalDateKey(properties.journalDate)
    ) {
      return false;
    }
    const identity = this.getIdentity(
      properties.ownerTagId,
      properties.journalDate
    );
    if (
      identity.sectionId !== properties.tagJournalSectionId ||
      identity.contentDocId !== contentDocId
    ) {
      return false;
    }
    try {
      // Embedded editors already hold a record supplied by the registry's
      // hydrated projection. Reuse that snapshot so a transient raw registry
      // `loaded=false` pulse cannot make validated content disappear. Other
      // callers retain the strict synchronous registry read.
      const record =
        knownRecord && !this.registryLoaded$.value
          ? knownRecord
          : this.registry.get(identity.sectionId);
      const contentDoc = this.docsService.list.doc$(contentDocId).value;
      return (
        record?.state === 'active' &&
        record.contentDocId === contentDocId &&
        record.tagId === properties.ownerTagId &&
        record.dateKey === properties.journalDate &&
        !!this.tagService.tagList.tagByTagId$(record.tagId).value &&
        !!contentDoc &&
        !contentDoc.trash$.value &&
        this.pageEntries(contentDocId).length === 1
      );
    } catch {
      return false;
    }
  }

  /**
   * Best-effort housekeeping for materialized sections owned by one Tag.
   * A section is archived only after two fully synchronized plain-whitespace
   * observations, at least 24 hours apart, with an identical Yjs state vector.
   */
  archiveStaleEmptySections(tagId: string, now = Date.now()) {
    const running = this.emptyHousekeepingFlights.get(tagId);
    if (running) return running;

    let promise: Promise<string[]>;
    promise = this.archiveStaleEmptySectionsInternal(tagId, now).finally(() => {
      if (this.emptyHousekeepingFlights.get(tagId) === promise) {
        this.emptyHousekeepingFlights.delete(tagId);
      }
    });
    this.emptyHousekeepingFlights.set(tagId, promise);
    return promise;
  }

  archiveStaleEmptySectionsInWorkspace(now = Date.now()) {
    if (this.workspaceEmptyHousekeepingFlight) {
      return this.workspaceEmptyHousekeepingFlight;
    }
    let promise: Promise<string[]>;
    promise = this.archiveStaleEmptySectionsInWorkspaceInternal(now).finally(
      () => {
        if (this.workspaceEmptyHousekeepingFlight === promise) {
          this.workspaceEmptyHousekeepingFlight = undefined;
        }
      }
    );
    this.workspaceEmptyHousekeepingFlight = promise;
    return promise;
  }

  private async archiveStaleEmptySectionsInWorkspaceInternal(now: number) {
    this.permission.assertNotSharedMode();
    await this.waitForStorageReady();
    this.assertStorageReady();
    try {
      // A cloud sweep must first know that its candidate list includes every
      // remote registry update. One bounded wait covers the whole sweep.
      await this.waitForCleanupRegistrySynchronization();
    } catch (error) {
      if (error instanceof TagJournalCleanupSynchronizationError) return [];
      throw error;
    }
    const candidates = this.registry
      .queryAll()
      .filter(record => record.state === 'active');
    const archivedSectionIds: string[] = [];
    for (const record of candidates) {
      let outcome: EmptySectionCleanupOutcome;
      try {
        outcome = await this.getEmptySectionCleanupOutcome(
          record.sectionId,
          now
        );
      } catch {
        // A per-document permission or load failure must not starve unrelated
        // sections. Destructive state remains unchanged for the failed item.
        continue;
      }
      if (outcome.archived?.state === 'archived') {
        archivedSectionIds.push(outcome.archived.sectionId);
      }
      // An offline remote would otherwise make N historical sections wait
      // for the full timeout serially. Retry the failed section next sweep.
      if (outcome.synchronizationFailed) {
        break;
      }
    }
    return archivedSectionIds;
  }

  private async archiveStaleEmptySectionsInternal(tagId: string, now: number) {
    this.permission.assertNotSharedMode();
    await this.waitForStorageReady();
    this.assertStorageReady();
    try {
      await this.waitForCleanupRegistrySynchronization();
    } catch (error) {
      if (error instanceof TagJournalCleanupSynchronizationError) return [];
      throw error;
    }
    const candidates = this.registry
      .queryByTag(tagId)
      .filter(record => record.state === 'active');
    const archivedSectionIds: string[] = [];
    for (const record of candidates) {
      let outcome: EmptySectionCleanupOutcome;
      try {
        outcome = await this.getEmptySectionCleanupOutcome(
          record.sectionId,
          now
        );
      } catch {
        continue;
      }
      if (outcome.archived?.state === 'archived') {
        archivedSectionIds.push(outcome.archived.sectionId);
      }
      if (outcome.synchronizationFailed) {
        break;
      }
    }
    return archivedSectionIds;
  }

  archiveStaleEmptySection(sectionId: string, now = Date.now()) {
    return this.getEmptySectionCleanupOutcome(sectionId, now).then(
      outcome => outcome.archived
    );
  }

  private getEmptySectionCleanupOutcome(sectionId: string, now: number) {
    const running = this.emptySectionFlights.get(sectionId);
    if (running) return running;

    let promise: Promise<EmptySectionCleanupOutcome>;
    promise = this.archiveStaleEmptySectionInternal(sectionId, now).finally(
      () => {
        if (this.emptySectionFlights.get(sectionId) === promise) {
          this.emptySectionFlights.delete(sectionId);
        }
      }
    );
    this.emptySectionFlights.set(sectionId, promise);
    return promise;
  }

  private async archiveStaleEmptySectionInternal(
    sectionId: string,
    now: number
  ): Promise<EmptySectionCleanupOutcome> {
    this.permission.assertNotSharedMode();
    await this.waitForStorageReady();
    this.assertStorageReady();
    if (!Number.isSafeInteger(now) || now < 0) return {};
    const initialRecord = this.registry.get(sectionId);
    if (!initialRecord || initialRecord.state !== 'active') {
      this.nonEmptyEvidence.delete(sectionId);
      return {};
    }
    const contentRecord = this.docsService.list.doc$(
      initialRecord.contentDocId
    ).value;
    if (!contentRecord) {
      this.nonEmptyEvidence.delete(sectionId);
      return {};
    }
    const initialUpdatedDate = contentRecord.meta$.value.updatedDate;
    if (this.hasMatchingNonEmptyEvidence(initialRecord, initialUpdatedDate)) {
      return {};
    }
    this.nonEmptyEvidence.delete(sectionId);
    if (
      initialRecord.emptySince !== undefined &&
      typeof initialUpdatedDate === 'number' &&
      initialUpdatedDate <= initialRecord.emptySince &&
      now - initialRecord.emptySince < EMPTY_SECTION_RETENTION_MS
    ) {
      // No document write has been observed since the persistent empty
      // observation, and the retention window has not elapsed yet.
      return {};
    }

    try {
      await this.waitForCleanupRegistrySynchronization();
    } catch (error) {
      if (error instanceof TagJournalCleanupSynchronizationError) {
        return { synchronizationFailed: true };
      }
      throw error;
    }

    await this.permission.assertCanReadContent(initialRecord.contentDocId);
    let opened: ReturnType<DocsService['open']> | undefined;
    try {
      opened = this.docsService.open(initialRecord.contentDocId);
      const undoPriority = opened.doc.addPriorityLoad(10);
      try {
        await this.waitForCleanupContentLoaded(initialRecord.contentDocId);
      } finally {
        undoPriority();
      }
    } catch {
      opened?.release();
      return {};
    }
    try {
      await this.waitForCleanupRemoteSnapshot(initialRecord.contentDocId);
    } catch (error) {
      opened.release();
      if (error instanceof TagJournalCleanupSynchronizationError) {
        return { synchronizationFailed: true };
      }
      throw error;
    }

    try {
      const openedContent = opened.doc as unknown as CleanupContentDoc;
      const synchronizedRecord = this.registry.get(sectionId);
      if (!synchronizedRecord) return {};
      const inspection = this.inspectEmptyContent(
        synchronizedRecord,
        contentRecord.id,
        contentRecord.meta$.value.updatedDate,
        contentRecord.trash$.value,
        contentRecord.getProperties(),
        openedContent
      );
      if (inspection.kind === 'ineligible') {
        this.nonEmptyEvidence.delete(sectionId);
        return {};
      }
      if (inspection.kind === 'non-empty') {
        return await this.handleNonEmptyInspection(
          synchronizedRecord,
          contentRecord,
          openedContent,
          now
        );
      }
      if (
        synchronizedRecord.emptySince === undefined ||
        synchronizedRecord.emptyContentVersion !== inspection.contentVersion
      ) {
        return await this.persistEmptyObservation(
          synchronizedRecord,
          contentRecord,
          openedContent,
          now
        );
      }
      if (now - synchronizedRecord.emptySince < EMPTY_SECTION_RETENTION_MS) {
        return {};
      }

      const shouldArchive = (record: TagJournalSectionRecord) => {
        const finalInspection = this.inspectEmptyContent(
          record,
          contentRecord.id,
          contentRecord.meta$.value.updatedDate,
          contentRecord.trash$.value,
          contentRecord.getProperties(),
          openedContent
        );
        return (
          finalInspection.kind === 'empty' &&
          record.emptySince !== undefined &&
          record.emptyContentVersion === finalInspection.contentVersion &&
          now - record.emptySince >= EMPTY_SECTION_RETENTION_MS
        );
      };

      // Use the same permission/readiness/state-transition protocol as an
      // explicit archive, with a final synchronous content recheck after any
      // asynchronous permission and remote-sync request to close the
      // edit/archive race.
      try {
        const archived = await this.archiveSectionWhen(
          sectionId,
          now,
          shouldArchive,
          async () => {
            await this.waitForCleanupRemoteSnapshot(initialRecord.contentDocId);
          }
        );
        if (archived) this.nonEmptyEvidence.delete(sectionId);
        return { archived };
      } catch (error) {
        if (error instanceof TagJournalCleanupSynchronizationError) {
          return { synchronizationFailed: true };
        }
        throw error;
      }
    } finally {
      opened.release();
    }
  }

  private inspectEmptyContent(
    record: TagJournalSectionRecord,
    contentDocId: string,
    updatedDate: number | undefined,
    trashed: boolean,
    properties: Record<string, unknown>,
    contentDoc: CleanupContentDoc
  ): EmptyContentInspection {
    if (
      record.state !== 'active' ||
      typeof updatedDate !== 'number' ||
      trashed ||
      !this.isActiveContentSource(contentDocId, properties)
    ) {
      return { kind: 'ineligible' };
    }
    const root = contentDoc.blockSuiteDoc.root;
    if (!root || root.flavour !== 'affine:page') {
      return { kind: 'ineligible' };
    }
    const contentVersion = getContentVersion(contentDoc.yDoc);
    return isTagJournalContentPlainWhitespace(contentDoc.blockSuiteDoc)
      ? { kind: 'empty', contentVersion }
      : { kind: 'non-empty', contentVersion };
  }

  private async persistEmptyObservation(
    initialRecord: TagJournalSectionRecord,
    contentRecord: CleanupContentRecord,
    openedContent: CleanupContentDoc,
    now: number
  ): Promise<EmptySectionCleanupOutcome> {
    await this.permission.assertCanSyncRegistry();
    try {
      await this.waitForCleanupRemoteSnapshot(initialRecord.contentDocId);
    } catch (error) {
      if (error instanceof TagJournalCleanupSynchronizationError) {
        return { synchronizationFailed: true };
      }
      throw error;
    }
    this.assertStorageReady();
    const record = this.registry.get(initialRecord.sectionId);
    if (!record || record.contentDocId !== initialRecord.contentDocId)
      return {};
    const inspection = this.inspectEmptyContent(
      record,
      contentRecord.id,
      contentRecord.meta$.value.updatedDate,
      contentRecord.trash$.value,
      contentRecord.getProperties(),
      openedContent
    );
    if (inspection.kind === 'non-empty') {
      return this.clearEmptyObservation(record, contentRecord, now);
    }
    if (inspection.kind !== 'empty') return {};
    if (
      record.emptySince !== undefined &&
      record.emptyContentVersion === inspection.contentVersion
    ) {
      return {};
    }
    const observedAt = Math.max(now, record.updatedAt);
    this.registry.setEmptyObservation(
      record.sectionId,
      observedAt,
      inspection.contentVersion,
      observedAt
    );
    this.nonEmptyEvidence.delete(record.sectionId);
    return {};
  }

  private async handleNonEmptyInspection(
    record: TagJournalSectionRecord,
    contentRecord: CleanupContentRecord,
    openedContent: CleanupContentDoc,
    now: number
  ): Promise<EmptySectionCleanupOutcome> {
    if (
      record.emptySince !== undefined ||
      record.emptyContentVersion !== undefined
    ) {
      await this.permission.assertCanSyncRegistry();
      try {
        await this.waitForCleanupRemoteSnapshot(record.contentDocId);
      } catch (error) {
        if (error instanceof TagJournalCleanupSynchronizationError) {
          return { synchronizationFailed: true };
        }
        throw error;
      }
      this.assertStorageReady();
      const current = this.registry.get(record.sectionId);
      if (!current || current.contentDocId !== record.contentDocId) return {};
      const finalInspection = this.inspectEmptyContent(
        current,
        contentRecord.id,
        contentRecord.meta$.value.updatedDate,
        contentRecord.trash$.value,
        contentRecord.getProperties(),
        openedContent
      );
      if (finalInspection.kind !== 'non-empty') return {};
      return this.clearEmptyObservation(current, contentRecord, now);
    }
    this.rememberNonEmptyEvidence(
      record,
      contentRecord.meta$.value.updatedDate
    );
    return {};
  }

  private clearEmptyObservation(
    record: TagJournalSectionRecord,
    contentRecord: CleanupContentRecord,
    now: number
  ): EmptySectionCleanupOutcome {
    const clearedAt = Math.max(now, record.updatedAt);
    const cleared = this.registry.clearEmptyObservation(
      record.sectionId,
      clearedAt
    );
    if (cleared) {
      this.rememberNonEmptyEvidence(
        cleared,
        contentRecord.meta$.value.updatedDate
      );
    }
    return {};
  }

  private rememberNonEmptyEvidence(
    record: TagJournalSectionRecord,
    updatedDate: number | undefined
  ) {
    if (typeof updatedDate !== 'number') return;
    this.nonEmptyEvidence.set(record.sectionId, {
      contentUpdatedDate: updatedDate,
      recordUpdatedAt: record.updatedAt,
    });
  }

  private hasMatchingNonEmptyEvidence(
    record: TagJournalSectionRecord,
    updatedDate: number | undefined
  ) {
    const evidence = this.nonEmptyEvidence.get(record.sectionId);
    return (
      evidence !== undefined &&
      record.emptySince === undefined &&
      record.emptyContentVersion === undefined &&
      evidence.recordUpdatedAt === record.updatedAt &&
      evidence.contentUpdatedDate === updatedDate
    );
  }

  private async waitForCleanupRegistrySynchronization() {
    if (this.workspaceService.workspace.flavour === 'local') return;
    try {
      await this.registry.waitUntilSynchronized(CONTENT_SYNC_TIMEOUT_MS);
    } catch (error) {
      throw new TagJournalCleanupSynchronizationError(error);
    }
  }

  private async waitForCleanupRemoteSnapshot(contentDocId: string) {
    if (this.workspaceService.workspace.flavour === 'local') return;
    const deadline = Date.now() + CONTENT_SYNC_TIMEOUT_MS;
    const abort = new AbortController();
    const timeoutHandle = setTimeout(
      () => abort.abort(new Error('Tag Journal content sync timed out')),
      CONTENT_SYNC_TIMEOUT_MS
    );
    try {
      await Promise.all([
        this.registry.waitUntilSynchronized(CONTENT_SYNC_TIMEOUT_MS),
        this.waitForDocPropertiesSynchronization(),
        this.workspaceService.workspace.engine.doc.waitForSynced(
          this.workspaceService.workspace.id,
          abort.signal
        ),
        this.workspaceService.workspace.engine.doc.waitForSynced(
          contentDocId,
          abort.signal
        ),
      ]);
      // Each waiter can resolve at a different point in time. Observe all
      // four domains in one barrier after those initial waits so a source that
      // becomes dirty while another catches up cannot produce mixed deletion
      // evidence. Both the first inspection and archive's final callback call
      // this method.
      await firstValueFrom(
        combineLatest([
          this.registry.isSynchronized$,
          this.dbService.db.docProperties.isSynchronized$,
          this.workspaceService.workspace.engine.doc.docState$(
            this.workspaceService.workspace.id
          ),
          this.workspaceService.workspace.engine.doc.docState$(contentDocId),
        ]).pipe(
          filter(
            ([registry, properties, workspace, content]) =>
              registry &&
              properties &&
              isCleanupDocSynchronized(workspace) &&
              isCleanupDocSynchronized(content)
          ),
          timeout({ first: Math.max(1, deadline - Date.now()) })
        )
      );
    } catch (error) {
      abort.abort(error);
      if (error instanceof TagJournalCleanupSynchronizationError) throw error;
      throw new TagJournalCleanupSynchronizationError(error);
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  private async waitForDocPropertiesSynchronization() {
    if (this.dbService.db.docProperties.isSynchronized$.value) return;
    try {
      await firstValueFrom(
        this.dbService.db.docProperties.isSynchronized$.pipe(
          filter(synchronized => synchronized),
          timeout({ first: CONTENT_SYNC_TIMEOUT_MS })
        )
      );
    } catch (error) {
      throw new TagJournalCleanupSynchronizationError(error);
    }
  }

  private async waitForCleanupContentLoaded(contentDocId: string) {
    const abort = new AbortController();
    const timeoutHandle = setTimeout(
      () => abort.abort(new Error('Tag Journal content load timed out')),
      CONTENT_SYNC_TIMEOUT_MS
    );
    try {
      await this.workspaceService.workspace.engine.doc.waitForDocLoaded(
        contentDocId,
        abort.signal
      );
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  /**
   * Materialize a virtual slot on first input.
   *
   * This is asynchronous because cloud workspaces must resolve permissions
   * before creating or healing persistent state. Querying never calls this
   * method and therefore never creates empty documents.
   */
  private readonly ensureFlights = new Map<
    string,
    Promise<TagJournalSectionRecord>
  >();

  ensureSection(
    tagId: string,
    dateKey: string
  ): Promise<TagJournalSectionRecord> {
    assertTagJournalDateKey(dateKey);
    const { sectionId, contentDocId } = this.getIdentity(tagId, dateKey);
    const running = this.ensureFlights.get(sectionId);
    if (running) return running;

    let promise: Promise<TagJournalSectionRecord>;
    promise = this.ensureSectionInternal(tagId, dateKey, {
      sectionId,
      contentDocId,
    }).finally(() => {
      if (this.ensureFlights.get(sectionId) === promise) {
        this.ensureFlights.delete(sectionId);
      }
    });
    this.ensureFlights.set(sectionId, promise);
    return promise;
  }

  private async ensureSectionInternal(
    tagId: string,
    dateKey: string,
    identity: { sectionId: string; contentDocId: string }
  ) {
    await this.waitForStorageReady();
    const lease = this.coordinator.enterEnsure(tagId);
    try {
      return await this.ensureSectionWithLease(tagId, dateKey, identity, lease);
    } finally {
      lease.release();
    }
  }

  private async ensureSectionWithLease(
    tagId: string,
    dateKey: string,
    identity: { sectionId: string; contentDocId: string },
    lease: TagJournalEnsureLease
  ): Promise<TagJournalSectionRecord> {
    this.permission.assertNotSharedMode();
    this.assertCanPersistTag(tagId, lease);
    this.assertStorageReady();

    const { sectionId, contentDocId } = identity;
    const expectedIdentity = {
      version: TAG_JOURNAL_SCHEMA_VERSION,
      sectionId,
      tagId,
      dateKey,
      timezone: TAG_JOURNAL_TIMEZONE,
      contentDocId,
    } as const;
    let existingRecord = this.readExpectedRecord(sectionId, expectedIdentity);
    let entries = this.pageEntries(contentDocId);
    if (existingRecord && entries.length === 0) {
      throw new TagJournalSyncPendingError(contentDocId);
    }

    const expectedMetadata = this.expectedMetadata(sectionId, tagId, dateKey);
    let contentDoc = this.docsService.list.doc$(contentDocId).value;

    if (!existingRecord && entries.length === 0 && !contentDoc) {
      await this.permission.assertCanCreateDoc();
      this.assertCanPersistTag(tagId, lease);
      this.assertStorageReady();

      // Permission checks yield. Re-read all independently synced state before
      // deciding that this client is still the creator.
      existingRecord = this.readExpectedRecord(sectionId, expectedIdentity);
      entries = this.pageEntries(contentDocId);
      contentDoc = this.docsService.list.doc$(contentDocId).value;
      if (existingRecord && entries.length === 0) {
        throw new TagJournalSyncPendingError(contentDocId);
      }
    }

    if (!existingRecord && entries.length === 0 && !contentDoc) {
      await this.permission.assertCanSyncRegistry();
      this.assertCanPersistTag(tagId, lease);
      this.assertStorageReady();

      // Registry sync is a separate capability from document creation.
      existingRecord = this.readExpectedRecord(sectionId, expectedIdentity);
      entries = this.pageEntries(contentDocId);
      contentDoc = this.docsService.list.doc$(contentDocId).value;
      if (existingRecord && entries.length === 0) {
        throw new TagJournalSyncPendingError(contentDocId);
      }
    }

    if (!existingRecord && entries.length === 0 && !contentDoc) {
      this.assertCanPersistTag(tagId, lease);
      this.assertStorageReady();
      contentDoc = this.docsService.createDoc({ id: contentDocId });
      this.assertStorageReady();
      contentDoc.updateProperties(expectedMetadata);
      entries = this.pageEntries(contentDocId);
      if (entries.length > 1) {
        reconcileTagJournalPageMeta(
          this.workspaceService.workspace.rootYDoc,
          contentDocId
        );
        entries = this.pageEntries(contentDocId);
      }
      if (entries.length !== 1) {
        throw new TagJournalContentConflictError(
          contentDocId,
          'materialization did not produce exactly one page metadata entry'
        );
      }
      this.assertContentMetadata(
        contentDoc.getProperties(),
        expectedMetadata,
        contentDocId
      );
      this.assertCanPersistTag(tagId, lease);
      this.assertStorageReady();
      const concurrentRecord = this.readExpectedRecord(
        sectionId,
        expectedIdentity
      );
      if (concurrentRecord) return concurrentRecord;
      const now = Date.now();
      return this.registry.createOrVerify({
        ...expectedIdentity,
        state: 'active',
        createdAt: now,
        updatedAt: now,
      });
    }

    if (entries.length === 0) {
      if (existingRecord) throw new TagJournalSyncPendingError(contentDocId);
      throw new TagJournalContentConflictError(
        contentDocId,
        'document catalog disagrees with page metadata'
      );
    }
    if (!contentDoc) throw new TagJournalSyncPendingError(contentDocId);

    let registrySyncAuthorized = false;
    let contentPropertiesAuthorized = false;
    let initialPatch: Partial<TagJournalContentMetadata>;
    try {
      initialPatch = this.getMetadataHealingPatch(
        contentDoc.getProperties(),
        expectedMetadata,
        contentDocId
      );
    } catch (error) {
      if (!(error instanceof TagJournalContentConflictError)) throw error;
      await this.permission.assertCanSyncRegistry();
      registrySyncAuthorized = true;
      this.assertCanPersistTag(tagId, lease);
      this.assertStorageReady();
      existingRecord = this.readExpectedRecord(sectionId, expectedIdentity);
      entries = this.pageEntries(contentDocId);
      if (entries.length === 0)
        throw new TagJournalSyncPendingError(contentDocId);
      if (entries.length > 1) {
        reconcileTagJournalPageMeta(
          this.workspaceService.workspace.rootYDoc,
          contentDocId
        );
      }
      contentDoc = this.docsService.list.doc$(contentDocId).value;
      if (!contentDoc) throw new TagJournalSyncPendingError(contentDocId);
      try {
        initialPatch = this.getMetadataHealingPatch(
          contentDoc.getProperties(),
          expectedMetadata,
          contentDocId
        );
      } catch (confirmedError) {
        if (!(confirmedError instanceof TagJournalContentConflictError)) {
          throw confirmedError;
        }
        this.assertCanPersistTag(tagId, lease);
        this.assertStorageReady();
        this.persistOrphanedRecord(expectedIdentity, Date.now());
        throw new TagJournalSectionOrphanedError(sectionId);
      }
    }
    let requiresWorkspaceMutation =
      entries.length > 1 ||
      Object.keys(initialPatch).length > 0 ||
      !existingRecord;

    while (requiresWorkspaceMutation) {
      const needsRegistrySync = entries.length > 1 || !existingRecord;
      const needsContentProperties = Object.keys(initialPatch).length > 0;
      if (needsRegistrySync && !registrySyncAuthorized) {
        await this.permission.assertCanSyncRegistry();
        registrySyncAuthorized = true;
      } else if (needsContentProperties && !contentPropertiesAuthorized) {
        await this.permission.assertCanUpdateContentProperties(contentDocId);
        contentPropertiesAuthorized = true;
      } else {
        break;
      }
      this.assertCanPersistTag(tagId, lease);
      this.assertStorageReady();

      // Each permission check yields. Re-read before deciding whether another
      // independently scoped capability or mutation is still required.
      existingRecord = this.readExpectedRecord(sectionId, expectedIdentity);
      entries = this.pageEntries(contentDocId);
      if (existingRecord && entries.length === 0) {
        throw new TagJournalSyncPendingError(contentDocId);
      }
      if (entries.length === 0)
        throw new TagJournalSyncPendingError(contentDocId);
      if (entries.length > 1) {
        reconcileTagJournalPageMeta(
          this.workspaceService.workspace.rootYDoc,
          contentDocId
        );
        entries = this.pageEntries(contentDocId);
      }
      if (entries.length !== 1) {
        throw new TagJournalContentConflictError(
          contentDocId,
          'page metadata reconciliation did not converge'
        );
      }
      contentDoc = this.docsService.list.doc$(contentDocId).value;
      if (!contentDoc) throw new TagJournalSyncPendingError(contentDocId);
      const patch = this.getMetadataHealingPatch(
        contentDoc.getProperties(),
        expectedMetadata,
        contentDocId
      );
      initialPatch = patch;
      requiresWorkspaceMutation =
        entries.length > 1 ||
        Object.keys(initialPatch).length > 0 ||
        !existingRecord;
    }

    if (requiresWorkspaceMutation) {
      this.assertCanPersistTag(tagId, lease);
      this.assertStorageReady();
      if (entries.length > 1) {
        reconcileTagJournalPageMeta(
          this.workspaceService.workspace.rootYDoc,
          contentDocId
        );
        entries = this.pageEntries(contentDocId);
      }
      if (entries.length !== 1) {
        throw new TagJournalContentConflictError(
          contentDocId,
          'page metadata reconciliation did not converge'
        );
      }
      if (Object.keys(initialPatch).length) {
        this.assertStorageReady();
        contentDoc.updateProperties(initialPatch);
      }
    }

    if (this.pageEntries(contentDocId).length !== 1) {
      throw new TagJournalContentConflictError(
        contentDocId,
        'expected exactly one page metadata entry'
      );
    }
    this.assertContentMetadata(
      contentDoc.getProperties(),
      expectedMetadata,
      contentDocId
    );
    this.assertCanPersistTag(tagId, lease);
    this.assertStorageReady();
    existingRecord = this.readExpectedRecord(sectionId, expectedIdentity);
    if (existingRecord) return existingRecord;
    const now = Date.now();
    this.assertStorageReady();
    return this.registry.createOrVerify({
      ...expectedIdentity,
      state: 'active',
      createdAt: now,
      updatedAt: now,
    });
  }

  async archiveSection(sectionId: string, now = Date.now()) {
    const archived = await this.archiveSectionWhen(sectionId, now, () => true);
    if (archived) this.nonEmptyEvidence.delete(sectionId);
    return archived;
  }

  private async archiveSectionWhen(
    sectionId: string,
    now: number,
    shouldArchive: (record: TagJournalSectionRecord) => boolean,
    beforeFinalCheck?: () => Promise<void>
  ) {
    this.permission.assertNotSharedMode();
    await this.waitForStorageReady();
    this.assertStorageReady();
    let record = this.registry.get(sectionId);
    if (!record) return undefined;
    if (record.state === 'orphaned') {
      throw new TagJournalSectionOrphanedError(sectionId);
    }
    if (!shouldArchive(record)) return undefined;
    await this.permission.assertCanSyncRegistry();
    await beforeFinalCheck?.();
    this.assertStorageReady();
    record = this.registry.get(sectionId);
    if (!record) return undefined;
    if (record.state === 'orphaned') {
      throw new TagJournalSectionOrphanedError(sectionId);
    }
    if (!shouldArchive(record)) return undefined;
    return this.registry.setState(
      sectionId,
      'archived',
      Math.max(now, record.updatedAt)
    );
  }

  async archiveTag(tagId: string, now = Date.now()) {
    this.permission.assertNotSharedMode();
    await this.waitForStorageReady();
    this.assertStorageReady();
    this.assertTagExists(tagId);
    await this.permission.assertCanSyncRegistry();
    this.assertStorageReady();
    this.assertTagExists(tagId);
    const sectionIds = this.registry
      .queryByTag(tagId)
      .map(record => record.sectionId);
    let archived = 0;
    for (const sectionId of sectionIds) {
      // The permission check above yields. Resolve each row again immediately
      // before its synchronous transition: a remote writer may have removed
      // it, archived it, or advanced its logical clock in the meantime.
      const record = this.registry.get(sectionId);
      if (!record || record.tagId !== tagId || record.state !== 'active') {
        this.nonEmptyEvidence.delete(sectionId);
        continue;
      }
      const transitioned = this.registry.setState(
        sectionId,
        'archived',
        Math.max(now, record.updatedAt)
      );
      if (transitioned?.state === 'archived') archived++;
      this.nonEmptyEvidence.delete(sectionId);
    }
    return archived;
  }

  async markOrphaned(sectionId: string, now = Date.now()) {
    this.permission.assertNotSharedMode();
    await this.waitForStorageReady();
    this.assertStorageReady();
    const initial = this.registry.get(sectionId);
    if (!initial) return undefined;
    // An already-orphaned row needs no write permission. More importantly,
    // yielding here would let a successful orphan reconciliation archive the
    // row before this stale call resumes and marks it orphaned again.
    if (initial.state === 'orphaned') return initial;
    await this.permission.assertCanSyncRegistry();
    this.assertStorageReady();
    const current = this.registry.get(sectionId);
    if (!current) return undefined;
    // This read and setState are deliberately adjacent: setState is fully
    // synchronous, so no other task can interleave after the snapshot check.
    // Fail closed on every observable change while permission was pending.
    if (!isSameSectionSnapshot(current, initial)) {
      return current;
    }
    const orphaned = this.registry.setState(
      sectionId,
      'orphaned',
      Math.max(now, current.updatedAt)
    );
    if (orphaned) this.nonEmptyEvidence.delete(sectionId);
    return orphaned;
  }

  /**
   * Explicitly validate and heal an orphan. A successful reconciliation moves
   * it only to archived; `restoreSection` is still required to make it active.
   */
  async reconcileOrphanedSection(sectionId: string, now = Date.now()) {
    this.permission.assertNotSharedMode();
    await this.waitForStorageReady();
    this.assertStorageReady();
    let record = this.registry.get(sectionId);
    if (!record) return undefined;
    if (record.state !== 'orphaned') return record;
    this.assertTagExists(record.tagId);

    await this.permission.assertCanSyncRegistry();
    this.assertStorageReady();
    record = this.registry.get(sectionId);
    if (!record) return undefined;
    if (record.state !== 'orphaned') return record;
    this.assertTagExists(record.tagId);

    let entries = this.pageEntries(record.contentDocId);
    if (entries.length === 0) {
      throw new TagJournalSyncPendingError(record.contentDocId);
    }
    let contentDoc = this.docsService.list.doc$(record.contentDocId).value;
    if (!contentDoc) throw new TagJournalSyncPendingError(record.contentDocId);
    let expected = this.expectedMetadata(
      record.sectionId,
      record.tagId,
      record.dateKey
    );
    let patch = this.getMetadataHealingPatch(
      contentDoc.getProperties(),
      expected,
      record.contentDocId
    );
    if (Object.keys(patch).length) {
      await this.permission.assertCanUpdateContentProperties(
        record.contentDocId
      );
      this.assertStorageReady();
      record = this.registry.get(sectionId);
      if (!record) return undefined;
      if (record.state !== 'orphaned') return record;
      this.assertTagExists(record.tagId);
      entries = this.pageEntries(record.contentDocId);
      if (entries.length === 0) {
        throw new TagJournalSyncPendingError(record.contentDocId);
      }
      contentDoc = this.docsService.list.doc$(record.contentDocId).value;
      if (!contentDoc) {
        throw new TagJournalSyncPendingError(record.contentDocId);
      }
      expected = this.expectedMetadata(
        record.sectionId,
        record.tagId,
        record.dateKey
      );
      patch = this.getMetadataHealingPatch(
        contentDoc.getProperties(),
        expected,
        record.contentDocId
      );
    }
    if (entries.length > 1) {
      reconcileTagJournalPageMeta(
        this.workspaceService.workspace.rootYDoc,
        record.contentDocId
      );
      entries = this.pageEntries(record.contentDocId);
    }
    if (entries.length !== 1) {
      throw new TagJournalContentConflictError(
        record.contentDocId,
        'orphan reconciliation did not converge'
      );
    }
    // Rewriting duplicate page metadata dirties the workspace root document,
    // which is the raw document-catalog readiness source.  Do not use the UI
    // hydration latch for a persistence decision: fail closed before healing
    // content properties if that rewrite (or a concurrent reconnect) made the
    // catalog unavailable.
    this.assertStorageReady();
    if (Object.keys(patch).length) contentDoc.updateProperties(patch);
    this.assertContentMetadata(
      contentDoc.getProperties(),
      expected,
      record.contentDocId
    );
    // Page reconciliation and both permission checks can yield or publish
    // registry updates. Honor a concurrent removal/state transition and use
    // the latest row clock for the final orphan -> archived transition.
    record = this.registry.get(sectionId);
    if (!record) return undefined;
    if (record.state !== 'orphaned') return record;
    this.assertTagExists(record.tagId);
    const finalEntries = this.pageEntries(record.contentDocId);
    if (finalEntries.length === 0) {
      throw new TagJournalSyncPendingError(record.contentDocId);
    }
    if (finalEntries.length !== 1) {
      throw new TagJournalContentConflictError(
        record.contentDocId,
        'orphan reconciliation did not converge'
      );
    }
    const finalContentDoc = this.docsService.list.doc$(
      record.contentDocId
    ).value;
    if (!finalContentDoc) {
      throw new TagJournalSyncPendingError(record.contentDocId);
    }
    this.assertContentMetadata(
      finalContentDoc.getProperties(),
      this.expectedMetadata(record.sectionId, record.tagId, record.dateKey),
      record.contentDocId
    );
    this.assertStorageReady();
    const archived = this.registry.setState(
      sectionId,
      'archived',
      Math.max(now, record.updatedAt)
    );
    if (archived) this.nonEmptyEvidence.delete(sectionId);
    return archived;
  }

  async restoreSection(sectionId: string, now = Date.now()) {
    this.permission.assertNotSharedMode();
    await this.waitForStorageReady();
    this.assertStorageReady();
    let record = this.registry.get(sectionId);
    if (!record) return undefined;
    if (record.state === 'orphaned') {
      throw new TagJournalSectionOrphanedError(sectionId);
    }
    this.assertTagExists(record.tagId);

    const ownerTagId = record.tagId;
    const lease = this.coordinator.enterEnsure(ownerTagId);
    try {
      this.assertCanPersistTag(ownerTagId, lease);
      if (record.state === 'active') return record;
      await this.permission.assertCanSyncRegistry();
      this.assertCanPersistTag(ownerTagId, lease);
      this.assertStorageReady();
      record = this.registry.get(sectionId);
      if (!record) return undefined;
      if (record.state === 'orphaned') {
        throw new TagJournalSectionOrphanedError(sectionId);
      }
      this.assertCanPersistTag(ownerTagId, lease);
      if (record.state === 'active') return record;
      let entries = this.pageEntries(record.contentDocId);
      if (entries.length === 0) {
        throw new TagJournalSyncPendingError(record.contentDocId);
      }
      let contentDoc = this.docsService.list.doc$(record.contentDocId).value;
      if (!contentDoc) {
        throw new TagJournalSyncPendingError(record.contentDocId);
      }
      let expected = this.expectedMetadata(
        record.sectionId,
        record.tagId,
        record.dateKey
      );
      let patch = this.getMetadataHealingPatch(
        contentDoc.getProperties(),
        expected,
        record.contentDocId
      );
      if (Object.keys(patch).length) {
        await this.permission.assertCanUpdateContentProperties(
          record.contentDocId
        );
        this.assertCanPersistTag(ownerTagId, lease);
        this.assertStorageReady();
        record = this.registry.get(sectionId);
        if (!record) return undefined;
        if (record.state === 'orphaned') {
          throw new TagJournalSectionOrphanedError(sectionId);
        }
        this.assertCanPersistTag(ownerTagId, lease);
        if (record.state === 'active') return record;
        entries = this.pageEntries(record.contentDocId);
        if (entries.length === 0) {
          throw new TagJournalSyncPendingError(record.contentDocId);
        }
        contentDoc = this.docsService.list.doc$(record.contentDocId).value;
        if (!contentDoc) {
          throw new TagJournalSyncPendingError(record.contentDocId);
        }
        expected = this.expectedMetadata(
          record.sectionId,
          record.tagId,
          record.dateKey
        );
        patch = this.getMetadataHealingPatch(
          contentDoc.getProperties(),
          expected,
          record.contentDocId
        );
      }
      if (entries.length > 1) {
        reconcileTagJournalPageMeta(
          this.workspaceService.workspace.rootYDoc,
          record.contentDocId
        );
        entries = this.pageEntries(record.contentDocId);
      }
      if (entries.length !== 1) {
        throw new TagJournalContentConflictError(
          record.contentDocId,
          'restore reconciliation did not converge'
        );
      }
      // `reconcileTagJournalPageMeta` writes the workspace root and can turn
      // the raw catalog-ready signal false synchronously.  Keep mutations on
      // raw readiness even though the mounted editor uses a hydration latch.
      this.assertStorageReady();
      if (Object.keys(patch).length) contentDoc.updateProperties(patch);
      this.assertContentMetadata(
        contentDoc.getProperties(),
        expected,
        record.contentDocId
      );
      this.assertCanPersistTag(ownerTagId, lease);
      this.assertStorageReady();
      const restored = this.registry.setState(
        sectionId,
        'active',
        Math.max(now, record.updatedAt)
      );
      if (restored) this.nonEmptyEvidence.delete(sectionId);
      return restored;
    } finally {
      lease.release();
    }
  }

  private pageEntries(contentDocId: string) {
    return getPageMetaEntries(
      this.workspaceService.workspace.rootYDoc,
      contentDocId
    ).entries;
  }

  private readExpectedRecord(
    sectionId: string,
    expected: Omit<TagJournalSectionRecord, 'state' | 'createdAt' | 'updatedAt'>
  ) {
    const record = this.registry.get(sectionId);
    if (record && !identityMatches(record, expected)) {
      throw new TagJournalIdentityConflictError(sectionId);
    }
    this.assertUsableState(record);
    return record;
  }

  private assertCanPersistTag(tagId: string, lease: TagJournalEnsureLease) {
    lease.assertWritable();
    this.assertTagExists(tagId);
  }

  private persistOrphanedRecord(
    expected: Omit<
      TagJournalSectionRecord,
      'state' | 'createdAt' | 'updatedAt'
    >,
    now: number
  ) {
    const existing = this.registry.get(expected.sectionId);
    if (existing) {
      if (existing.state === 'orphaned') return existing;
      return this.registry.setState(
        expected.sectionId,
        'orphaned',
        Math.max(now, existing.updatedAt)
      );
    }
    return this.registry.createOrVerify({
      ...expected,
      state: 'orphaned',
      createdAt: now,
      updatedAt: now,
    });
  }

  private async waitForStorageReady(timeoutMs = 15_000) {
    if (
      this.docsService.list.isReady$.value &&
      this.dbService.db.docProperties.isLoaded$.value &&
      this.registry.isReady
    ) {
      return;
    }
    try {
      await firstValueFrom(
        combineLatest([
          this.docsService.list.isReady$,
          this.dbService.db.docProperties.isLoaded$,
          this.registry.isReady$,
        ]).pipe(
          filter(readiness => readiness.every(Boolean)),
          timeout({ first: timeoutMs })
        )
      );
    } catch {
      this.assertStorageReady();
    }
  }

  private assertStorageReady() {
    if (!this.docsService.list.isReady$.value) {
      throw new TagJournalDocumentCatalogNotReadyError();
    }
    if (!this.dbService.db.docProperties.isLoaded$.value) {
      throw new TagJournalDocumentMetadataNotReadyError();
    }
    if (!this.registry.isReady) {
      throw new TagJournalRegistryNotReadyError();
    }
  }

  private assertTagExists(tagId: string) {
    if (!tagId || !this.tagService.tagList.tagByTagId$(tagId).value) {
      throw new TagJournalTagNotFoundError(tagId);
    }
  }

  private assertUsableState(record?: TagJournalSectionRecord) {
    if (record?.state === 'archived') {
      throw new TagJournalSectionArchivedError(record.sectionId);
    }
    if (record?.state === 'orphaned') {
      throw new TagJournalSectionOrphanedError(record.sectionId);
    }
  }

  private expectedMetadata(
    sectionId: string,
    tagId: string,
    dateKey: string
  ): TagJournalContentMetadata {
    return {
      systemType: TAG_JOURNAL_SYSTEM_TYPE,
      hidden: true,
      tagJournalSectionId: sectionId,
      ownerTagId: tagId,
      journalDate: dateKey,
    };
  }

  private getMetadataHealingPatch(
    actual: Record<string, unknown>,
    expected: TagJournalContentMetadata,
    contentDocId: string
  ) {
    const patch: Partial<TagJournalContentMetadata> = {};
    for (const [key, value] of Object.entries(expected) as [
      keyof TagJournalContentMetadata,
      TagJournalContentMetadata[keyof TagJournalContentMetadata],
    ][]) {
      if (actual[key] === undefined || actual[key] === null) {
        Object.assign(patch, { [key]: value });
      } else if (actual[key] !== value) {
        throw new TagJournalContentConflictError(
          contentDocId,
          `system metadata mismatch at ${key}`
        );
      }
    }
    return patch;
  }

  private assertContentMetadata(
    actual: Record<string, unknown>,
    expected: TagJournalContentMetadata,
    contentDocId: string
  ) {
    for (const [key, value] of Object.entries(expected)) {
      if (actual[key] !== value) {
        throw new TagJournalContentConflictError(
          contentDocId,
          `system metadata mismatch at ${key}`
        );
      }
    }
  }
}
