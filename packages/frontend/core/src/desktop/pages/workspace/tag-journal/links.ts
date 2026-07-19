export const getDailyJournalHref = (dateKey: string) =>
  `/journals?date=${encodeURIComponent(dateKey)}`;
