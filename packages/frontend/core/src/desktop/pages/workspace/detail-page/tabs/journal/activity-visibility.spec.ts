import { describe, expect, test } from 'vitest';

import { shouldIncludeJournalActivityDoc } from './activity-visibility';

describe('journal calendar activity visibility', () => {
  test('keeps ordinary user documents', () => {
    expect(
      shouldIncludeJournalActivityDoc({
        trash: false,
        properties: { id: 'ordinary-doc' },
      })
    ).toBe(true);
  });

  test.each([
    { trash: true, properties: { id: 'trashed-doc' } },
    {
      trash: false,
      properties: {
        id: 'tag-journal-content',
        hidden: true,
        systemType: 'tag-journal-section',
      },
    },
  ])('excludes trash and hidden system documents', input => {
    expect(shouldIncludeJournalActivityDoc(input)).toBe(false);
  });
});
