import { assertTagJournalDateKey } from './date';
import { TAG_JOURNAL_SCHEMA_VERSION } from './types';

function identitySeed(workspaceId: string, tagId: string, dateKey: string) {
  if (!workspaceId) throw new Error('workspaceId must not be empty');
  if (!tagId) throw new Error('tagId must not be empty');
  assertTagJournalDateKey(dateKey);
  const identity = JSON.stringify([
    TAG_JOURNAL_SCHEMA_VERSION,
    workspaceId,
    tagId,
    dateKey,
  ]);
  return Array.from(new TextEncoder().encode(identity), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

/**
 * Collision-free deterministic IDs. UTF-8 hex encoding is used instead of a
 * lossy short hash; the result is also safe as a Y.Doc guid and URL segment.
 */
export function getTagJournalSectionIdentity(
  workspaceId: string,
  tagId: string,
  dateKey: string
) {
  const seed = identitySeed(workspaceId, tagId, dateKey);
  return {
    sectionId: `tag-journal-section-v${TAG_JOURNAL_SCHEMA_VERSION}-${seed}`,
    contentDocId: `tag-journal-content-v${TAG_JOURNAL_SCHEMA_VERSION}-${seed}`,
  } as const;
}
