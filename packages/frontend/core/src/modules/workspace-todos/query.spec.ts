import { describe, expect, test } from 'vitest';

import {
  filterWorkspaceTodos,
  groupWorkspaceTodosByDate,
  groupWorkspaceTodosByTag,
  sortWorkspaceTodos,
} from './query';
import type { WorkspaceTodoItem } from './types';

const item = (
  blockId: string,
  text: string,
  checked: boolean,
  docTitle: string,
  metadata: Partial<WorkspaceTodoItem> = {}
): WorkspaceTodoItem => ({
  ref: { workspaceId: 'ws', docId: 'doc', blockId },
  text,
  checked,
  docTitle,
  editable: true,
  documentTagIds: [],
  ...metadata,
});

describe('filterWorkspaceTodos', () => {
  const items = [
    item('a', 'Ship the release', false, 'Launch'),
    item('b', 'Write notes', true, 'Retrospective'),
  ];

  test('filters open, completed and all tabs', () => {
    expect(filterWorkspaceTodos(items, 'open', '')).toEqual([items[0]]);
    expect(filterWorkspaceTodos(items, 'completed', '')).toEqual([items[1]]);
    expect(filterWorkspaceTodos(items, 'all', '')).toEqual(items);
  });

  test('searches both task text and source document title', () => {
    expect(filterWorkspaceTodos(items, 'all', 'SHIP')).toEqual([items[0]]);
    expect(filterWorkspaceTodos(items, 'all', 'retro')).toEqual([items[1]]);
    expect(filterWorkspaceTodos(items, 'all', 'missing')).toEqual([]);
  });
});

describe('sortWorkspaceTodos', () => {
  test('keeps the same canonical order after per-document replacement', () => {
    const items = [
      item('done', 'Done', true, 'A document'),
      item('z', 'Zulu', false, 'Z document'),
      item('a', 'Alpha', false, 'A document'),
    ];

    expect(sortWorkspaceTodos(items).map(todo => todo.ref.blockId)).toEqual([
      'a',
      'z',
      'done',
    ]);
  });
});

describe('groupWorkspaceTodosByDate', () => {
  const now = Date.parse('2026-07-17T12:00:00+08:00');

  test('uses agenda groups and distinguishes calendar dates from exact instants', () => {
    const items = [
      item('overdue-date', 'Past date', false, 'Doc', {
        dueDate: '2026-07-16',
      }),
      item('overdue-time', 'Past time today', false, 'Doc', {
        dueAt: Date.parse('2026-07-17T11:00:00+08:00'),
      }),
      item('today', 'Later today', false, 'Doc', {
        dueAt: Date.parse('2026-07-17T13:00:00+08:00'),
      }),
      item('tomorrow', 'Tomorrow', false, 'Doc', {
        dueDate: '2026-07-18',
      }),
      item('week', 'Sunday', false, 'Doc', {
        dueDate: '2026-07-19',
      }),
      item('later', 'Next week', false, 'Doc', {
        dueDate: '2026-07-20',
      }),
      item('none', 'No deadline', false, 'Doc'),
      item('done-old', 'Done old', true, 'Doc', { completedAt: 100 }),
      item('done-new', 'Done new', true, 'Doc', { completedAt: 200 }),
    ];

    const groups = groupWorkspaceTodosByDate(items, now);

    expect(groups.map(group => group.id)).toEqual([
      'overdue',
      'today',
      'tomorrow',
      'this-week',
      'later',
      'no-date',
      'completed',
    ]);
    expect(groups[0].items.map(todo => todo.ref.blockId)).toEqual([
      'overdue-date',
      'overdue-time',
    ]);
    expect(groups.at(-1)?.items.map(todo => todo.ref.blockId)).toEqual([
      'done-new',
      'done-old',
    ]);
  });

  test('treats a calendar-only due date as due through the end of that day', () => {
    const groups = groupWorkspaceTodosByDate(
      [
        item('date', 'Calendar date', false, 'Doc', {
          dueDate: '2026-07-17',
        }),
      ],
      Date.parse('2026-07-17T23:59:59+08:00')
    );

    expect(groups[0]?.id).toBe('today');
  });

  test('treats out-of-range timestamps as absent instead of throwing', () => {
    const groups = groupWorkspaceTodosByDate(
      [
        item('open', 'Invalid due instant', false, 'Doc', {
          dueAt: Number.MAX_VALUE,
        }),
        item('done', 'Invalid completion instant', true, 'Doc', {
          completedAt: Number.MAX_VALUE,
        }),
      ],
      now
    );

    expect(groups.map(group => group.id)).toEqual(['no-date', 'completed']);
  });
});

