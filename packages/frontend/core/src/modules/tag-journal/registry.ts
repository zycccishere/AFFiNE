import { LiveData, Store } from '@toeverything/infra';
import {
  catchError,
  combineLatest,
  concat,
  filter,
  firstValueFrom,
  map,
  of,
  switchMap,
  timeout,
  timer,
} from 'rxjs';

import type { WorkspaceDBService } from '../db';
import type { TagJournalSectionDBRecord } from '../db/schema/schema';
import type { WorkspaceService } from '../workspace';
import { isValidTagJournalDateKey } from './date';
import {
  TagJournalIdentityConflictError,
  TagJournalRegistryCorruptError,
  TagJournalRegistryNotReadyError,
  TagJournalRegistrySyncError,
  TagJournalRegistrySyncTimeoutError,
} from './errors';
import { getTagJournalSectionIdentity } from './identity';
import type { TagJournalSectionRecord } from './types';

export type TagJournalSectionListState =
  | { status: 'loading'; records: readonly [] }
  | { status: 'ready'; records: TagJournalSectionRecord[] }
  | { status: 'error'; records: readonly [] };

export type TagJournalSectionRecordState =
  | { status: 'loading'; record: undefined }
  | { status: 'ready'; record: TagJournalSectionRecord | undefined }
  | { status: 'error'; record: undefined };

const LOADING_SECTION_LIST: TagJournalSectionListState = {
  status: 'loading',
  records: [],
};
const ERROR_SECTION_LIST: TagJournalSectionListState = {
  status: 'error',
  records: [],
};
const LOADING_SECTION_RECORD: TagJournalSectionRecordState = {
  status: 'loading',
  record: undefined,
};
const ERROR_SECTION_RECORD: TagJournalSectionRecordState = {
  status: 'error',
  record: undefined,
};

const STORAGE_BOOTSTRAP_SECTION_ID =
  '__affine_tag_journal_registry_bootstrap_v1__';

function sanitizedSyncFailureReason(message: string) {
  const normalized = message.toLowerCase();
  if (
    normalized.includes('auth_session_temporarily_unavailable') ||
    normalized.includes('auth session service is temporarily unavailable') ||
    normalized.includes('access_token_invalid') ||
    normalized.includes('auth_session_expired') ||
    normalized.includes('auth_session_revoked') ||
    normalized.includes('refresh_token_invalid') ||
    normalized.includes('refresh_token_reused')
  ) {
    return 'auth-session-unavailable' as const;
  }
  if (
    normalized.includes('network_error') ||
    normalized.includes('network error') ||
    normalized.includes('failed to fetch') ||
    normalized.includes('fetch failed')
  ) {
    return 'offline' as const;
  }
  if (
    normalized.includes('forbidden') ||
    normalized.includes('permission') ||
    normalized.includes('not allowed')
  ) {
    return 'permission-denied' as const;
  }
  return 'unknown' as const;
}

function byNewestDate(a: TagJournalSectionRecord, b: TagJournalSectionRecord) {
  return (
    b.dateKey.localeCompare(a.dateKey) || a.sectionId.localeCompare(b.sectionId)
  );
}

function normalizeRequiredRecord(
  record: TagJournalSectionDBRecord,
  workspaceId: string
): TagJournalSectionRecord {
  const fail = (reason: string): never => {
    throw new TagJournalRegistryCorruptError(
      typeof record.sectionId === 'string' ? record.sectionId : '<invalid>',
      reason
    );
  };
  if (record.version !== 1) fail('unsupported version');
  if (typeof record.sectionId !== 'string' || !record.sectionId) {
    fail('sectionId must be a non-empty string');
  }
  if (typeof record.tagId !== 'string' || !record.tagId) {
    fail('tagId must be a non-empty string');
  }
  if (
    typeof record.dateKey !== 'string' ||
    !isValidTagJournalDateKey(record.dateKey)
  ) {
    fail('dateKey is invalid');
  }
  if (record.timezone !== 'Asia/Shanghai') fail('timezone is invalid');
  if (!['active', 'archived', 'orphaned'].includes(record.state)) {
    fail('state is invalid');
  }
  if (
    !Number.isSafeInteger(record.createdAt) ||
    record.createdAt < 0 ||
    !Number.isSafeInteger(record.updatedAt) ||
    record.updatedAt < record.createdAt
  ) {
    fail('timestamps are invalid');
  }
  // Optional ORM fields are cleared by writing `null` (writing `undefined`
  // is intentionally omitted by the ORM update validator). Keep that storage
  // representation out of the domain model. Legacy non-active rows may also
  // retain pre-cleanup evidence; it is irrelevant once the section is not
  // active and must not make archive/restore unavailable.
  const emptySince = record.emptySince ?? undefined;
  const emptyContentVersion = record.emptyContentVersion ?? undefined;
  if (record.state === 'active') {
    const hasEmptySince = emptySince !== undefined;
    const hasEmptyContentVersion = emptyContentVersion !== undefined;
    if (hasEmptySince !== hasEmptyContentVersion) {
      fail('empty observation fields must be present together');
    }
    if (
      hasEmptySince &&
      (!Number.isSafeInteger(emptySince) ||
        emptySince < record.createdAt ||
        emptySince > record.updatedAt ||
        typeof emptyContentVersion !== 'string' ||
        emptyContentVersion.length === 0)
    ) {
      fail('empty observation is invalid');
    }
  }
  const expected = getTagJournalSectionIdentity(
    workspaceId,
    record.tagId,
    record.dateKey
  );
  if (
    record.sectionId !== expected.sectionId ||
    record.contentDocId !== expected.contentDocId
  ) {
    fail('deterministic identity mismatch');
  }
  const {
    emptySince: _storedEmptySince,
    emptyContentVersion: _storedEmptyContentVersion,
    ...withoutEmptyObservation
  } = record;
  return (
    record.state === 'active' && emptySince !== undefined
      ? {
          ...withoutEmptyObservation,
          emptySince,
          emptyContentVersion: emptyContentVersion as string,
        }
      : withoutEmptyObservation
  ) as TagJournalSectionRecord;
}

