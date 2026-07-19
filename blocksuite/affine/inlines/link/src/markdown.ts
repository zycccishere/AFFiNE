import type { AffineTextAttributes } from '@blocksuite/affine-shared/types';
import { isAbsoluteLocalFileReference } from '@blocksuite/affine-shared/utils';
import { InlineMarkdownExtension } from '@blocksuite/std/inline';

export { isAbsoluteLocalFileReference } from '@blocksuite/affine-shared/utils';

export type LocalFileMode = 'link' | 'preview';

const LOCAL_FILE_TARGET_PREFIX = String.raw`(?:\/(?!\/)|file:(?:\/\/[^/]*\/|\/)|[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)`;
const LOCAL_FILE_PREVIEW_PATTERN = new RegExp(
  String.raw`.*!\[([^\]]*)\](\((?:<(${LOCAL_FILE_TARGET_PREFIX}[^>]+)>|(${LOCAL_FILE_TARGET_PREFIX}.+))\))\s$`,
  'u'
);
const LOCAL_FILE_LINK_PATTERN = new RegExp(
  String.raw`.*\[([^\]]+)\](\((?:<(${LOCAL_FILE_TARGET_PREFIX}[^>]+)>|(${LOCAL_FILE_TARGET_PREFIX}.+))\))\s$`,
  'u'
);

export function localFileDisplayName(value: string) {
  let pathname = value.trim();
  try {
    if (pathname.startsWith('file:')) {
      pathname = decodeURIComponent(new URL(pathname).pathname);
    } else {
      pathname = decodeURIComponent(pathname);
    }
  } catch {
    // Keep the literal path when it contains malformed percent escapes.
  }
  const name = pathname
    .replace(/\\/gu, '/')
    .split('/')
    .findLast(segment => segment.length > 0);
  return name || pathname;
}

export function parseLocalFileMarkdownSuffix(
  prefixText: string,
  mode: LocalFileMode
) {
  const pattern =
    mode === 'preview' ? LOCAL_FILE_PREVIEW_PATTERN : LOCAL_FILE_LINK_PATTERN;
  const match = prefixText.match(pattern);
  if (!match) return null;

  const label = match[1] ?? '';
  const target = (match[3] ?? match[4] ?? '').trim();
  if (!isAbsoluteLocalFileReference(target)) return null;

  const syntax = `${mode === 'preview' ? '!' : ''}[${label}]${match[2]}`;
  const startInPrefix = prefixText.lastIndexOf(syntax);
  if (startInPrefix < 0) return null;
  if (mode === 'link' && prefixText[startInPrefix - 1] === '!') return null;

  const displayText = label.trim() || localFileDisplayName(target);
  if (!displayText) return null;
  return { displayText, startInPrefix, syntax, target };
}

function createLocalFileMarkdownExtension(
  mode: LocalFileMode,
  pattern: RegExp
) {
  return InlineMarkdownExtension<AffineTextAttributes>({
    name: `local-file-${mode}`,
    pattern,
    action: ({ inlineEditor, prefixText, inlineRange, undoManager }) => {
      const parsed = parseLocalFileMarkdownSuffix(prefixText, mode);
      if (!parsed) return;
      const { displayText, startInPrefix, syntax, target } = parsed;
      const startIndex =
        inlineRange.index - (prefixText.length - startInPrefix);

      undoManager.stopCapturing();
      inlineEditor.deleteText({
        index: startIndex,
        length: syntax.length + 1,
      });
      inlineEditor.insertText({ index: startIndex, length: 0 }, displayText, {
        link: target,
        localFileMode: mode,
      });
      inlineEditor.setInlineRange({
        index: startIndex + displayText.length,
        length: 0,
      });
    },
  });
}

export const LocalFilePreviewMarkdownExtension =
  createLocalFileMarkdownExtension('preview', LOCAL_FILE_PREVIEW_PATTERN);

export const LocalFileLinkMarkdownExtension = createLocalFileMarkdownExtension(
  'link',
  LOCAL_FILE_LINK_PATTERN
);

export const LinkExtension = InlineMarkdownExtension<AffineTextAttributes>({
  name: 'link',
  pattern: /.*\[(.+?)\]\((.+?)\)\s$/,
  action: ({ inlineEditor, prefixText, inlineRange, pattern, undoManager }) => {
    const match = prefixText.match(pattern);
    if (!match) return;

    const linkText = match[1];
    const linkUrl = match[2];
    const annotatedText = match[0].slice(
      -(linkText.length + linkUrl.length + 4 + 1),
      -1
    );
    const startIndex = inlineRange.index - annotatedText.length - 1;

    undoManager.stopCapturing();

    // aaa[bbb](baidu.com) + space

    // delete (baidu.com) + space
    inlineEditor.deleteText({
      index: startIndex + 1 + linkText.length + 1,
      length: 1 + linkUrl.length + 1 + 1,
    });
    // delete [ and ]
    inlineEditor.deleteText({
      index: startIndex + 1 + linkText.length,
      length: 1,
    });
    inlineEditor.deleteText({
      index: startIndex,
      length: 1,
    });

    inlineEditor.formatText(
      {
        index: startIndex,
        length: linkText.length,
      },
      {
        link: linkUrl,
        localFileMode: null,
      }
    );

    inlineEditor.setInlineRange({
      index: startIndex + linkText.length,
      length: 0,
    });
  },
});