describe('groupWorkspaceTodosByTag', () => {
  const tags = [
    { id: 'work', name: 'Work', color: 'blue' },
    { id: 'urgent', name: 'Urgent', color: 'red' },
    { id: 'project', name: 'Project', color: 'green' },
  ];

  test('projects a task into every owning document Tag group', () => {
    const tagged = item('tagged', 'Tagged', false, 'Doc', {
      documentTagIds: ['work', 'urgent'],
    });
    const untagged = item('untagged', 'Untagged', false, 'Doc');

    const groups = groupWorkspaceTodosByTag([tagged, untagged], tags);

    expect(groups.map(group => group.label)).toEqual([
      'Work',
      'Urgent',
      'Uncategorized Documents',
    ]);
    expect(groups[0].items[0].ref).toBe(tagged.ref);
    expect(groups[1].items[0].ref).toBe(tagged.ref);
  });

  test('groups by owning document tags', () => {
    const tagged = item('tagged', 'Tagged', false, 'Doc', {
      documentTagIds: ['project'],
    });
    const uncategorized = item('none', 'None', false, 'Doc');

    const groups = groupWorkspaceTodosByTag([tagged, uncategorized], tags);

    expect(groups.map(group => group.label)).toEqual([
      'Project',
      'Uncategorized Documents',
    ]);
    expect(groups[0].items).toEqual([tagged]);
  });

  test('keeps each deleted tag reference visible as an independent group', () => {
    const missing = item('missing', 'Missing', false, 'Doc', {
      documentTagIds: ['deleted-a', 'deleted-b'],
    });

    const groups = groupWorkspaceTodosByTag([missing], tags);

    expect(groups).toHaveLength(2);
    expect(groups.map(group => group.label)).toEqual([
      'Missing tag · deleted-a',
      'Missing tag · deleted-b',
    ]);
    expect(groups[0].items).toEqual([missing]);
    expect(groups[0].id).not.toBe(groups[1].id);
  });

  test('follows the persisted Tag order instead of item or label order', () => {
    const tagged = item('tagged', 'Tagged', false, 'Doc', {
      // The document order deliberately differs from the Tag list order.
      documentTagIds: ['urgent', 'work'],
    });

    expect(
      groupWorkspaceTodosByTag([tagged], tags).map(group => group.label)
    ).toEqual(['Work', 'Urgent']);

    expect(
      groupWorkspaceTodosByTag([tagged], [tags[1], tags[0], tags[2]]).map(
        group => group.label
      )
    ).toEqual(['Urgent', 'Work']);
  });

  test('keeps fallbacks last and handles duplicate metadata consistently', () => {
    const mixed = item('mixed', 'Mixed', false, 'Doc', {
      documentTagIds: ['urgent', 'deleted-b', 'deleted-a', 'urgent'],
    });
    const untagged = item('untagged', 'Untagged', false, 'Doc');

    const groups = groupWorkspaceTodosByTag(
      [mixed, untagged],
      [tags[1], { ...tags[1], name: 'Duplicate urgent' }, tags[0]]
    );

    expect(groups.map(group => group.label)).toEqual([
      'Urgent',
      'Missing tag · deleted-a',
      'Missing tag · deleted-b',
      'Uncategorized Documents',
    ]);
    expect(groups[0].items).toEqual([mixed]);
  });
});
