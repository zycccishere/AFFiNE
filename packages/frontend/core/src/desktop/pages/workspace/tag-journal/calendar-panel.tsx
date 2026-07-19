import { Button, useConfirmModal } from '@affine/component';
import {
  type TagJournalSectionRecord,
  TagJournalSectionService,
} from '@affine/core/modules/tag-journal';
import { WorkbenchLink } from '@affine/core/modules/workbench';
import { useService } from '@toeverything/infra';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import {
  getTagJournalDateHref,
  getTagJournalRecordByDate,
} from './calendar-model';
import * as styles from './styles.css';

type PendingOperation = Readonly<{
  dateKey: string;
  kind: 'create' | 'restore' | 'recover' | 'delete';
}>;

export type TagJournalCalendarRecordsState =
  | { status: 'loading'; records: readonly [] }
  | { status: 'ready'; records: readonly TagJournalSectionRecord[] }
  | { status: 'error'; records: readonly [] };

/**
 * Compact Tag-specific controls rendered below the existing Journal
 * DatePicker. The calendar itself deliberately stays owned by
 * EditorJournalPanel so Tag pages never grow a second, competing calendar.
 */
export const TagJournalSidebarControls = ({
  tagId,
  tagName,
  tagColor,
  selectedDate,
  recordsState,
  storageReady,
}: {
  tagId: string;
  tagName: string;
  tagColor?: string;
  selectedDate: string;
  recordsState: TagJournalCalendarRecordsState;
  storageReady: boolean;
}) => {
  const service = useService(TagJournalSectionService);
  const { openConfirmModal } = useConfirmModal();
  const record = getTagJournalRecordByDate(recordsState.records).get(
    selectedDate
  );
  const mutationsReady = recordsState.status === 'ready' && storageReady;
  const recordContext = record
    ? `${record.sectionId}\u0000${record.state}\u0000${record.updatedAt}`
    : 'missing';
  const operationContextKey = `${tagId}\u0000${selectedDate}\u0000${mutationsReady ? 'ready' : 'blocked'}\u0000${recordContext}`;
  const latestContextRef = useRef(operationContextKey);
  const epochRef = useRef(0);
  const mountedRef = useRef(false);
  const pendingRef = useRef<PendingOperation | undefined>(undefined);
  const [pending, setPending] = useState<PendingOperation>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      pendingRef.current = undefined;
    };
  }, []);

  useLayoutEffect(() => {
    latestContextRef.current = operationContextKey;
  }, [operationContextKey]);

  useEffect(() => {
    epochRef.current += 1;
    pendingRef.current = undefined;
    setPending(undefined);
    setError(undefined);
  }, [operationContextKey]);

  const runMutation = useCallback(
    async (
      operation: PendingOperation,
      callback: () => Promise<unknown>,
      expectedContext: string
    ) => {
      if (
        !mutationsReady ||
        !mountedRef.current ||
        latestContextRef.current !== expectedContext ||
        pendingRef.current
      ) {
        return;
      }
      const epoch = epochRef.current;
      pendingRef.current = operation;
      setPending(operation);
      setError(undefined);
      try {
        await callback();
      } catch (error) {
        if (
          mountedRef.current &&
          epochRef.current === epoch &&
          latestContextRef.current === expectedContext
        ) {
          setError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (
          mountedRef.current &&
          epochRef.current === epoch &&
          latestContextRef.current === expectedContext &&
          pendingRef.current === operation
        ) {
          pendingRef.current = undefined;
          setPending(undefined);
        }
      }
    },
    [mutationsReady]
  );

  const createOrRestore = useCallback(() => {
    const expectedContext = operationContextKey;
    const operation: PendingOperation = {
      dateKey: selectedDate,
      kind: record?.state === 'archived' ? 'restore' : 'create',
    };
    return runMutation(
      operation,
      async () => {
        if (record?.state === 'archived') {
          const restored = await service.restoreSection(record.sectionId);
          if (!restored) throw new Error('The section is no longer available.');
        } else {
          await service.ensureSection(tagId, selectedDate);
        }
      },
      expectedContext
    );
  }, [operationContextKey, record, runMutation, selectedDate, service, tagId]);

  const archive = useCallback(
    (section: TagJournalSectionRecord, expectedContext: string) => {
      const operation: PendingOperation = {
        dateKey: section.dateKey,
        kind: 'delete',
      };
      return runMutation(
        operation,
        () => service.archiveSection(section.sectionId),
        expectedContext
      );
    },
    [runMutation, service]
  );

  const recover = useCallback(() => {
    if (record?.state !== 'orphaned') return;
    const expectedContext = operationContextKey;
    const expectedRecord = record;
    const operation: PendingOperation = {
      dateKey: selectedDate,
      kind: 'recover',
    };
    return runMutation(
      operation,
      async () => {
        const recovered = await service.reconcileOrphanedSection(
          expectedRecord.sectionId
        );
        if (!recovered) {
          throw new Error('The section is no longer available.');
        }
      },
      expectedContext
    );
  }, [operationContextKey, record, runMutation, selectedDate, service]);

  const confirmArchive = useCallback(() => {
    if (!mutationsReady || record?.state !== 'active') return;
    const expectedContext = operationContextKey;
    const expectedRecord = record;
    openConfirmModal({
      title: `Delete ${selectedDate} from #${tagName}?`,
      description:
        'The section will be archived, not destroyed. You can restore it from this calendar later.',
      confirmText: 'Delete section',
      confirmButtonOptions: { variant: 'error' },
      onConfirm: async () => {
        if (latestContextRef.current !== expectedContext) return;
        await archive(expectedRecord, expectedContext);
      },
    });
  }, [
    archive,
    mutationsReady,
    openConfirmModal,
    operationContextKey,
    record,
    selectedDate,
    tagName,
  ]);

  const status =
    recordsState.status === 'loading'
      ? 'Loading section status…'
      : recordsState.status === 'error'
        ? 'Section status unavailable'
        : !storageReady
          ? 'Verifying workspace storage…'
          : record?.state === 'active'
            ? 'Section exists'
            : record?.state === 'archived'
              ? 'Section is archived'
              : record?.state === 'orphaned'
                ? 'Section needs recovery'
                : 'No section yet';

  return (
    <div
      className={styles.sidebarTagJournal}
      data-testid="tag-journal-sidebar-controls"
    >
      <div className={styles.sidebarTagJournalSummary}>
        <span
          className={styles.sidebarTagDot}
          style={tagColor ? { backgroundColor: tagColor } : undefined}
          aria-hidden="true"
        />
        <div className={styles.sidebarTagJournalText}>
          <strong className={styles.sidebarTagJournalName}>
            #{tagName || 'Untitled tag'}
          </strong>
          <span className={styles.sidebarTagJournalDate}>{selectedDate}</span>
          <span className={styles.sidebarTagJournalStatus}>{status}</span>
        </div>
      </div>
      <div className={styles.sidebarTagJournalActions}>
        {recordsState.status !== 'ready' || !storageReady ? (
          <Button disabled>Unavailable</Button>
        ) : record?.state === 'active' ? (
          <>
            <WorkbenchLink
              className={styles.sidebarTagJournalOpen}
              to={getTagJournalDateHref(tagId, selectedDate)}
            >
              Open
            </WorkbenchLink>
            <Button
              variant="plain"
              disabled={!!pending}
              onClick={confirmArchive}
            >
              {pending?.kind === 'delete' ? 'Deleting…' : 'Delete'}
            </Button>
          </>
        ) : record?.state === 'orphaned' ? (
          <Button
            variant="primary"
            disabled={!!pending}
            onClick={() => void recover()}
          >
            {pending?.kind === 'recover' ? 'Recovering…' : 'Recover'}
          </Button>
        ) : (
          <Button
            variant="primary"
            disabled={!!pending}
            onClick={() => void createOrRestore()}
          >
            {pending
              ? pending.kind === 'restore'
                ? 'Restoring…'
                : 'Creating…'
              : record?.state === 'archived'
                ? 'Restore'
                : 'Create'}
          </Button>
        )}
      </div>
      {error ? (
        <div className={styles.sidebarTagJournalError} role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
};
