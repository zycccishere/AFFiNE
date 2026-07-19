import { describe, expect, test } from 'vitest';

import {
  getTagJournalDateAnchorId,
  getVisibleTagJournalDates,
} from './date-list';

describe('Tag Journal date list', () => {
  test('puts an explicitly selected date first even beyond the first page', () => {
    const dates = Array.from(
      { length: 30 },
      (_, index) => `2026-06-${String(30 - index).padStart(2, '0')}`
    );

    const visible = getVisibleTagJournalDates(dates, 20, '2026-06-01');

    expect(visible[0]).toBe('2026-06-01');
    expect(visible.slice(1)).toEqual(dates.slice(0, 20));
  });

  test('builds a stable date-section anchor', () => {
    expect(getTagJournalDateAnchorId('2026-07-17')).toBe(
      'tag-journal-date-2026-07-17'
    );
  });
});
