import { Button } from '@affine/component';
import { GlobalContextService } from '@affine/core/modules/global-context';
import { TagService } from '@affine/core/modules/tag';
import {
  isValidTagJournalDateKey,
  TagJournalSectionService,
} from '@affine/core/modules/tag-journal';
import {
  useIsActiveView,
  ViewBody,
  ViewHeader,
  ViewIcon,
  ViewTitle,
  WorkbenchLink,
} from '@affine/core/modules/workbench';
import { useLiveData, useService } from '@toeverything/infra';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';

import { PageNotFound } from '../../404';
import { AllDocSidebarTabs } from '../layouts/all-doc-sidebar-tabs';
import {
  advanceConfirmedActiveTagJournalRecords,
  type ConfirmedActiveTagJournalRecords,
  getActiveTagJournalRecordsForRender,
} from './active-records-state';
import { getVisibleTagJournalDates } from './date-list';
import { TagJournalDateSection } from './sections-panel';
import * as styles from './styles.css';
import { useTagJournalAIChatBridge } from './use-ai-chat-bridge';
import { useShanghaiToday } from './use-shanghai-today';

const PAGE_SIZE = 20;
const TagJournalPage = ({ tagId }: { tagId?: string }) => {
  const tagList = useService(TagService).tagList;
  const service = useService(TagJournalSectionService);
  const globalContext = useService(GlobalContextService).globalContext;
  const isActiveView = useIsActiveView();
  const tag$ = useMemo(() => tagList.tagByTagId$(tagId), [tagId, tagList]);
  const tag = useLiveData(tag$);
  const tagName = useLiveData(tag?.value$);
  const allRecordsState$ = useMemo(
    () => (tagId ? service.sectionsByTagState$(tagId) : undefined),
    [service, tagId]
  );
  const allRecordsState = useLiveData(allRecordsState$);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [searchParams] = useSearchParams();
  const today = useShanghaiToday();
  useTagJournalAIChatBridge();
  const requestedDate = searchParams.get('date');
  const requestedBlockId = searchParams.get('blockId') || undefined;
  const selectedDate =
    requestedDate && isValidTagJournalDateKey(requestedDate)
      ? requestedDate
      : undefined;
  const confirmedActiveRecordsRef = useRef<
    ConfirmedActiveTagJournalRecords | undefined
  >(undefined);
  const activeRecords = useMemo(
    () =>
      getActiveTagJournalRecordsForRender(
        allRecordsState,
        tagId,
        confirmedActiveRecordsRef.current
      ),
    [allRecordsState, tagId]
  );
  useLayoutEffect(() => {
    confirmedActiveRecordsRef.current = advanceConfirmedActiveTagJournalRecords(
      allRecordsState,
      tagId,
      confirmedActiveRecordsRef.current
    );
  }, [allRecordsState, tagId]);
  useEffect(() => {
    if (!isActiveView || !tag) return;
    globalContext.tagId.set(tag.id);
    globalContext.isTag.set(true);
    return () => {
      globalContext.tagId.set(null);
      globalContext.isTag.set(false);
    };
  }, [globalContext, isActiveView, tag]);

  const dates = useMemo(() => {
    const values = new Set<string>([today]);
    if (selectedDate) values.add(selectedDate);
    for (const record of activeRecords) {
      values.add(record.dateKey);
    }
    return Array.from(values).sort((a, b) => b.localeCompare(a));
  }, [activeRecords, selectedDate, today]);

  if (!tag || !tagId) return <PageNotFound />;

  const visibleDates = getVisibleTagJournalDates(dates, limit, selectedDate);
  const visibleDateSet = new Set(visibleDates);
  const hasMoreDates = dates.some(date => !visibleDateSet.has(date));

  return (
    <>
      <ViewTitle title={`${tagName || 'Untitled tag'} Journal`} />
      <ViewIcon icon="tag" />
      <ViewHeader>
        <div className={styles.viewHeader}>
          <WorkbenchLink to={`/tag/${encodeURIComponent(tagId)}`}>
            ← Tag pages
          </WorkbenchLink>
          <strong>#{tagName || 'Untitled tag'} Journal</strong>
        </div>
      </ViewHeader>
      <ViewBody>
        <div
          className={`affine-page-viewport ${styles.tagJournalPage}`}
          data-tag-journal-viewport
        >
          <div className={styles.pageHeading}>
            <h1 className={styles.pageTitle}>#{tagName || 'Untitled tag'}</h1>
            <div className={styles.pageSubtitle}>
              One shared section per Beijing date. Use the Calendar sidebar to
              browse, create, archive, or restore a day.
            </div>
          </div>
          <main className={styles.journalMain}>
            {visibleDates.map(dateKey => (
              <TagJournalDateSection
                key={dateKey}
                tag={tag}
                dateKey={dateKey}
                initiallyExpanded={dateKey === (selectedDate ?? today)}
                selected={dateKey === selectedDate}
                focusBlockId={
                  dateKey === selectedDate ? requestedBlockId : undefined
                }
              />
            ))}
            {hasMoreDates ? (
              <Button onClick={() => setLimit(value => value + PAGE_SIZE)}>
                Load older dates
              </Button>
            ) : null}
          </main>
        </div>
      </ViewBody>
    </>
  );
};

export const Component = () => {
  const { tagId } = useParams();
  return (
    <>
      <AllDocSidebarTabs />
      <TagJournalPage tagId={tagId} />
    </>
  );
};
