import { describe, expect, test } from 'vitest';

import { getTagJournalPath, getTodaySectionStatus } from './journal-card-utils';

describe('Tag Journal card', () => {
  test('builds an encoded route focused on today', () => {
    expect(getTagJournalPath('tag / 每日', '2026-07-17')).toBe(
      '/tag/tag%20%2F%20%E6%AF%8F%E6%97%A5/journal?date=2026-07-17'
    );
  });

  test('distinguishes every persisted state for today', () => {
    expect(
      getTodaySectionStatus(
        [{ dateKey: '2026-07-17', state: 'archived' }],
        '2026-07-17'
      )
    ).toBe('archived');

    expect(
      getTodaySectionStatus(
        [{ dateKey: '2026-07-17', state: 'orphaned' }],
        '2026-07-17'
      )
    ).toBe('orphaned');

    expect(
      getTodaySectionStatus(
        [{ dateKey: '2026-07-17', state: 'active' }],
        '2026-07-17'
      )
    ).toBe('materialized');

    expect(getTodaySectionStatus([], '2026-07-17')).toBe('virtual');
  });
});
