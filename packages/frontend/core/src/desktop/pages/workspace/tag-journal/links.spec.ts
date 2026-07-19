import { describe, expect, test } from 'vitest';

import { getDailyJournalHref } from './links';

describe('getDailyJournalHref', () => {
  test('links to the daily Journal for the requested date', () => {
    expect(getDailyJournalHref('2026-07-17')).toBe('/journals?date=2026-07-17');
  });

  test('encodes the date query value', () => {
    expect(getDailyJournalHref('date with / separators')).toBe(
      '/journals?date=date%20with%20%2F%20separators'
    );
  });
});
