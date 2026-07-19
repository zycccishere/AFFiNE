import type { Tag } from '@affine/core/modules/tag';
import { TagService } from '@affine/core/modules/tag';
import { WorkbenchLink } from '@affine/core/modules/workbench';
import type { EditorHost } from '@blocksuite/affine/std';
import { useLiveData, useService } from '@toeverything/infra';
import { useLayoutEffect, useRef } from 'react';

import { getTagJournalDateAnchorId } from './date-list';
import { getDailyJournalHref } from './links';
import { TagJournalSectionShell } from './section-shell';
import * as styles from './styles.css';
import { useTagJournalAIChatBridge } from './use-ai-chat-bridge';

export const DailyJournalTagSectionsPanel = ({
  dateKey,
  chatTargetHost,
}: {
  dateKey: string;
  chatTargetHost?: EditorHost | null;
}) => {
  const tags = useLiveData(useService(TagService).tagList.tags$);
  useTagJournalAIChatBridge(chatTargetHost);

  if (!tags.length) return null;

  return (
    <div className={styles.dailyPanel} data-date-key={dateKey}>
      {tags.map(tag => (
        <TagJournalSectionShell
          key={tag.id}
          tag={tag}
          dateKey={dateKey}
          initiallyExpanded={false}
          showJournalLink
        />
      ))}
    </div>
  );
};

export const TagJournalDateSection = ({
  tag,
  dateKey,
  initiallyExpanded,
  selected = false,
  focusBlockId,
}: {
  tag: Tag;
  dateKey: string;
  initiallyExpanded: boolean;
  selected?: boolean;
  focusBlockId?: string;
}) => {
  const articleRef = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    if (!selected) return;
    articleRef.current?.scrollIntoView({ block: 'start', behavior: 'auto' });
  }, [dateKey, selected]);

  return (
    <article
      ref={articleRef}
      id={getTagJournalDateAnchorId(dateKey)}
      className={styles.dateSection}
      data-date={dateKey}
    >
      <div className={styles.dateHeadingRow}>
        <div className={styles.dateHeading}>{dateKey}</div>
        <WorkbenchLink
          className={styles.dailyJournalLink}
          to={getDailyJournalHref(dateKey)}
          aria-label={`Back to Daily Journal for ${dateKey}`}
        >
          ← Back to Daily Journal
        </WorkbenchLink>
      </div>
      <TagJournalSectionShell
        tag={tag}
        dateKey={dateKey}
        initiallyExpanded={initiallyExpanded}
        expandVirtualInitially={initiallyExpanded}
        focusBlockId={focusBlockId}
      />
    </article>
  );
};
