import { Button } from '@affine/component';
import type { Tag } from '@affine/core/modules/tag';
import { TagJournalSectionService } from '@affine/core/modules/tag-journal';
import { WorkbenchService } from '@affine/core/modules/workbench';
import { ArrowRightBigIcon, JournalIcon } from '@blocksuite/icons/rc';
import { useLiveData, useService } from '@toeverything/infra';
import { useCallback, useId, useMemo } from 'react';
import { ErrorBoundary } from 'react-error-boundary';

import { useShanghaiToday } from '../tag-journal/use-shanghai-today';
import * as styles from './journal-card.css';
import { getTagJournalPath, getTodaySectionStatus } from './journal-card-utils';

type JournalCardStatus =
  | 'loading'
  | 'materialized'
  | 'archived'
  | 'orphaned'
  | 'virtual'
  | 'error';

const statusLabel = (status: JournalCardStatus) => {
  switch (status) {
    case 'loading':
      return 'Loading Journal…';
    case 'materialized':
      return "Today's section is ready";
    case 'archived':
      return "Restore today's section";
    case 'orphaned':
      return 'Today needs recovery';
    case 'virtual':
      return 'Ready to start today';
    case 'error':
      return 'Journal status unavailable';
  }
};

export const TagJournalCardView = ({
  status,
  today,
  onOpen,
}: {
  status: JournalCardStatus;
  today: string;
  onOpen: () => void;
}) => {
  const titleId = useId();
  const loading = status === 'loading';

  return (
    <section
      className={styles.card}
      aria-labelledby={titleId}
      aria-busy={loading}
      data-status={status}
      onClick={event => {
        if (
          event.target instanceof Element &&
          event.target.closest('button, a, input, select, textarea')
        ) {
          return;
        }
        onOpen();
      }}
    >
      <div className={styles.icon} aria-hidden="true">
        <JournalIcon />
      </div>
      <div className={styles.content}>
        <div className={styles.titleRow}>
          <h2 id={titleId} className={styles.title}>
            Tag Journal
          </h2>
          <span className={styles.status} data-state={status}>
            {statusLabel(status)}
          </span>
        </div>
        <p className={styles.description}>
          Keep a daily section for this tag. The same section also appears in
          your daily Journal, so you can write from either place.
        </p>
        <div className={styles.date}>
          <strong className={styles.dateToday}>Today</strong>
          <span>{today}</span>
          <span className={styles.dateTimezone}>Beijing time</span>
        </div>
      </div>
      <Button
        className={styles.openButton}
        variant="primary"
        suffix={<ArrowRightBigIcon />}
        onClick={onOpen}
      >
        Open Journal
      </Button>
    </section>
  );
};

const TagJournalCardContent = ({ tag }: { tag: Tag }) => {
  const service = useService(TagJournalSectionService);
  const workbench = useService(WorkbenchService).workbench;
  const sectionState$ = useMemo(
    () => service.sectionsByTagState$(tag.id),
    [service, tag.id]
  );
  const sectionState = useLiveData(sectionState$);
  const today = useShanghaiToday();
  const status =
    sectionState.status === 'ready'
      ? getTodaySectionStatus(sectionState.records, today)
      : sectionState.status;
  const journalPath = getTagJournalPath(tag.id, today);

  const openJournal = useCallback(() => {
    workbench.open(journalPath, { at: 'active' });
  }, [journalPath, workbench]);

  return (
    <TagJournalCardView status={status} today={today} onOpen={openJournal} />
  );
};

const TagJournalCardFallback = ({ tag }: { tag: Tag }) => {
  const workbench = useService(WorkbenchService).workbench;
  const today = useShanghaiToday();
  const journalPath = getTagJournalPath(tag.id, today);
  const openJournal = useCallback(() => {
    workbench.open(journalPath, { at: 'active' });
  }, [journalPath, workbench]);

  return (
    <TagJournalCardView status="error" today={today} onOpen={openJournal} />
  );
};

export const TagJournalCard = ({ tag }: { tag: Tag }) => {
  return (
    <ErrorBoundary
      fallback={<TagJournalCardFallback tag={tag} />}
      resetKeys={[tag.id]}
    >
      <TagJournalCardContent tag={tag} />
    </ErrorBoundary>
  );
};
