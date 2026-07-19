import type {
  TagJournalSectionListState,
  TagJournalSectionRecord,
} from '@affine/core/modules/tag-journal';
import { describe, expect, test } from 'vitest';

import {
  advanceConfirmedActiveTagJournalRecords,
  type ConfirmedActiveTagJournalRecords,
  getActiveTagJournalRecordsForRender,
} from './active-records-state';

function makeRecord(
  tagId: string,
  dateKey: string,
  state: TagJournalSectionRecord['state'] = 'active'
): TagJournalSectionRecord {
  return {
    version: 1,
    sectionId: `${tagId}:${dateKey}`,
    tagId,
    dateKey,
    timezone: 'Asia/Shanghai',
    contentDocId: `content:${tagId}:${dateKey}`,
    state,
    createdAt: 1,
    updatedAt: 1,
  };
}

const loading: TagJournalSectionListState = {
  status: 'loading',
  records: [],
};
const error: TagJournalSectionListState = {
  status: 'error',
  records: [],
};

function ready(records: TagJournalSectionRecord[]): TagJournalSectionListState {
  return { status: 'ready', records };
}

function commit(
  state: TagJournalSectionListState | undefined,
  tagId: string | undefined,
  confirmed: ConfirmedActiveTagJournalRecords | undefined
) {
  const rendered = getActiveTagJournalRecordsForRender(state, tagId, confirmed);
  return {
    rendered,
    confirmed: advanceConfirmedActiveTagJournalRecords(state, tagId, confirmed),
  };
}

describe('Tag Journal active record continuity', () => {
  test('preserves mounted active dates through ready-loading-ready', () => {
    const first = makeRecord('tag-a', '2026-07-17');
    const next = makeRecord('tag-a', '2026-07-18');
    const archived = makeRecord('tag-a', '2026-07-16', 'archived');
    let confirmed: ConfirmedActiveTagJournalRecords | undefined;

    let result = commit(ready([first, archived]), 'tag-a', confirmed);
    expect(result.rendered).toEqual([first]);
    confirmed = result.confirmed;

    result = commit(loading, 'tag-a', confirmed);
    expect(result.rendered).toEqual([first]);
    confirmed = result.confirmed;

    result = commit(ready([next]), 'tag-a', confirmed);
    expect(result.rendered).toEqual([next]);
  });

  test('ready-empty is authoritative and a later loading pulse stays empty', () => {
    const record = makeRecord('tag-a', '2026-07-17');
    let confirmed = commit(ready([record]), 'tag-a', undefined).confirmed;

    const empty = commit(ready([]), 'tag-a', confirmed);
    expect(empty.rendered).toEqual([]);
    confirmed = empty.confirmed;

    expect(commit(loading, 'tag-a', confirmed).rendered).toEqual([]);
  });

  test('error revokes the cache instead of masking an authoritative failure', () => {
    const record = makeRecord('tag-a', '2026-07-17');
    let confirmed = commit(ready([record]), 'tag-a', undefined).confirmed;

    const failed = commit(error, 'tag-a', confirmed);
    expect(failed.rendered).toEqual([]);
    expect(failed.confirmed).toBeUndefined();
    confirmed = failed.confirmed;

    expect(commit(loading, 'tag-a', confirmed).rendered).toEqual([]);
  });

  test('never reuses or accepts records across tag identities', () => {
    const recordA = makeRecord('tag-a', '2026-07-17');
    const recordB = makeRecord('tag-b', '2026-07-18');
    const confirmedA = commit(ready([recordA]), 'tag-a', undefined).confirmed;

    const switching = commit(loading, 'tag-b', confirmedA);
    expect(switching.rendered).toEqual([]);
    expect(switching.confirmed).toBeUndefined();

    // A stale ready emission from tag A is also rejected while tag B is the
    // active route.
    const staleReady = commit(ready([recordA]), 'tag-b', confirmedA);
    expect(staleReady.rendered).toEqual([]);
    expect(staleReady.confirmed?.records).toEqual([]);

    expect(
      commit(ready([recordB]), 'tag-b', staleReady.confirmed).rendered
    ).toEqual([recordB]);
  });
});
