export const TAG_JOURNAL_SCHEMA_VERSION = 1 as const;
export const TAG_JOURNAL_TIMEZONE = 'Asia/Shanghai' as const;
export const TAG_JOURNAL_SYSTEM_TYPE = 'tag-journal-section' as const;

export type TagJournalSectionState = 'active' | 'archived' | 'orphaned';

/**
 * Workspace-scoped registry record. `workspaceId` is intentionally absent:
 * every Workspace ORM table is already isolated by workspace.
 */
export type TagJournalSectionRecord = Readonly<{
  version: 1;
  sectionId: string;
  tagId: string;
  dateKey: string;
  timezone: 'Asia/Shanghai';
  contentDocId: string;
  state: TagJournalSectionState;
  createdAt: number;
  updatedAt: number;
  emptySince?: number;
  emptyContentVersion?: string;
}>;

export type TagJournalContentMetadata = Readonly<{
  systemType: 'tag-journal-section';
  hidden: true;
  tagJournalSectionId: string;
  ownerTagId: string;
  journalDate: string;
}>;
