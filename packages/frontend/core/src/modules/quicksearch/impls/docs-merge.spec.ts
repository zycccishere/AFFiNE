import { describe, expect, test } from 'vitest';

import { mergeRemoteAndLocalTagJournalDocs } from './docs-merge';

describe('Cmd+K remote and Tag Journal local search merge', () => {
  const remote = { docId: 'remote-doc' };
  const tagJournal = { docId: 'tag-journal-doc' };
  const ordinaryLocal = { docId: 'ordinary-local-doc' };

  test('keeps remote results and adds only active local Tag Journal hits', () => {
    expect(
      mergeRemoteAndLocalTagJournalDocs(
        { docs: [remote], failed: false },
        [tagJournal, ordinaryLocal],
        docId => docId === tagJournal.docId
      )
    ).toEqual({ docs: [remote, tagJournal], useLocalLabel: false });
  });

  test('keeps valid remote results when the tolerant local branch is empty', () => {
    expect(
      mergeRemoteAndLocalTagJournalDocs(
        { docs: [remote], failed: false },
        [],
        () => false
      )
    ).toEqual({ docs: [remote], useLocalLabel: false });
  });

  test('uses the full local fallback only when remote failed', () => {
    expect(
      mergeRemoteAndLocalTagJournalDocs(
        { docs: [], failed: true },
        [ordinaryLocal, tagJournal],
        () => false
      )
    ).toEqual({
      docs: [ordinaryLocal, tagJournal],
      useLocalLabel: true,
    });
  });
});
