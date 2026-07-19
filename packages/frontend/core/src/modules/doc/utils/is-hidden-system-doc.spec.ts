import { describe, expect, test } from 'vitest';

import { isHiddenSystemDocProperties } from './is-hidden-system-doc';

describe('isHiddenSystemDocProperties', () => {
  test.each([
    { hidden: true },
    { hidden: 'true' },
    { systemType: 'tag-journal-section' },
  ])('recognizes application-owned hidden metadata: %j', properties => {
    expect(isHiddenSystemDocProperties(properties)).toBe(true);
  });

  test.each([{}, { hidden: false }, { hidden: 'false' }, { systemType: '' }])(
    'keeps ordinary documents visible: %j',
    properties => {
      expect(isHiddenSystemDocProperties(properties)).toBe(false);
    }
  );
});
