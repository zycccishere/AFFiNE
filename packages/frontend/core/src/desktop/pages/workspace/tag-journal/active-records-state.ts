import type {
  TagJournalSectionListState,
  TagJournalSectionRecord,
} from '@affine/core/modules/tag-journal';

export type ConfirmedActiveTagJournalRecords = Readonly<{
  tagId: string;
  records: readonly TagJournalSectionRecord[];
}>;

const EMPTY_ACTIVE_RECORDS: readonly TagJournalSectionRecord[] = [];

function activeRecordsForTag(
  state: Extract<TagJournalSectionListState, { status: 'ready' }>,
  tagId: string
) {
  // Checking the identity here also prevents a stale `useLiveData` value from
  // the previous tag being rendered during an observable switch.
  return state.records.filter(
    record => record.tagId === tagId && record.state === 'active'
  );
}

/**
 * Keep the last authoritative list only across a transport loading pulse for
 * the same tag. Ready-empty and error are authoritative revocations, while a
 * tag switch must never inherit records from the previous route.
 */
export function getActiveTagJournalRecordsForRender(
  state: TagJournalSectionListState | undefined,
  tagId: string | undefined,
  confirmed: ConfirmedActiveTagJournalRecords | undefined
): readonly TagJournalSectionRecord[] {
  if (!state || !tagId) return EMPTY_ACTIVE_RECORDS;
  if (state.status === 'ready') return activeRecordsForTag(state, tagId);
  if (state.status === 'loading' && confirmed?.tagId === tagId) {
    return confirmed.records;
  }
  return EMPTY_ACTIVE_RECORDS;
}

/** Advance the cache after a committed render. */
export function advanceConfirmedActiveTagJournalRecords(
  state: TagJournalSectionListState | undefined,
  tagId: string | undefined,
  confirmed: ConfirmedActiveTagJournalRecords | undefined
): ConfirmedActiveTagJournalRecords | undefined {
  if (!state || !tagId || state.status === 'error') return undefined;
  if (state.status === 'loading') {
    return confirmed?.tagId === tagId ? confirmed : undefined;
  }
  return {
    tagId,
    records: activeRecordsForTag(state, tagId),
  };
}
