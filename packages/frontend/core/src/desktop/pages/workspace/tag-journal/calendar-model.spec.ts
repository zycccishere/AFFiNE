import type { TagJournalSectionRecord } from '@affine/core/modules/tag-journal';
import { describe, expect, test } from 'vitest';

import {
  getActiveTagJournalRecords,
  getTagJournalDateHref,
  getTagJournalRecordByDate,
  getTagJournalRouteContext,
  shouldRenderTagJournalSidebarControls,
} from './calendar-model';

const record = (
  dateKey: string,
  state: TagJournalSectionRecord['state'] = 'active'
): TagJournalSectionRecord => ({
  version: 1,
  sectionId: `section-${dateKey}`,
  tagId: 'tag',
  dateKey,
  timezone: 'Asia/Shanghai',
  contentDocId: `doc-${dateKey}`,
  state,
  createdAt: 1,
  updatedAt: 1,
});

describe('Tag Journal calendar model', () => {
  test('only exposes active section dates, newest first', () => {
    expect(
      getActiveTagJournalRecords([
        record('2026-07-15'),
        record('2026-07-17'),
        record('2026-07-16', 'archived'),
        record('2026-07-14', 'orphaned'),
      ]).map(item => item.dateKey)
    ).toEqual(['2026-07-17', '2026-07-15']);
  });

  test('encodes both Tag and Beijing date route segments', () => {
    expect(getTagJournalDateHref('tag / one', 'date / one')).toBe(
      '/tag/tag%20%2F%20one/journal?date=date%20%2F%20one'
    );
  });

  test('activates Tag mode only for the exact Tag surfaces', () => {
    expect(getTagJournalRouteContext('/tag/a', '', '2026-07-18')).toEqual({
      tagId: 'a',
      selectedDate: '2026-07-18',
      isJournalRoute: false,
    });
    expect(
      getTagJournalRouteContext(
        '/tag/tag%20one/journal',
        '?date=2026-07-17',
        '2026-07-18'
      )
    ).toEqual({
      tagId: 'tag one',
      selectedDate: '2026-07-17',
      isJournalRoute: true,
    });
    expect(
      getTagJournalRouteContext('/tag/a/journal/extra', '', '2026-07-18')
    ).toBeUndefined();
    expect(
      getTagJournalRouteContext('/tags', '', '2026-07-18')
    ).toBeUndefined();
  });

  test('falls back to today for an invalid deep-link date', () => {
    expect(
      getTagJournalRouteContext(
        '/tag/a/journal',
        '?date=not-a-date',
        '2026-07-18'
      )?.selectedDate
    ).toBe('2026-07-18');
  });

  test('prefers an active record when duplicate legacy dates exist', () => {
    const active = record('2026-07-18');
    expect(
      getTagJournalRecordByDate([
        active,
        { ...record('2026-07-18', 'archived'), sectionId: 'old' },
      ]).get('2026-07-18')
    ).toBe(active);
  });

  test('keeps sidebar controls hidden while the Tag catalog is loading', () => {
    expect(
      shouldRenderTagJournalSidebarControls({
        hasRouteContext: true,
        tagCatalogReady: false,
        tagExists: false,
      })
    ).toBe(false);
  });

  test.each(['missing', 'deleted'])(
    'keeps sidebar controls hidden for a %s Tag after catalog hydration',
    () => {
      expect(
        shouldRenderTagJournalSidebarControls({
          hasRouteContext: true,
          tagCatalogReady: true,
          tagExists: false,
        })
      ).toBe(false);
    }
  );

  test('shows sidebar controls only for a hydrated, resolved Tag route', () => {
    expect(
      shouldRenderTagJournalSidebarControls({
        hasRouteContext: true,
        tagCatalogReady: true,
        tagExists: true,
      })
    ).toBe(true);
    expect(
      shouldRenderTagJournalSidebarControls({
        hasRouteContext: false,
        tagCatalogReady: true,
        tagExists: true,
      })
    ).toBe(false);
  });
});
