import { TAG_JOURNAL_TIMEZONE } from './types';

const DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export class InvalidTagJournalDateError extends Error {
  constructor(readonly dateKey: string) {
    super(`Invalid Asia/Shanghai journal date key: ${dateKey}`);
    this.name = 'InvalidTagJournalDateError';
  }
}

export function isValidTagJournalDateKey(dateKey: string): boolean {
  const match = DATE_KEY_PATTERN.exec(dateKey);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }

  // Use an ISO instant so years below 100 are not remapped to 19xx by
  // Date.UTC's legacy two-digit-year behaviour.
  const parsed = new Date(`${dateKey}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() + 1 === month &&
    parsed.getUTCDate() === day
  );
}

export function assertTagJournalDateKey(dateKey: string): void {
  if (!isValidTagJournalDateKey(dateKey)) {
    throw new InvalidTagJournalDateError(dateKey);
  }
}

const shanghaiDateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: TAG_JOURNAL_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Convert an absolute instant to its Asia/Shanghai calendar date. */
export function getShanghaiDateKey(instant: Date | number = Date.now()) {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(date.getTime())) {
    throw new InvalidTagJournalDateError(String(instant));
  }
  const parts = Object.fromEntries(
    shanghaiDateFormatter
      .formatToParts(date)
      .filter(part => part.type !== 'literal')
      .map(part => [part.type, part.value])
  );
  const dateKey = `${parts.year}-${parts.month}-${parts.day}`;
  assertTagJournalDateKey(dateKey);
  return dateKey;
}
