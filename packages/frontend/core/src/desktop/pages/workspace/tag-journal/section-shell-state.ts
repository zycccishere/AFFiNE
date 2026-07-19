import {
  TAG_JOURNAL_SYSTEM_TYPE,
  type TagJournalSectionRecord,
  type TagJournalSectionRecordState,
} from '@affine/core/modules/tag-journal';

export type TagJournalSectionShellAvailability =
  | 'workspace-loading'
  | 'record-loading'
  | 'record-error'
  | 'ready';

export function getTagJournalSectionShellAvailability(
  storageReady: boolean,
  recordStatus: 'loading' | 'ready' | 'error'
): TagJournalSectionShellAvailability {
  if (!storageReady) return 'workspace-loading';
  if (recordStatus === 'loading') return 'record-loading';
  if (recordStatus === 'error') return 'record-error';
  return 'ready';
}

export type TagJournalExpectedContentIdentity = {
  sectionId: string;
  contentDocId: string;
  tagId: string;
  dateKey: string;
};

export type LatchedPermissionState = {
  key: string;
  value: boolean | undefined;
};

/**
 * Use the same selector contract as a normal document route. The Editor
 * entity turns this into a HighlightSelection when its container is bound,
 * without relying on a rendered block element or intercepting keyboard input.
 */
export function getTagJournalEditorSelector(focusBlockId: string | undefined) {
  return focusBlockId ? { blockIds: [focusBlockId] } : undefined;
}

/**
 * Permission providers may publish `undefined` while revalidating. Preserve
 * the last authoritative value for the same document so a transient refresh
 * cannot release a mounted editor. A new `true` or `false` value always takes
 * effect immediately, and changing documents never inherits the old result.
 */
export function resolveLatchedPermission(
  state: LatchedPermissionState,
  key: string,
  value: boolean | undefined
) {
  if (state.key !== key) return value;
  return value ?? state.value;
}

export function advanceLatchedPermission(
  state: LatchedPermissionState,
  key: string,
  value: boolean | undefined
): LatchedPermissionState {
  const resolved = resolveLatchedPermission(state, key, value);
  if (state.key === key && state.value === resolved) return state;
  return { key, value: resolved };
}

export function getTagJournalContentValidationKey(
  expected: TagJournalExpectedContentIdentity
) {
  return JSON.stringify([
    expected.sectionId,
    expected.contentDocId,
    expected.tagId,
    expected.dateKey,
  ]);
}

export type ConfirmedTagJournalRecord = {
  sectionId: string;
  record: TagJournalSectionRecord;
};

/**
 * Advance the trusted record cache after a committed render. An error is a
 * hard revocation: a later loading pulse must not resurrect the record that
 * preceded the error. Loading may retain a record only for the same section,
 * while every ready state replaces the cache authoritatively.
 */
export function advanceConfirmedTagJournalRecord(
  state: TagJournalSectionRecordState,
  sectionId: string,
  confirmed: ConfirmedTagJournalRecord | undefined
): ConfirmedTagJournalRecord | undefined {
  if (state.status === 'error') return undefined;
  if (state.status === 'loading') {
    return confirmed?.sectionId === sectionId ? confirmed : undefined;
  }
  return state.record ? { sectionId, record: state.record } : undefined;
}

/** Reuse an exact record only while its table is loading, never after a
 * ready-missing, error, archive, or identity change. */
export function getTagJournalRecordForRender(
  state: TagJournalSectionRecordState,
  sectionId: string,
  confirmed: ConfirmedTagJournalRecord | undefined
) {
  if (state.status === 'ready') return state.record;
  if (state.status === 'loading' && confirmed?.sectionId === sectionId) {
    return confirmed.record;
  }
  return undefined;
}

export function hasExactTagJournalContentIdentity(
  properties: Record<string, unknown> | undefined,
  expected: TagJournalExpectedContentIdentity
) {
  return (
    properties?.hidden === true &&
    properties.systemType === TAG_JOURNAL_SYSTEM_TYPE &&
    properties.tagJournalSectionId === expected.sectionId &&
    properties.ownerTagId === expected.tagId &&
    properties.journalDate === expected.dateKey
  );
}

export type TagJournalContentAvailability =
  | 'loading'
  | 'valid'
  | 'missing'
  | 'trashed'
  | 'identity-conflict';

function hasConflictingTagJournalContentIdentity(
  properties: Record<string, unknown> | undefined,
  expected: TagJournalExpectedContentIdentity
) {
  if (!properties) return false;
  const expectedProperties = {
    hidden: true,
    systemType: TAG_JOURNAL_SYSTEM_TYPE,
    tagJournalSectionId: expected.sectionId,
    ownerTagId: expected.tagId,
    journalDate: expected.dateKey,
  } as const;

  return Object.entries(expectedProperties).some(
    ([key, value]) => properties[key] !== undefined && properties[key] !== value
  );
}

/**
 * Distinguishes a transport pulse from authoritative document removal. The
 * caller may keep an already validated editor only for `loading`; every other
 * non-valid state is a hard revocation.
 */
export function getTagJournalContentAvailability(input: {
  expected: TagJournalExpectedContentIdentity;
  /** Local workspace catalog hydration, not remote synchronization. */
  catalogReady: boolean;
  propertiesReady: boolean;
  contentRecordExists: boolean;
  properties: Record<string, unknown> | undefined;
  trash: boolean | undefined;
}): TagJournalContentAvailability {
  if (input.trash === true) return 'trashed';
  if (
    hasConflictingTagJournalContentIdentity(input.properties, input.expected)
  ) {
    return 'identity-conflict';
  }
  if (!input.catalogReady || !input.propertiesReady) return 'loading';
  if (!input.contentRecordExists) return 'missing';
  return hasExactTagJournalContentIdentity(input.properties, input.expected)
    ? 'valid'
    : 'identity-conflict';
}

export function canRenderValidatedTagJournalContent(
  availability: TagJournalContentAvailability,
  contentKey: string,
  validatedContentKey: string | undefined
) {
  return (
    availability === 'valid' ||
    (availability === 'loading' && validatedContentKey === contentKey)
  );
}
