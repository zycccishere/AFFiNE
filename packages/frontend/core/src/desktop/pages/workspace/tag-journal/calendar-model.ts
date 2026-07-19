import {
  isValidTagJournalDateKey,
  type TagJournalSectionRecord,
} from '@affine/core/modules/tag-journal';

export type TagJournalRouteContext = Readonly<{
  tagId: string;
  selectedDate: string;
  isJournalRoute: boolean;
}>;

/**
 * Keep the optional Tag controls fail-closed until the workspace catalog has
 * hydrated and the route still resolves to a real Tag. A stale/deleted Tag
 * route must never be treated as an untitled Tag that is safe to mutate.
 */
export const shouldRenderTagJournalSidebarControls = ({
  hasRouteContext,
  tagCatalogReady,
  tagExists,
}: {
  hasRouteContext: boolean;
  tagCatalogReady: boolean;
  tagExists: boolean;
}) => hasRouteContext && tagCatalogReady && tagExists;

/**
 * Resolve the two Tag surfaces that share the Journal sidebar. Keeping this
 * strict prevents an unrelated route that merely starts with `/tag/` from
 * changing the ordinary Journal calendar.
 */
export const getTagJournalRouteContext = (
  pathname: string,
  search: string,
  today: string
): TagJournalRouteContext | undefined => {
  if (!isValidTagJournalDateKey(today)) return undefined;
  const match = /^\/tag\/([^/]+)(\/journal)?\/?$/.exec(pathname);
  if (!match) return undefined;
  let tagId: string;
  try {
    tagId = decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
  if (!tagId) return undefined;
  const isJournalRoute = !!match[2];
  const requestedDate = isJournalRoute
    ? new URLSearchParams(search).get('date')
    : null;
  return {
    tagId,
    selectedDate:
      requestedDate && isValidTagJournalDateKey(requestedDate)
        ? requestedDate
        : today,
    isJournalRoute,
  };
};

export const getTagJournalRecordByDate = (
  records: readonly TagJournalSectionRecord[]
) => {
  const result = new Map<string, TagJournalSectionRecord>();
  for (const record of records) {
    if (!isValidTagJournalDateKey(record.dateKey)) continue;
    const current = result.get(record.dateKey);
    if (!current || record.state === 'active') {
      result.set(record.dateKey, record);
    }
  }
  return result;
};

/** A route-safe link to one Beijing-date section of a Tag Journal. */
export const getTagJournalDateHref = (tagId: string, dateKey: string) =>
  `/tag/${encodeURIComponent(tagId)}/journal?date=${encodeURIComponent(dateKey)}`;

/** Active records are the only records represented as Journal items. */
export const getActiveTagJournalRecords = (
  records: readonly TagJournalSectionRecord[]
) =>
  records
    .filter(
      record =>
        record.state === 'active' && isValidTagJournalDateKey(record.dateKey)
    )
    .sort((a, b) => b.dateKey.localeCompare(a.dateKey));
