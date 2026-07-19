import type { TagJournalSectionRecord } from '@affine/core/modules/tag-journal';

type SectionStatusRecord = Pick<TagJournalSectionRecord, 'dateKey' | 'state'>;

export function getTagJournalPath(tagId: string, dateKey: string) {
  return `/tag/${encodeURIComponent(tagId)}/journal?date=${encodeURIComponent(dateKey)}`;
}

export function getTodaySectionStatus(
  records: SectionStatusRecord[],
  dateKey: string
) {
  const record = records.find(record => record.dateKey === dateKey);
  switch (record?.state) {
    case 'active':
      return 'materialized' as const;
    case 'archived':
      return 'archived' as const;
    case 'orphaned':
      return 'orphaned' as const;
    default:
      return 'virtual' as const;
  }
}
