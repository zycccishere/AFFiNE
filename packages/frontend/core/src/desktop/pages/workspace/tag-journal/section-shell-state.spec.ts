import { describe, expect, test } from 'vitest';

import {
  advanceConfirmedTagJournalRecord,
  advanceLatchedPermission,
  canRenderValidatedTagJournalContent,
  getTagJournalContentAvailability,
  getTagJournalContentValidationKey,
  getTagJournalEditorSelector,
  getTagJournalRecordForRender,
  getTagJournalSectionShellAvailability,
  type LatchedPermissionState,
  resolveLatchedPermission,
  type TagJournalExpectedContentIdentity,
} from './section-shell-state';

const expected: TagJournalExpectedContentIdentity = {
  sectionId: 'section-1',
  contentDocId: 'content-1',
  tagId: 'tag-1',
  dateKey: '2026-07-18',
};

const record = {
  version: 1,
  timezone: 'Asia/Shanghai',
  state: 'active',
  createdAt: 1,
  updatedAt: 1,
  ...expected,
} as const;

const exactProperties = {
  hidden: true,
  systemType: 'tag-journal-section',
  tagJournalSectionId: expected.sectionId,
  ownerTagId: expected.tagId,
  journalDate: expected.dateKey,
};

describe('Tag Journal section-shell lifecycle', () => {
  test.each([
    [false, 'ready', 'workspace-loading'],
    [true, 'loading', 'record-loading'],
    [true, 'error', 'record-error'],
    [true, 'ready', 'ready'],
  ] as const)(
    'maps storage %s and record %s to %s',
    (storageReady, recordStatus, result) => {
      expect(
        getTagJournalSectionShellAvailability(storageReady, recordStatus)
      ).toBe(result);
    }
  );

  test('latches authoritative permission values but never across documents', () => {
    let state: LatchedPermissionState = { key: 'doc-1', value: undefined };
    expect(resolveLatchedPermission(state, 'doc-1', undefined)).toBeUndefined();

    state = advanceLatchedPermission(state, 'doc-1', true);
    expect(resolveLatchedPermission(state, 'doc-1', undefined)).toBe(true);

    state = advanceLatchedPermission(state, 'doc-1', false);
    expect(resolveLatchedPermission(state, 'doc-1', undefined)).toBe(false);
    expect(resolveLatchedPermission(state, 'doc-2', undefined)).toBeUndefined();
  });

  test('uses the normal editor block selector for a focused result', () => {
    expect(getTagJournalEditorSelector('block-1')).toEqual({
      blockIds: ['block-1'],
    });
    expect(getTagJournalEditorSelector(undefined)).toBeUndefined();
  });

  test('reuses the last confirmed record only during loading', () => {
    const confirmed = { sectionId: expected.sectionId, record };
    expect(
      getTagJournalRecordForRender(
        { status: 'loading', record: undefined },
        expected.sectionId,
        confirmed
      )
    ).toBe(record);
    expect(
      getTagJournalRecordForRender(
        { status: 'ready', record: undefined },
        expected.sectionId,
        confirmed
      )
    ).toBeUndefined();
    expect(
      getTagJournalRecordForRender(
        { status: 'error', record: undefined },
        expected.sectionId,
        confirmed
      )
    ).toBeUndefined();
    expect(
      getTagJournalRecordForRender(
        { status: 'loading', record: undefined },
        'other-section',
        confirmed
      )
    ).toBeUndefined();
  });

  test('does not resurrect a record when loading follows an error', () => {
    let confirmed = advanceConfirmedTagJournalRecord(
      { status: 'ready', record },
      expected.sectionId,
      undefined
    );
    expect(confirmed?.record).toBe(record);

    confirmed = advanceConfirmedTagJournalRecord(
      { status: 'error', record: undefined },
      expected.sectionId,
      confirmed
    );
    expect(confirmed).toBeUndefined();

    confirmed = advanceConfirmedTagJournalRecord(
      { status: 'loading', record: undefined },
      expected.sectionId,
      confirmed
    );
    expect(confirmed).toBeUndefined();
    expect(
      getTagJournalRecordForRender(
        { status: 'loading', record: undefined },
        expected.sectionId,
        confirmed
      )
    ).toBeUndefined();
  });

  test('keeps validated content mounted across catalog loading only', () => {
    const key = getTagJournalContentValidationKey(expected);
    expect(canRenderValidatedTagJournalContent('loading', key, key)).toBe(true);
    expect(
      canRenderValidatedTagJournalContent('loading', key, 'other-key')
    ).toBe(false);
    expect(canRenderValidatedTagJournalContent('missing', key, key)).toBe(
      false
    );
    expect(canRenderValidatedTagJournalContent('trashed', key, key)).toBe(
      false
    );
    expect(
      canRenderValidatedTagJournalContent('identity-conflict', key, key)
    ).toBe(false);
  });

  test('distinguishes transport loading from authoritative content loss', () => {
    const base = {
      expected,
      catalogReady: true,
      propertiesReady: true,
      contentRecordExists: true,
      properties: exactProperties,
      trash: false,
    };

    expect(getTagJournalContentAvailability(base)).toBe('valid');
    expect(
      getTagJournalContentAvailability({
        ...base,
        catalogReady: false,
        contentRecordExists: false,
        properties: undefined,
      })
    ).toBe('loading');
    expect(
      getTagJournalContentAvailability({
        ...base,
        contentRecordExists: false,
        properties: undefined,
      })
    ).toBe('missing');
    expect(getTagJournalContentAvailability({ ...base, trash: true })).toBe(
      'trashed'
    );
    expect(
      getTagJournalContentAvailability({
        ...base,
        catalogReady: false,
        properties: { ...exactProperties, ownerTagId: 'other-tag' },
      })
    ).toBe('identity-conflict');
    expect(
      getTagJournalContentAvailability({
        ...base,
        properties: { hidden: true },
      })
    ).toBe('identity-conflict');
  });
});