function normalizeOptionalRecord(
  record: TagJournalSectionDBRecord | null | undefined,
  workspaceId: string
) {
  return record ? normalizeRequiredRecord(record, workspaceId) : undefined;
}

function normalizeRecords(
  records: TagJournalSectionDBRecord[],
  workspaceId: string
) {
  return records.map(record => normalizeRequiredRecord(record, workspaceId));
}

function isSameImmutableIdentity(
  actual: TagJournalSectionRecord,
  expected: TagJournalSectionRecord
) {
  return (
    actual.version === expected.version &&
    actual.sectionId === expected.sectionId &&
    actual.tagId === expected.tagId &&
    actual.dateKey === expected.dateKey &&
    actual.timezone === expected.timezone &&
    actual.contentDocId === expected.contentDocId
  );
}

export class TagJournalSectionRegistry extends Store {
  /**
   * Workspace-scoped hydration readiness. NBStore's raw `loaded` signal may
   * briefly fall while a storage document is being reconnected. Once this
   * registry instance has loaded, that transport pulse must not make mounted
   * editors interpret an existing row as unavailable. A workspace switch
   * creates a new registry instance, so the latch cannot leak across scopes.
   */
  readonly hydrationReady$ = new LiveData(false);

  constructor(
    private readonly dbService: WorkspaceDBService,
    private readonly workspaceService: WorkspaceService
  ) {
    super();
    const subscription = this.isReady$.subscribe(ready => {
      if (ready && !this.hydrationReady$.value) {
        this.hydrationReady$.next(true);
      }
    });
    this.disposables.push(() => subscription.unsubscribe());
  }

  get isReady() {
    return this.isReady$.value;
  }

  get isReady$() {
    return this.dbService.db.tagJournalSections.isLoaded$;
  }

  get isSynchronized() {
    return this.isSynchronized$.value;
  }

  get isSynchronized$() {
    return this.dbService.db.tagJournalSections.isSynchronized$;
  }

  get syncErrorMessage$() {
    return this.dbService.db.tagJournalSections.syncErrorMessage$;
  }

  assertSynchronized() {
    this.assertNoSynchronizationFailure();
    if (this.isSynchronized) return;
    throw new TagJournalRegistrySyncError('unknown');
  }

  assertNoSynchronizationFailure() {
    const errorMessage = this.syncErrorMessage$.value;
    if (errorMessage) {
      throw new TagJournalRegistrySyncError(
        sanitizedSyncFailureReason(errorMessage)
      );
    }
  }

  async waitUntilReady(timeoutMs = 15_000) {
    if (this.isReady) return;
    try {
      await firstValueFrom(
        this.isReady$.pipe(
          filter(ready => ready),
          timeout({ first: timeoutMs })
        )
      );
    } catch {
      throw new TagJournalRegistryNotReadyError();
    }
  }

  async waitUntilSynchronized(timeoutMs = 15_000) {
    if (this.isSynchronized) return;
    const currentError = this.syncErrorMessage$.value;
    if (currentError) {
      throw new TagJournalRegistrySyncError(
        sanitizedSyncFailureReason(currentError)
      );
    }
    try {
      await firstValueFrom(
        combineLatest([this.isSynchronized$, this.syncErrorMessage$]).pipe(
          filter(([ready, errorMessage]) => ready || !!errorMessage),
          map(([ready, errorMessage]) => {
            if (!ready && errorMessage) {
              throw new TagJournalRegistrySyncError(
                sanitizedSyncFailureReason(errorMessage)
              );
            }
            return ready;
          }),
          timeout({ first: timeoutMs })
        )
      );
    } catch (error) {
      if (error instanceof TagJournalRegistrySyncError) throw error;
      throw new TagJournalRegistrySyncTimeoutError();
    }
  }

