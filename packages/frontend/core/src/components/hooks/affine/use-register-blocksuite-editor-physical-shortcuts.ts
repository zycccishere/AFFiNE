import { AIAppEvents } from '@affine/core/blocksuite/ai';
import type { AffineEditorContainer } from '@affine/core/blocksuite/block-suite-editor';
import type { Editor } from '@affine/core/modules/editor';
import {
  formatBlockCommand,
  formatNativeCommand,
  formatTextCommand,
  getTextAttributes,
} from '@blocksuite/affine/inlines/preset';
import {
  getBlockSelectionsCommand,
  getTextSelectionCommand,
} from '@blocksuite/affine/shared/commands';
import {
  BlockSelection,
  type BlockStdScope,
  TextSelection,
} from '@blocksuite/std';
import { useLiveData } from '@toeverything/infra';
import { cssVarV2 } from '@toeverything/theme/v2';
import { useEffect } from 'react';

export const YELLOW_HIGHLIGHT_KEYBINDING = '$mod+Shift+KeyH';
export const CONTINUE_IN_AI_CHAT_KEYBINDING = '$mod+Alt+KeyK';

const HIGHLIGHTABLE_BLOCK_FLAVOURS = new Set([
  'affine:paragraph',
  'affine:list',
  'affine:code',
]);

export function isYellowHighlightKeyboardEvent(
  event: Pick<
    KeyboardEvent,
    'altKey' | 'code' | 'ctrlKey' | 'metaKey' | 'shiftKey'
  >,
  isMacOS: boolean
) {
  const hasPlatformModifier = isMacOS
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;

  return (
    event.code === 'KeyH' &&
    event.shiftKey &&
    !event.altKey &&
    hasPlatformModifier
  );
}

export function isContinueInAIChatKeyboardEvent(
  event: Pick<
    KeyboardEvent,
    'altKey' | 'code' | 'ctrlKey' | 'metaKey' | 'shiftKey'
  >,
  isMacOS: boolean
) {
  const hasPlatformModifier = isMacOS
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;

  return (
    event.code === 'KeyK' &&
    event.altKey &&
    !event.shiftKey &&
    hasPlatformModifier
  );
}

function isNodeInComposedSubtree(node: Node, ancestor: Node) {
  let current: Node | null = node;

  while (current) {
    if (current === ancestor) return true;
    if (current.parentNode) {
      current = current.parentNode;
      continue;
    }

    const root = current.getRootNode();
    current =
      root.nodeType === Node.DOCUMENT_FRAGMENT_NODE && 'host' in root
        ? (root as ShadowRoot).host
        : null;
  }

  return false;
}

export function hasHighlightableSelection(
  std: BlockStdScope,
  editorHost: HTMLElement
) {
  const textSelection = std.selection.find(TextSelection);
  if (textSelection && !textSelection.isCollapsed()) return true;

  for (const selection of std.selection.value) {
    if (!selection.is(BlockSelection)) continue;
    const block = std.view.getBlock(selection.blockId);
    if (
      block &&
      HIGHLIGHTABLE_BLOCK_FLAVOURS.has(block.model.flavour as string)
    ) {
      return true;
    }
  }

  const nativeSelection = editorHost.ownerDocument.getSelection();
  if (!nativeSelection || nativeSelection.isCollapsed) return false;
  if (nativeSelection.rangeCount === 0) return false;

  return isNodeInComposedSubtree(
    nativeSelection.getRangeAt(0).commonAncestorContainer,
    editorHost
  );
}

export function canApplyYellowHighlight(
  std: BlockStdScope,
  editorHost: HTMLElement
) {
  return !std.store.readonly && hasHighlightableSelection(std, editorHost);
}

export function isPlainTextInputEvent(
  event: KeyboardEvent,
  editorHost: HTMLElement
) {
  for (const target of event.composedPath()) {
    if (target === editorHost) return false;
    if (!target || typeof target !== 'object' || !('tagName' in target)) {
      continue;
    }
    const tagName = String((target as { tagName?: unknown }).tagName ?? '');
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tagName)) return true;
  }

  return false;
}

export function toggleYellowHighlight(std: BlockStdScope) {
  const yellowBackground = cssVarV2('text/highlight/bg/yellow');
  const [, { textAttributes }] = std.command.exec(getTextAttributes);
  const payload = {
    styles: {
      background:
        textAttributes?.background === yellowBackground
          ? null
          : yellowBackground,
    },
  };
  std.command
    .chain()
    .try(chain => [
      chain.pipe(getTextSelectionCommand).pipe(formatTextCommand, payload),
      chain.pipe(getBlockSelectionsCommand).pipe(formatBlockCommand, payload),
      chain.pipe(formatNativeCommand, payload),
    ])
    .run();
}

export function installBlocksuiteEditorPhysicalShortcuts(
  editorContainer: AffineEditorContainer,
  options: { isMacOS: boolean; trash: boolean }
) {
  const editorHost = editorContainer.host;
  if (!editorHost) return () => {};
  const std = editorContainer.std;
  const ownerWindow = editorHost.ownerDocument.defaultView;
  if (!ownerWindow) return () => {};

  const onKeyDown = (event: KeyboardEvent) => {
    if (options.trash) return;
    if (!event.composedPath().includes(editorHost)) return;
    if (isPlainTextInputEvent(event, editorHost)) return;

    if (isYellowHighlightKeyboardEvent(event, options.isMacOS)) {
      if (!canApplyYellowHighlight(std, editorHost)) return;
      event.preventDefault();
      toggleYellowHighlight(std);
      return;
    }

    if (isContinueInAIChatKeyboardEvent(event, options.isMacOS)) {
      event.preventDefault();
      AIAppEvents.requestOpenWithChat.next({
        host: editorHost,
        autoSelect: true,
      });
    }
  };

  ownerWindow.addEventListener('keydown', onKeyDown, true);
  return () => ownerWindow.removeEventListener('keydown', onKeyDown, true);
}

export function useRegisterBlocksuiteEditorPhysicalShortcuts(
  editor: Editor,
  active: boolean,
  trash: boolean
) {
  const editorContainer = useLiveData(editor.editorContainer$);

  useEffect(() => {
    if (!active || !editorContainer?.host) return;
    return installBlocksuiteEditorPhysicalShortcuts(editorContainer, {
      isMacOS: environment.isMacOs,
      trash,
    });
  }, [active, editorContainer, trash]);
}
