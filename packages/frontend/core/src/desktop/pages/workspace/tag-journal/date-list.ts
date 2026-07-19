export function getVisibleTagJournalDates(
  dates: readonly string[],
  limit: number,
  selectedDate?: string
) {
  const page = dates.slice(0, limit);
  if (!selectedDate) return page;
  return [selectedDate, ...page.filter(date => date !== selectedDate)];
}

export function getTagJournalDateAnchorId(dateKey: string) {
  return `tag-journal-date-${dateKey}`;
}