  /**
   * Give a genuinely absent table a local timestamp so NBStore can connect
   * the per-document remote sync and prove whether the remote table is empty.
   * The row is removed synchronously; its Yjs tombstone is the durable update,
   * and normal tag/date queries can never observe this reserved identity.
   * Callers must authorize registry writes before invoking this method.
   */
  bootstrapSynchronization() {
    this.assertReady();
    if (this.isSynchronized) return;
    const table = this.dbService.db.tagJournalSections;
    if (!table.get(STORAGE_BOOTSTRAP_SECTION_ID)) {
      table.create({
        sectionId: STORAGE_BOOTSTRAP_SECTION_ID,
        version: 1,
        tagId: '__affine_system__',
        dateKey: '__affine_system__',
        timezone: 'Asia/Shanghai',
        contentDocId: STORAGE_BOOTSTRAP_SECTION_ID,
        state: 'archived',
        createdAt: 0,
        updatedAt: 0,
      });
    }
    table.delete(STORAGE_BOOTSTRAP_SECTION_ID);
  }

  private assertReady() {
    if (!this.isReady) throw new TagJournalRegistryNotReadyError();
  }

  get(sectionId: string): TagJournalSectionRecord | undefined {
    this.assertReady();
    return normalizeOptionalRecord(
      this.dbService.db.tagJournalSections.get(sectionId),
      this.workspaceService.workspace.id
    );
  }

  record$(sectionId: string) {
    return LiveData.from<TagJournalSectionRecord | undefined>(
      this.dbService.db.tagJournalSections
        .get$(sectionId)
        .pipe(
          map(record =>
            normalizeOptionalRecord(record, this.workspaceService.workspace.id)
          )
        ),
      undefined
    );
  }

  /**
   * A fail-closed single-record watch for editor surfaces. A missing record is
   * only reported after registry hydration; corrupt data is an explicit error
   * and can never be mistaken for a virtual section that is safe to create.
   */
  recordState$(sectionId: string) {
    return LiveData.from<TagJournalSectionRecordState>(
      combineLatest([
        this.isReady$,
        this.dbService.db.tagJournalSections.get$(sectionId),
      ]).pipe(
        map(([ready, record]): TagJournalSectionRecordState => {
          if (!ready) return LOADING_SECTION_RECORD;
          try {
            return {
              status: 'ready',
              record: normalizeOptionalRecord(
                record,
                this.workspaceService.workspace.id
              ),
            };
          } catch {
            return ERROR_SECTION_RECORD;
          }
        }),
        catchError((_, caught$) =>
          concat(
            of(ERROR_SECTION_RECORD),
            timer(1000).pipe(switchMap(() => caught$))
          )
        )
      ),
      LOADING_SECTION_RECORD
    );
  }

  queryByTag(tagId: string) {
    this.assertReady();
    return normalizeRecords(
      this.dbService.db.tagJournalSections.find({ tagId }),
      this.workspaceService.workspace.id
    ).sort(byNewestDate);
  }

  queryAll() {
    this.assertReady();
    return normalizeRecords(
      this.dbService.db.tagJournalSections.find(),
      this.workspaceService.workspace.id
    ).sort(byNewestDate);
  }

  sectionsByTag$(tagId: string) {
    return LiveData.from<TagJournalSectionRecord[]>(
      this.dbService.db.tagJournalSections
        .find$({ tagId })
        .pipe(
          map(records =>
            normalizeRecords(records, this.workspaceService.workspace.id).sort(
              byNewestDate
            )
          )
        ),
      []
    );
  }

  /**
   * A non-throwing projection for optional UI surfaces. Corrupt records still
   * fail closed, but their error becomes explicit state instead of an
   * unhandled asynchronous RxJS error that could destabilize the host page.
   * A later valid table emission can recover the state without remounting.
   */
  sectionsByTagState$(tagId: string) {
    return LiveData.from<TagJournalSectionListState>(
      combineLatest([
        this.isReady$,
        this.dbService.db.tagJournalSections.find$({ tagId }),
      ]).pipe(
        map(([ready, records]): TagJournalSectionListState => {
          if (!ready) return LOADING_SECTION_LIST;
          try {
            return {
              status: 'ready',
              records: normalizeRecords(
                records,
                this.workspaceService.workspace.id
              ).sort(byNewestDate),
            };
          } catch {
            return ERROR_SECTION_LIST;
          }
        }),
        catchError((_, caught$) =>
          concat(
            of(ERROR_SECTION_LIST),
            timer(1000).pipe(switchMap(() => caught$))
          )
        )
      ),
      LOADING_SECTION_LIST
    );
  }

