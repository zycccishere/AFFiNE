/**
 * @vitest-environment happy-dom
 */

import type * as AffineComponentModule from '@affine/component';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ButtonHTMLAttributes, PropsWithChildren, ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('@affine/component', async importOriginal => ({
  ...(await importOriginal<typeof AffineComponentModule>()),
  Button: ({
    children,
    suffix,
    variant: _variant,
    ...props
  }: PropsWithChildren<
    ButtonHTMLAttributes<HTMLButtonElement> & {
      suffix?: ReactNode;
      variant?: string;
    }
  >) => (
    <button {...props}>
      {children}
      {suffix}
    </button>
  ),
}));

import { TagJournalCardView } from './journal-card';

describe('TagJournalCardView', () => {
  afterEach(cleanup);

  test('keeps navigation available while the registry status is loading', () => {
    const onOpen = vi.fn();
    render(
      <TagJournalCardView status="loading" today="2026-07-17" onOpen={onOpen} />
    );

    const openButton = screen.getByRole('button', { name: /Open Journal/ });
    expect((openButton as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByText(/Keep a daily section/));
    fireEvent.click(openButton);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  test('explains archived and orphaned states instead of calling them new', () => {
    const { rerender } = render(
      <TagJournalCardView
        status="archived"
        today="2026-07-17"
        onOpen={() => {}}
      />
    );
    expect(screen.getByText("Restore today's section")).toBeTruthy();

    rerender(
      <TagJournalCardView
        status="orphaned"
        today="2026-07-17"
        onOpen={() => {}}
      />
    );
    expect(screen.getByText('Today needs recovery')).toBeTruthy();
  });
});
