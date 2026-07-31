/**
 * @vitest-environment happy-dom
 */
import {
  formatBlockCommand,
  formatNativeCommand,
  formatTextCommand,
  getTextAttributes,
} from '@blocksuite/affine/inlines/preset';
import {
  BlockSelection,
  type BlockStdScope,
  TextSelection,
} from '@blocksuite/std';
import { cssVarV2 } from '@toeverything/theme/v2';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import {
  canApplyYellowHighlight,
  isContinueInAIChatKeyboardEvent,
  isPlainTextInputEvent,
  isYellowHighlightKeyboardEvent,
  toggleYellowHighlight,
  YELLOW_HIGHLIGHT_KEYBINDING,
} from '../use-register-blocksuite-editor-commands';

const keyEvent = (
  overrides: Partial<
    Pick<KeyboardEvent, 'altKey' | 'code' | 'ctrlKey' | 'metaKey' | 'shiftKey'>
  > = {}
) => ({
  altKey: false,
  code: 'KeyH',
  ctrlKey: false,
  metaKey: true,
  shiftKey: true,
  ...overrides,
});

const makeStd = ({
  blockSelections = [],
  blockFlavour = 'affine:paragraph',
  readonly = false,
  textSelection,
}: {
  blockSelections?: BlockSelection[];
  blockFlavour?: string;
  readonly?: boolean;
  textSelection?: TextSelection;
}) =>
  ({
    store: { readonly },
    selection: {
      find: vi.fn(() => textSelection),
      value: blockSelections,
    },
    view: {
      getBlock: vi.fn(() => ({ model: { flavour: blockFlavour } })),
    },
  }) as unknown as BlockStdScope;

describe('yellow highlight shortcut', () => {
  beforeEach(() => {
    document.getSelection()?.removeAllRanges();
  });

  test('uses the physical KeyH tinykeys binding', () => {
    expect(YELLOW_HIGHLIGHT_KEYBINDING).toBe('$mod+Shift+KeyH');
  });

  test('matches Cmd+Shift+H on macOS', () => {
    expect(isYellowHighlightKeyboardEvent(keyEvent(), true)).toBe(true);
    expect(
      isYellowHighlightKeyboardEvent(keyEvent({ code: 'KeyJ' }), true)
    ).toBe(false);
    expect(
      isYellowHighlightKeyboardEvent(keyEvent({ altKey: true }), true)
    ).toBe(false);
    expect(
      isYellowHighlightKeyboardEvent(keyEvent({ ctrlKey: true }), true)
    ).toBe(false);
  });

  test('matches Ctrl+Shift+H outside macOS', () => {
    expect(
      isYellowHighlightKeyboardEvent(
        keyEvent({ ctrlKey: true, metaKey: false }),
        false
      )
    ).toBe(true);
    expect(isYellowHighlightKeyboardEvent(keyEvent(), false)).toBe(false);
  });

  test('matches the scoped physical Continue in AI Chat shortcut', () => {
    expect(
      isContinueInAIChatKeyboardEvent(
        keyEvent({ altKey: true, code: 'KeyK', shiftKey: false }),
        true
      )
    ).toBe(true);
    expect(
      isContinueInAIChatKeyboardEvent(
        keyEvent({ altKey: false, code: 'KeyK', shiftKey: false }),
        true
      )
    ).toBe(false);
  });

  test('requires a non-empty selection and a writable store', () => {
    const host = document.createElement('div');
    const selection = new TextSelection({
      from: { blockId: 'paragraph-1', index: 0, length: 4 },
      to: null,
    });

    expect(
      canApplyYellowHighlight(makeStd({ textSelection: selection }), host)
    ).toBe(true);
    expect(canApplyYellowHighlight(makeStd({}), host)).toBe(false);
    expect(
      canApplyYellowHighlight(
        makeStd({ readonly: true, textSelection: selection }),
        host
      )
    ).toBe(false);

    const blockSelection = new BlockSelection({ blockId: 'paragraph-1' });
    expect(
      canApplyYellowHighlight(
        makeStd({ blockSelections: [blockSelection] }),
        host
      )
    ).toBe(true);
    expect(
      canApplyYellowHighlight(
        makeStd({
          blockSelections: [blockSelection],
          blockFlavour: 'affine:image',
        }),
        host
      )
    ).toBe(false);
  });

  test('does not claim shortcuts originating from a plain input', () => {
    const host = document.createElement('div');
    const input = document.createElement('input');
    const richText = document.createElement('div');
    richText.contentEditable = 'true';
    host.append(input, richText);
    document.body.append(host);

    const results: boolean[] = [];
    host.addEventListener('keydown', event => {
      results.push(isPlainTextInputEvent(event, host));
    });

    input.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, composed: true })
    );
    richText.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, composed: true })
    );

    expect(results).toEqual([true, false]);
    host.remove();
  });

  test.each([
    {
      currentBackground: undefined,
      expectedBackground: cssVarV2('text/highlight/bg/yellow'),
      name: 'applies yellow when the selection is not uniformly yellow',
    },
    {
      currentBackground: cssVarV2('text/highlight/bg/yellow'),
      expectedBackground: null,
      name: 'removes yellow when the whole selection is already yellow',
    },
  ])('$name', ({ currentBackground, expectedBackground }) => {
    const branch = { pipe: vi.fn() };
    branch.pipe.mockReturnValue(branch);
    const run = vi.fn();
    const root = {
      try: vi.fn(),
      run,
    };
    root.try.mockImplementation(
      (callback: (chain: typeof branch) => unknown) => {
        callback(branch);
        return root;
      }
    );
    const std = {
      command: {
        chain: vi.fn(() => root),
        exec: vi.fn(() => [
          true,
          { textAttributes: { background: currentBackground } },
        ]),
      },
    } as unknown as BlockStdScope;
    const payload = {
      styles: {
        background: expectedBackground,
      },
    };

    toggleYellowHighlight(std);

    expect(std.command.exec).toHaveBeenCalledWith(getTextAttributes);
    expect(branch.pipe).toHaveBeenCalledWith(formatTextCommand, payload);
    expect(branch.pipe).toHaveBeenCalledWith(formatBlockCommand, payload);
    expect(branch.pipe).toHaveBeenCalledWith(formatNativeCommand, payload);
    expect(run).toHaveBeenCalledOnce();
  });
});
