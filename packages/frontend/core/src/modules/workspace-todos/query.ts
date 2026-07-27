import type {
  WorkspaceTodoDateGroupId,
  WorkspaceTodoGroup,
  WorkspaceTodoItem,
  WorkspaceTodoTab,
  WorkspaceTodoTagMeta,
} from './types';

const WORKSPACE_TIMEZONE = 'Asia/Shanghai';

const DATE_GROUPS: readonly {
  id: WorkspaceTodoDateGroupId;
  label: string;
}[] = [
  { id: 'overdue', label: 'Overdue' },
  { id: 'today', label: 'Today' },
  { id: 'tomorrow', label: 'Tomorrow' },
  { id: 'this-week', label: 'This Week' },
  { id: 'later', label: 'Later' },
  { id: 'no-date', label: 'No Date' },
  { id: 'completed', label: 'Completed' },
];

const dateKeyFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: WORKSPACE_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const validInstant = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  !Number.isNaN(new Date(value).getTime());

const dateKeyForInstant = (instant: number | Date) => {
  const parts = dateKeyFormatter.formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find(part => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
};

const parseDateKey = (dateKey: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined;
  }
  return date;
};

const addCalendarDays = (dateKey: string, days: number) => {
  const date = parseDateKey(dateKey);
  if (!date) return dateKey;
  date.setUTCDate(date.getUTCDate() + days);
  return [
    date.getUTCFullYear().toString().padStart(4, '0'),
    (date.getUTCMonth() + 1).toString().padStart(2, '0'),
    date.getUTCDate().toString().padStart(2, '0'),
  ].join('-');
};

const endOfWeekDateKey = (today: string) => {
  const date = parseDateKey(today);
  if (!date) return today;
  const day = date.getUTCDay();
  return addCalendarDays(today, day === 0 ? 0 : 7 - day);
};

const compareItems = (a: WorkspaceTodoItem, b: WorkspaceTodoItem) => {
  const byTitle = a.docTitle.localeCompare(b.docTitle);
  return (
    byTitle ||
    a.text.localeCompare(b.text) ||
    a.ref.docId.localeCompare(b.ref.docId) ||
    a.ref.blockId.localeCompare(b.ref.blockId)
  );
};

/** Stable canonical order shared by full and incremental projections. */
export function sortWorkspaceTodos(
  items: readonly WorkspaceTodoItem[]
): WorkspaceTodoItem[] {
  return [...items].sort((a, b) => {
    if (a.checked !== b.checked) return a.checked ? 1 : -1;
    return compareItems(a, b);
  });
}

const dueSortValue = (item: WorkspaceTodoItem) => {
  if (validInstant(item.dueAt)) {
    return item.dueAt;
  }
  if (item.dueDate && parseDateKey(item.dueDate)) {
    return Date.parse(`${item.dueDate}T23:59:59.999+08:00`);
  }
  return Number.POSITIVE_INFINITY;
};

const dateGroupFor = (
  item: WorkspaceTodoItem,
  now: number,
  today: string,
  tomorrow: string,
  weekEnd: string
): WorkspaceTodoDateGroupId => {
  if (item.checked) return 'completed';

  if (validInstant(item.dueAt)) {
    if (item.dueAt < now) return 'overdue';
    const dueDate = dateKeyForInstant(item.dueAt);
    if (dueDate === today) return 'today';
    if (dueDate === tomorrow) return 'tomorrow';
    return dueDate <= weekEnd ? 'this-week' : 'later';
  }

  if (item.dueDate && parseDateKey(item.dueDate)) {
    if (item.dueDate < today) return 'overdue';
    if (item.dueDate === today) return 'today';
    if (item.dueDate === tomorrow) return 'tomorrow';
    return item.dueDate <= weekEnd ? 'this-week' : 'later';
  }

  return 'no-date';
};

export function filterWorkspaceTodos(
  items: readonly WorkspaceTodoItem[],
  tab: WorkspaceTodoTab,
  search: string
) {
  const needle = search.trim().toLocaleLowerCase();
  return items.filter(item => {
    if (tab === 'open' && item.checked) return false;
    if (tab === 'completed' && !item.checked) return false;
    if (!needle) return true;
    return `${item.text}\n${item.docTitle}`
      .toLocaleLowerCase()
      .includes(needle);
  });
}

