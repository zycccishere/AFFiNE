/**
 * @vitest-environment happy-dom
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type * as InfraModule from '@toeverything/infra';
import type { ButtonHTMLAttributes, PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const ensureSection = vi.hoisted(() => vi.fn());
const restoreSection = vi.hoisted(() => vi.fn());
const reconcileOrphanedSection = vi.hoisted(() => vi.fn());
const archiveSection = vi.hoisted(() => vi.fn());
const openConfirmModal = vi.hoisted(() => vi.fn());

vi.mock('@affine/component', () => ({
  Button: ({
    children,
    variant: _variant,
    ...props
  }: PropsWithChildren<
    ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string }
  >) => <button {...props}>{children}</button>,
  useConfirmModal: () => ({ openConfirmModal }),
}));

vi.mock('@affine/core/modules/workbench', () => ({
  WorkbenchLink: ({
    children,
    to,
    ...props
  }: PropsWithChildren<{ to: string }>) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('@toeverything/infra', async importOriginal => ({
  ...(await importOriginal<typeof InfraModule>()),
  useService: () => ({
    ensureSection,
    restoreSection,
    reconcileOrphanedSection,
    archiveSection,
  }),
}));

import type { TagJournalSectionRecord } from '@affine/core/modules/tag-journal';

import {
  type TagJournalCalendarRecordsState,
  TagJournalSidebarControls,
} from './calendar-panel';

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

const ready = (
  records: readonly TagJournalSectionRecord[] = []
): TagJournalCalendarRecordsState => ({ status: 'ready', records });

const renderControls = (
  state: TagJournalCalendarRecordsState,
  overrides: Partial<Parameters<typeof TagJournalSidebarControls>[0]> = {}
) =>
  render(
    <TagJournalSidebarControls
      tagId="tag"
      tagName="Project"
      tagColor="rgb(1, 2, 3)"
      selectedDate="2026-07-18"
      recordsState={state}
      storageReady
      {...overrides}
    />
  );

describe('TagJournalSidebarControls', () => {
  afterEach(cleanup);

  beforeEach(() => {
    ensureSection.mockReset().mockResolvedValue(record('2026-07-18'));
    restoreSection.mockReset().mockResolvedValue(record('2026-07-18'));
    reconcileOrphanedSection
      .mockReset()
      .mockResolvedValue(record('2026-07-18', 'archived'));
    archiveSection.mockReset().mockResolvedValue(undefined);
    openConfirmModal.mockReset();
  });

  test('keeps loading and unavailable storage fail-closed', () => {
    const { rerender } = renderControls({ status: 'loading', records: [] });
    expect(screen.getByText('Loading section status…')).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Unavailable' })
        .disabled
    ).toBe(true);

    rerender(
      <TagJournalSidebarControls
        tagId="tag"
        tagName="Project"
        selectedDate="2026-07-18"
        recordsState={ready()}
        storageReady={false}
      />
    );
    expect(screen.getByText('Verifying workspace storage…')).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Unavailable' })
        .disabled
    ).toBe(true);
  });

  test('creates a missing selected day once', async () => {
    let resolveCreate!: () => void;
    ensureSection.mockReturnValue(
      new Promise<void>(resolve => {
        resolveCreate = resolve;
      })
    );
    renderControls(ready());

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.click(screen.getByRole('button', { name: 'Creating…' }));
    expect(ensureSection).toHaveBeenCalledTimes(1);
    expect(ensureSection).toHaveBeenCalledWith('tag', '2026-07-18');
    resolveCreate();
    await waitFor(() => expect(screen.getByText('Create')).toBeTruthy());
  });

  test('moves recovered orphans through archived state before restore', async () => {
    const { rerender } = renderControls(
      ready([record('2026-07-18', 'orphaned')])
    );
    fireEvent.click(screen.getByRole('button', { name: 'Recover' }));
    await waitFor(() =>
      expect(reconcileOrphanedSection).toHaveBeenCalledWith(
        'section-2026-07-18'
      )
    );

    // The service deliberately reconciles orphaned -> archived. Simulate the
    // registry emission that the real LiveData projection sends after the
    // mutation and verify the UI exposes the explicit second restore step.
    rerender(
      <TagJournalSidebarControls
        tagId="tag"
        tagName="Project"
        selectedDate="2026-07-18"
        recordsState={ready([record('2026-07-18', 'archived')])}
        storageReady
      />
    );
    expect(screen.queryByRole('button', { name: 'Recover' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() =>
      expect(restoreSection).toHaveBeenCalledWith('section-2026-07-18')
    );
  });

  test('keeps orphan recovery fail-closed while storage is unavailable', () => {
    renderControls(ready([record('2026-07-18', 'orphaned')]), {
      storageReady: false,
    });

    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Unavailable' })
        .disabled
    ).toBe(true);
    expect(screen.queryByRole('button', { name: 'Recover' })).toBeNull();
    expect(reconcileOrphanedSection).not.toHaveBeenCalled();
  });

  test('does not leak a delayed orphan recovery across Tag context', async () => {
    let rejectRecovery!: (reason: Error) => void;
    reconcileOrphanedSection.mockReturnValue(
      new Promise((_, reject) => {
        rejectRecovery = reject;
      })
    );
    const { rerender } = renderControls(
      ready([record('2026-07-18', 'orphaned')])
    );

    fireEvent.click(screen.getByRole('button', { name: 'Recover' }));
    expect(reconcileOrphanedSection).toHaveBeenCalledWith('section-2026-07-18');

    rerender(
      <TagJournalSidebarControls
        tagId="another-tag"
        tagName="Another"
        selectedDate="2026-07-19"
        recordsState={ready()}
        storageReady
      />
    );
    rejectRecovery(new Error('stale recovery failure'));

    await waitFor(() =>
      expect(screen.queryByText('stale recovery failure')).toBeNull()
    );
    expect(reconcileOrphanedSection).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Create' })).toBeTruthy();
  });

  test('opens active days and archives only after confirmation', async () => {
    renderControls(ready([record('2026-07-18')]));
    expect(
      screen.getByRole<HTMLAnchorElement>('link', { name: 'Open' }).href
    ).toContain('/tag/tag/journal?date=2026-07-18');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(archiveSection).not.toHaveBeenCalled();
    await openConfirmModal.mock.calls[0][0].onConfirm();
    expect(archiveSection).toHaveBeenCalledWith('section-2026-07-18');
  });

  test('ignores a delayed confirmation after switching Tag context', async () => {
    const { rerender } = renderControls(ready([record('2026-07-18')]));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const confirm = openConfirmModal.mock.calls[0][0].onConfirm;

    rerender(
      <TagJournalSidebarControls
        tagId="another-tag"
        tagName="Another"
        selectedDate="2026-07-19"
        recordsState={ready()}
        storageReady
      />
    );
    await confirm();
    expect(archiveSection).not.toHaveBeenCalled();
  });
});
