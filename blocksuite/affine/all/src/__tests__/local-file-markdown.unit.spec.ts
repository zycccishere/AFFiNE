/**
 * @vitest-environment happy-dom
 */
import { imageBlockMarkdownAdapterMatcher } from '@blocksuite/affine-block-image';
import {
  AffineLink,
  isAbsoluteLocalFileReference,
  linkDeltaToMarkdownAdapterMatcher,
  LocalFileLinkMarkdownExtension,
  LocalFilePreviewMarkdownExtension,
  parseLocalFileMarkdownSuffix,
  resolveLinkPopupValue,
} from '@blocksuite/affine-inline-link';
import { describe, expect, test } from 'vitest';

type TestExtensionContainer = {
  addImpl: (_id: unknown, factory: () => unknown) => void;
};

function runExtensionSetup(
  extension: { setup: unknown },
  container: TestExtensionContainer
) {
  const setup = extension.setup as (di: TestExtensionContainer) => void;
  setup(container);
}

function markdownPattern(extension: { setup: unknown }) {
  let matcher: { pattern: RegExp } | undefined;
  runExtensionSetup(extension, {
    addImpl: (_id, factory) => {
      matcher = factory() as { pattern: RegExp };
    },
  });
  if (!matcher) throw new Error('Markdown matcher was not registered.');
  return matcher.pattern;
}

function markdownDeltaMatcher(extension: { setup: unknown }) {
  let matcher:
    | {
        toAST: (delta: unknown, context: unknown) => unknown;
      }
    | undefined;
  runExtensionSetup(extension, {
    addImpl: (_id, factory) => {
      matcher = factory() as typeof matcher;
    },
  });
  if (!matcher) throw new Error('Markdown delta matcher was not registered.');
  return matcher;
}

describe('local-file markdown syntax', () => {
  test('parses normal links with spaces and non-ASCII paths', () => {
    expect(
      parseLocalFileMarkdownSuffix(
        'prefix [报告](/Users/me/资料/annual report.csv) ',
        'link'
      )
    ).toEqual({
      displayText: '报告',
      startInPrefix: 7,
      syntax: '[报告](/Users/me/资料/annual report.csv)',
      target: '/Users/me/资料/annual report.csv',
    });

    expect(
      parseLocalFileMarkdownSuffix(
        '[报告](</Users/me/资料/annual report.csv>) ',
        'link'
      )
    ).toEqual({
      displayText: '报告',
      startInPrefix: 0,
      syntax: '[报告](</Users/me/资料/annual report.csv>)',
      target: '/Users/me/资料/annual report.csv',
    });
  });

  test('parses preview syntax and derives an empty label from the filename', () => {
    expect(
      parseLocalFileMarkdownSuffix(
        '![](/Users/me/Pictures/demo%20image.png) ',
        'preview'
      )
    ).toEqual({
      displayText: 'demo image.png',
      startInPrefix: 0,
      syntax: '![](/Users/me/Pictures/demo%20image.png)',
      target: '/Users/me/Pictures/demo%20image.png',
    });
  });

  test('does not treat preview syntax, relative paths, or URLs as local links', () => {
    expect(
      parseLocalFileMarkdownSuffix('![image](/tmp/image.png) ', 'link')
    ).toBeNull();
    expect(
      parseLocalFileMarkdownSuffix('[file](relative/file.md) ', 'link')
    ).toBeNull();
    expect(isAbsoluteLocalFileReference('https://example.com/file.pdf')).toBe(
      false
    );
    expect(isAbsoluteLocalFileReference('//example.com/file.pdf')).toBe(false);

    const linkPattern = markdownPattern(LocalFileLinkMarkdownExtension);
    const previewPattern = markdownPattern(LocalFilePreviewMarkdownExtension);
    expect(linkPattern.test('[site](https://example.com) ')).toBe(false);
    expect(linkPattern.test('[relative](docs/report.md) ')).toBe(false);
    expect(previewPattern.test('![web](https://example.com/image.png) ')).toBe(
      false
    );
    expect(linkPattern.test('[local](/tmp/report.pdf) ')).toBe(true);
    expect(previewPattern.test('![local](/tmp/image.png) ')).toBe(true);
  });

  test('accepts file URLs and Windows absolute paths', () => {
    expect(isAbsoluteLocalFileReference('file:///Users/me/My%20File.pdf')).toBe(
      true
    );
    expect(
      parseLocalFileMarkdownSuffix(
        '[file](file://localhost/Users/me/report.pdf) ',
        'link'
      )?.target
    ).toBe('file://localhost/Users/me/report.pdf');
    expect(isAbsoluteLocalFileReference('C:\\Users\\me\\file.pdf')).toBe(true);
  });

  test('preserves local popup values and explicit local-link markdown', () => {
    expect(resolveLinkPopupValue('/tmp/report.pdf', 'preview')).toEqual({
      link: '/tmp/report.pdf',
      localFileMode: 'preview',
    });
    expect(resolveLinkPopupValue('https://example.com', 'preview')).toEqual({
      link: 'https://example.com',
      localFileMode: null,
    });

    const matcher = markdownDeltaMatcher(linkDeltaToMarkdownAdapterMatcher);
    expect(
      matcher.toAST(
        {
          insert: '/tmp/report.pdf',
          attributes: {
            link: '/tmp/report.pdf',
            localFileMode: 'link',
          },
        },
        { current: { type: 'text', value: '/tmp/report.pdf' } }
      )
    ).toEqual({
      type: 'link',
      url: '/tmp/report.pdf',
      children: [{ type: 'text', value: '/tmp/report.pdf' }],
    });
  });

  test('does not also import an absolute local image as an image block', () => {
    expect(
      imageBlockMarkdownAdapterMatcher.toMatch({
        node: { type: 'image', url: '/tmp/image.png' },
      } as never)
    ).toBe(false);
    expect(
      imageBlockMarkdownAdapterMatcher.toMatch({
        node: { type: 'image', url: 'https://example.com/image.png' },
      } as never)
    ).toBe(true);
  });

  test('dispatches a local-file request only for command/control click', () => {
    const tag = 'test-affine-local-file-link';
    if (!customElements.get(tag)) customElements.define(tag, AffineLink);
    const link = document.createElement(tag) as AffineLink;
    link.delta = {
      insert: 'Report',
      attributes: { link: '/tmp/report.pdf', localFileMode: 'link' },
    };
    const paths: string[] = [];
    link.addEventListener('affine-local-file-open', event => {
      paths.push((event as CustomEvent<{ path: string }>).detail.path);
    });

    link.openLink(new MouseEvent('click'));
    expect(paths).toEqual([]);
    link.openLink(new MouseEvent('click', { metaKey: true }));
    expect(paths).toEqual(['/tmp/report.pdf']);

    link.delta = {
      insert: 'Website',
      attributes: {
        link: 'https://example.com',
        // A legacy/stale attribute must not turn a web URL into a local file.
        localFileMode: 'preview',
      },
    };
    expect(link.localFilePath).toBeNull();
  });
});
