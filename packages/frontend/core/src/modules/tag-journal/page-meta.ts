import type { Doc as YDoc } from 'yjs';
import { Array as YArray, Map as YMap } from 'yjs';

import { TagJournalContentConflictError } from './errors';
import { TAG_JOURNAL_SCHEMA_VERSION } from './types';

const CONTENT_DOC_PREFIX = `tag-journal-content-v${TAG_JOURNAL_SCHEMA_VERSION}-`;
const CONTENT_DOC_PATTERN = new RegExp(`^${CONTENT_DOC_PREFIX}[0-9a-f]+$`);

export function getPageMetaEntries(rootYDoc: YDoc, docId: string) {
  const pages = rootYDoc.getMap('meta').get('pages');
  if (!(pages instanceof YArray)) {
    throw new TagJournalContentConflictError(
      docId,
      'workspace page metadata is unavailable'
    );
  }
  return {
    pages,
    entries: pages
      .toArray()
      .map((page, index) => ({ page, index }))
      .filter(
        (entry): entry is { page: YMap<unknown>; index: number } =>
          entry.page instanceof YMap && entry.page.get('id') === docId
      ),
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Resolve the only duplicate this feature is allowed to mutate: concurrent
 * page-meta rows for one exact deterministic tag-journal content document.
 * The canonical row is selected deterministically on every client.
 */
export function reconcileTagJournalPageMeta(rootYDoc: YDoc, docId: string) {
  if (!CONTENT_DOC_PATTERN.test(docId)) {
    throw new TagJournalContentConflictError(
      docId,
      'refusing to reconcile a non tag-journal document'
    );
  }
  const { pages, entries } = getPageMetaEntries(rootYDoc, docId);
  if (entries.length <= 1) return entries.length;

  const ranked = entries
    .map(entry => ({
      ...entry,
      json: entry.page.toJSON() as Record<string, unknown>,
    }))
    .sort((a, b) => {
      const aUpdated = Number(a.json.updatedDate ?? 0);
      const bUpdated = Number(b.json.updatedDate ?? 0);
      return (
        bUpdated - aUpdated ||
        stableJson(a.json).localeCompare(stableJson(b.json))
      );
    });
  const canonical = ranked[0];
  const createdDates = ranked
    .map(entry => Number(entry.json.createDate))
    .filter(Number.isFinite);
  const updatedDates = ranked
    .map(entry => Number(entry.json.updatedDate))
    .filter(Number.isFinite);
  const tags = Array.from(
    new Set(
      ranked.flatMap(entry =>
        Array.isArray(entry.json.tags)
          ? entry.json.tags.filter(
              (tag): tag is string => typeof tag === 'string'
            )
          : []
      )
    )
  ).sort();

  rootYDoc.transact(() => {
    if (createdDates.length) {
      canonical.page.set('createDate', Math.min(...createdDates));
    }
    if (updatedDates.length) {
      canonical.page.set('updatedDate', Math.max(...updatedDates));
    }
    const mergedTags = new YArray<string>();
    mergedTags.insert(0, tags);
    canonical.page.set('tags', mergedTags);
    for (const { index } of entries
      .filter(entry => entry.page !== canonical.page)
      .sort((a, b) => b.index - a.index)) {
      pages.delete(index, 1);
    }
  }, 'tag-journal-page-meta-reconciliation');

  return getPageMetaEntries(rootYDoc, docId).entries.length;
}
