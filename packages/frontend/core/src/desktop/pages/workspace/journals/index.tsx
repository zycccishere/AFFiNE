import {
  Button,
  WeekDatePicker,
  type WeekDatePickerHandle,
} from '@affine/component';
import { BlocksuiteEditorJournalDocTitleUI } from '@affine/core/blocksuite/block-suite-editor/journal-doc-title';
import { JournalService } from '@affine/core/modules/journal';
import {
  getShanghaiDateKey,
  isValidTagJournalDateKey,
} from '@affine/core/modules/tag-journal';
import {
  ViewBody,
  ViewHeader,
  ViewIcon,
  ViewService,
  ViewTitle,
  WorkbenchService,
} from '@affine/core/modules/workbench';
import { useI18n } from '@affine/i18n';
import { TodayIcon } from '@blocksuite/icons/rc';
import { useLiveData, useService } from '@toeverything/infra';
import type { Location } from 'history';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

import { AllDocSidebarTabs } from '../layouts/all-doc-sidebar-tabs';
import { DailyJournalTagSectionsPanel } from '../tag-journal/sections-panel';
import { useShanghaiToday } from '../tag-journal/use-shanghai-today';
import * as styles from './index.css';

export function getDateFromUrl(location: Location) {
  const searchParams = new URLSearchParams(location.search);
  const requestedDate = searchParams.get('date');
  return requestedDate && isValidTagJournalDateKey(requestedDate)
    ? requestedDate
    : getShanghaiDateKey();
}

export const JournalPlaceholder = ({ dateString }: { dateString: string }) => {
  const t = useI18n();
  const [redirecting, setRedirecting] = useState(false);
  const workbench = useService(WorkbenchService).workbench;
  const journalService = useService(JournalService);

  const createJournal = useCallback(() => {
    if (redirecting) return;
    setRedirecting(true);
    const doc = journalService.ensureJournalByDate(dateString);
    workbench.openDoc(doc.id, {
      replaceHistory: true,
      at: 'active',
    });
  }, [dateString, journalService, redirecting, workbench]);

  return (
    <div
      className={`affine-page-viewport ${styles.body}`}
      data-mobile={BUILD_CONFIG.isMobileEdition}
      data-journal-placeholder-viewport
    >
      <div className={styles.content}>
        <BlocksuiteEditorJournalDocTitleUI
          date={dateString}
          overrideClassName={styles.docTitleContainer}
        />
        <div className={styles.placeholder}>
          <div className={styles.placeholderIcon}>
            <TodayIcon />
          </div>
          <div className={styles.placeholderText}>
            {t['com.affine.journal.placeholder.title']()}
          </div>
          <Button
            variant="primary"
            onClick={createJournal}
            data-testid="confirm-create-journal-button"
          >
            {t['com.affine.journal.placeholder.create']()}
          </Button>
        </div>
      </div>
      <DailyJournalTagSectionsPanel dateKey={dateString} />
    </div>
  );
};

const weekStyle = { maxWidth: 800, width: '100%' };
// this route page acts as a redirector to today's journal
export const JournalsPageWithConfirmation = () => {
  const handleRef = useRef<WeekDatePickerHandle>(null);

  const t = useI18n();
  const journalService = useService(JournalService);
  const workbench = useService(WorkbenchService).workbench;
  const view = useService(ViewService).view;
  const location = useLiveData(view.location$);
  const dateString = getDateFromUrl(location);
  const todayString = useShanghaiToday();
  const isToday = dateString === todayString;

  const [ready, setReady] = useState(false);

  const openJournal = useCallback(
    (date: string) => {
      workbench.open(`/journals?date=${date}`, { at: 'active' });
    },
    [workbench]
  );

  useLayoutEffect(() => {
    // only handle current route
    if (!location.pathname.startsWith('/journals')) return;

    // check if the journal is created
    const docs = journalService.journalsByDate$(dateString).value;
    if (docs.length === 0) {
      setReady(true);
      return;
    }

    // if created, redirect to the journal
    const journal = docs[0];
    workbench.openDoc(journal.id, { replaceHistory: true, at: 'active' });
  }, [dateString, journalService, location.pathname, view, workbench]);

  if (!ready) return null;

  return (
    <>
      <ViewTitle title="" />
      <ViewIcon icon="journal" />
      <ViewHeader>
        <div className={styles.header}>
          <WeekDatePicker
            data-testid="journal-week-picker"
            handleRef={handleRef}
            style={weekStyle}
            value={dateString}
            onChange={openJournal}
          />

          {!isToday ? (
            <Button
              className={styles.todayButton}
              onClick={() => openJournal(todayString)}
            >
              {t['com.affine.today']()}
            </Button>
          ) : null}
        </div>
      </ViewHeader>
      <ViewBody>
        <JournalPlaceholder dateString={dateString} />
      </ViewBody>
      <AllDocSidebarTabs />
    </>
  );
};

export const Component = () => {
  return <JournalsPageWithConfirmation />;
};