  queryByDate(dateKey: string) {
    this.assertReady();
    return normalizeRecords(
      this.dbService.db.tagJournalSections.find({ dateKey }),
      this.workspaceService.workspace.id
    ).filter(record => record.state === 'active');
  }

  queryByDateAllStates(dateKey: string) {
    this.assertReady();
    return normalizeRecords(
      this.dbService.db.tagJournalSections.find({ dateKey }),
      this.workspaceService.workspace.id
    );
  }

  sectionsByDate$(dateKey: string) {
    return LiveData.from<TagJournalSectionRecord[]>(
      this.dbService.db.tagJournalSections
        .find$({ dateKey })
        .pipe(
          map(records =>
            normalizeRecords(
              records,
              this.workspaceService.workspace.id
            ).filter(record => record.state === 'active')
          )
        ),
      []
    );
  }

  sectionsByDateAllStates$(dateKey: string) {
    return LiveData.from<TagJournalSectionRecord[]>(
      this.dbService.db.tagJournalSections
        .find$({ dateKey })
        .pipe(
          map(records =>
            normalizeRecords(records, this.workspaceService.workspace.id)
          )
        ),
      []
    );
  }

  createOrVerify(record: TagJournalSectionRecord) {
    this.assertReady();
    normalizeRequiredRecord(record, this.workspaceService.workspace.id);
    const existing = this.get(record.sectionId);
    if (existing) {
      if (!isSameImmutableIdentity(existing, record)) {
        throw new TagJournalIdentityConflictError(record.sectionId);
      }
      return existing;
    }

    this.dbService.db.tagJournalSections.create(record);
    const created = this.get(record.sectionId);
    if (!created || !isSameImmutableIdentity(created, record)) {
      throw new TagJournalIdentityConflictError(record.sectionId);
    }
    return created;
  }

  setState(
    sectionId: string,
    state: TagJournalSectionRecord['state'],
    now: number
  ) {
    this.assertReady();
    if (!['active', 'archived', 'orphaned'].includes(state)) {
      throw new TagJournalRegistryCorruptError(sectionId, 'state is invalid');
    }
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new TagJournalRegistryCorruptError(
        sectionId,
        'timestamp is invalid'
      );
    }
    const current = this.get(sectionId);
    if (!current) return undefined;
    if (now < current.updatedAt) {
      throw new TagJournalRegistryCorruptError(
        sectionId,
        'updatedAt is not monotonic'
      );
    }
    this.dbService.db.tagJournalSections.update(sectionId, {
      state,
      updatedAt: now,
      emptySince: null,
      emptyContentVersion: null,
    });
    return this.get(sectionId);
  }

  setEmptyObservation(
    sectionId: string,
    emptySince: number,
    emptyContentVersion: string,
    now: number
  ) {
    this.assertReady();
    if (
      !Number.isSafeInteger(emptySince) ||
      emptySince < 0 ||
      typeof emptyContentVersion !== 'string' ||
      emptyContentVersion.length === 0 ||
      !Number.isSafeInteger(now) ||
      now < emptySince
    ) {
      throw new TagJournalRegistryCorruptError(
        sectionId,
        'empty observation is invalid'
      );
    }
    const current = this.get(sectionId);
    if (!current) return undefined;
    if (current.state !== 'active' || now < current.updatedAt) {
      throw new TagJournalRegistryCorruptError(
        sectionId,
        'empty observation cannot update the current state'
      );
    }
    this.dbService.db.tagJournalSections.update(sectionId, {
      emptySince,
      emptyContentVersion,
      updatedAt: now,
    });
    return this.get(sectionId);
  }

  clearEmptyObservation(sectionId: string, now: number) {
    this.assertReady();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new TagJournalRegistryCorruptError(
        sectionId,
        'timestamp is invalid'
      );
    }
    const current = this.get(sectionId);
    if (!current) return undefined;
    if (now < current.updatedAt) {
      throw new TagJournalRegistryCorruptError(
        sectionId,
        'updatedAt is not monotonic'
      );
    }
    if (
      current.emptySince === undefined &&
      current.emptyContentVersion === undefined
    ) {
      return current;
    }
    this.dbService.db.tagJournalSections.update(sectionId, {
      emptySince: null,
      emptyContentVersion: null,
      updatedAt: now,
    });
    return this.get(sectionId);
  }

  archiveTag(tagId: string, now = Date.now()) {
    const records = this.queryByTag(tagId);
    for (const record of records) {
      if (record.state === 'active') {
        this.setState(record.sectionId, 'archived', now);
      }
    }
    return records.length;
  }
}