/**
 * Builds the proposal's Agenda projection in the fixed workspace timezone.
 * Calendar dates remain strings; exact instants are only used for `dueAt`.
 */
export function groupWorkspaceTodosByDate(
  items: readonly WorkspaceTodoItem[],
  now = Date.now()
): WorkspaceTodoGroup[] {
  const today = dateKeyForInstant(now);
  const tomorrow = addCalendarDays(today, 1);
  const weekEnd = endOfWeekDateKey(today);
  const groups = new Map<WorkspaceTodoDateGroupId, WorkspaceTodoItem[]>();

  for (const item of items) {
    const groupId = dateGroupFor(item, now, today, tomorrow, weekEnd);
    const group = groups.get(groupId) ?? [];
    group.push(item);
    groups.set(groupId, group);
  }

  return DATE_GROUPS.flatMap(({ id, label }) => {
    const groupItems = groups.get(id);
    if (!groupItems?.length) return [];
    groupItems.sort((a, b) => {
      if (id === 'completed') {
        const aCompleted = validInstant(a.completedAt)
          ? a.completedAt
          : Number.NEGATIVE_INFINITY;
        const bCompleted = validInstant(b.completedAt)
          ? b.completedAt
          : Number.NEGATIVE_INFINITY;
        return bCompleted - aCompleted || compareItems(a, b);
      }
      return dueSortValue(a) - dueSortValue(b) || compareItems(a, b);
    });
    return [{ id, label, items: groupItems }];
  });
}

/**
 * Builds a multi-projection Tag view. A task with multiple tags appears once
 * in every matching group while retaining the same immutable TodoRef.
 */
export function groupWorkspaceTodosByTag(
  items: readonly WorkspaceTodoItem[],
  tags: readonly WorkspaceTodoTagMeta[]
): WorkspaceTodoGroup[] {
  const tagById = new Map<string, WorkspaceTodoTagMeta>();
  for (const tag of tags) {
    // Corrupt/legacy metadata can contain duplicate ids. Keep the first entry
    // so its position and displayed metadata follow one consistent rule.
    if (!tagById.has(tag.id)) tagById.set(tag.id, tag);
  }
  const itemsByGroup = new Map<string, WorkspaceTodoItem[]>();
  const groupMeta = new Map<string, WorkspaceTodoTagMeta>();
  const noTagId = 'fallback:uncategorized-documents';
  const noTagLabel = 'Uncategorized Documents';

  const add = (groupId: string, item: WorkspaceTodoItem) => {
    const group = itemsByGroup.get(groupId) ?? [];
    const itemId = `${item.ref.docId}:${item.ref.blockId}`;
    if (
      !group.some(
        existing => `${existing.ref.docId}:${existing.ref.blockId}` === itemId
      )
    ) {
      group.push(item);
    }
    itemsByGroup.set(groupId, group);
  };

  for (const item of items) {
    const ids = [...new Set(item.documentTagIds)];
    if (ids.length === 0) {
      add(noTagId, item);
      continue;
    }
    for (const tagId of ids) {
      const tag = tagById.get(tagId);
      if (!tag) {
        add(`missing:${tagId}`, item);
        continue;
      }
      const groupId = `tag:${tagId}`;
      groupMeta.set(groupId, tag);
      add(groupId, item);
    }
  }

  const knownGroupIds = [...tagById.values()].flatMap(tag => {
    const groupId = `tag:${tag.id}`;
    return itemsByGroup.has(groupId) ? [groupId] : [];
  });
  const fallbackGroupIds = [...itemsByGroup.keys()]
    .filter(id => id.startsWith('missing:'))
    .sort((a, b) => (a === b ? 0 : a < b ? -1 : 1));
  if (itemsByGroup.has(noTagId)) {
    fallbackGroupIds.push(noTagId);
  }

  return [...new Set([...knownGroupIds, ...fallbackGroupIds])].map(id => {
    const groupItems = itemsByGroup.get(id) ?? [];
    const tag = groupMeta.get(id);
    const label =
      id === noTagId
        ? noTagLabel
        : id.startsWith('missing:')
          ? `Missing tag · ${id.slice('missing:'.length)}`
          : tag?.name || 'Untitled tag';
    return {
      id,
      label,
      color: tag?.color,
      items: groupItems.sort(compareItems),
    };
  });
}
