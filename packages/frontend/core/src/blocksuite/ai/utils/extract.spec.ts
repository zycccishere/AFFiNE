import type { Store } from '@blocksuite/affine/store';
import { describe, expect, test } from 'vitest';

import { getMarkdownReplacementCompatibility } from './extract';

function mockStore(options?: {
  blocks?: Record<string, unknown[]>;
  models?: unknown[];
}) {
  const models = (options?.models ?? []) as Array<{
    children?: unknown[];
    flavour: string;
    parent?: unknown;
  }>;
  const page = { flavour: 'affine:page', children: [] as unknown[] };
  const note = {
    flavour: 'affine:note',
    parent: page,
    children: [] as unknown[],
  };
  page.children.push(note);
  for (const model of models) {
    model.children ??= [];
    if (model.flavour === 'affine:page' || model.parent) continue;
    const parent =
      model.flavour === 'affine:surface' || model.flavour === 'affine:note'
        ? page
        : note;
    model.parent = parent;
    parent.children.push(model);
  }
  return {
    getAllModels: () => models,
    getBlocksByFlavour: (flavour: string) => options?.blocks?.[flavour] ?? [],
  } as unknown as Store;
}

function listSiblings(entries: Array<{ order: number | null; type?: string }>) {
  const parent = { flavour: 'affine:note', children: [] as unknown[] };
  const models = entries.map(({ order, type = 'numbered' }) => ({
    flavour: 'affine:list',
    parent,
    props: { order, type },
  }));
  parent.children = models;
  return models;
}

function validTableProps(text: unknown = { toDelta: () => [] }) {
  return {
    rows: { row: { rowId: 'row', order: 'a0' } },
    columns: { column: { columnId: 'column', order: 'a0' } },
    cells: { 'row:column': { text } },
  };
}

describe('Markdown replacement compatibility', () => {
  test('accepts standard Markdown inline formatting', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: {},
          text: {
            toDelta: () => [
              { insert: 'bold', attributes: { bold: true } },
              { insert: 'code', attributes: { code: true } },
              {
                insert: 'linked label',
                attributes: { link: 'https://example.com' },
              },
              {
                insert: 'deleted words',
                attributes: { strike: true },
              },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: true,
      reasons: [],
    });
  });

  test.each([
    [
      'a paragraph with a trailing soft break',
      'affine:paragraph',
      'text',
      'a\n',
    ],
    ['a quote with a leading soft break', 'affine:paragraph', 'quote', '\na'],
    [
      'a list with consecutive soft breaks',
      'affine:list',
      'bulleted',
      'a\n\nb',
    ],
  ])(
    'rejects %s because Markdown changes its block structure',
    (_, flavour, type, insert) => {
      const doc = mockStore({
        models: [
          {
            flavour,
            props: {
              type,
              ...(flavour === 'affine:list' ? { order: null } : {}),
            },
            text: { toDelta: () => [{ insert }] },
          },
        ],
      });

      expect(getMarkdownReplacementCompatibility(doc)).toEqual({
        compatible: false,
        reasons: ['rich-text'],
      });
    }
  );

  test('allows a single soft break between body text', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: { type: 'text' },
          text: { toDelta: () => [{ insert: 'a\nb' }] },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: true,
      reasons: [],
    });
  });

  test.each([
    ['an empty delta', []],
    ['an empty insert', [{ insert: '' }]],
  ])('rejects a text paragraph with %s', (_, delta) => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: { type: 'text' },
          text: { toDelta: () => delta },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test('rejects an empty text paragraph nested under a list item', () => {
    const paragraph: {
      flavour: string;
      props: { type: string };
      text: { toDelta: () => never[] };
      children: unknown[];
      parent?: unknown;
    } = {
      flavour: 'affine:paragraph',
      props: { type: 'text' },
      text: { toDelta: () => [] },
      children: [],
    };
    const list = {
      flavour: 'affine:list',
      props: { type: 'bulleted', order: null },
      text: { toDelta: () => [{ insert: 'item' }] },
      children: [paragraph],
    };
    paragraph.parent = list;
    const doc = mockStore({ models: [list, paragraph] });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test.each(['', null, false, 42])(
    'rejects an inline LaTeX attribute without a non-empty string value: %j',
    latex => {
      const doc = mockStore({
        models: [
          {
            flavour: 'affine:paragraph',
            props: { type: 'text' },
            text: {
              toDelta: () => [{ insert: ' ', attributes: { latex } }],
            },
          },
        ],
      });

      expect(getMarkdownReplacementCompatibility(doc)).toEqual({
        compatible: false,
        reasons: ['rich-text'],
      });
    }
  );

  test.each([' leading', 'trailing ', ' '])(
    'rejects strikethrough whose content has Markdown-significant whitespace: %j',
    insert => {
      const doc = mockStore({
        models: [
          {
            flavour: 'affine:paragraph',
            props: { type: 'text' },
            text: {
              toDelta: () => [{ insert, attributes: { strike: true } }],
            },
          },
        ],
      });

      expect(getMarkdownReplacementCompatibility(doc)).toEqual({
        compatible: false,
        reasons: ['rich-text'],
      });
    }
  );

  test('rejects document references because page IDs cannot round-trip', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: {},
          text: {
            toDelta: () => [
              {
                insert: 'Referenced page',
                attributes: { reference: { pageId: 'doc-1' } },
              },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test('rejects rich inline attributes that Markdown export drops', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: {},
          text: {
            toDelta: () => [
              {
                insert: 'highlighted',
                attributes: { background: 'yellow' },
              },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test('rejects an empty link label when Markdown export degrades it', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: {},
          text: {
            toDelta: () => [
              {
                insert: '',
                attributes: { link: 'https://example.com' },
              },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test.each([
    ['empty', ''],
    ['non-string', 42],
  ])('rejects a %s active link target', (_, link) => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: {},
          text: {
            toDelta: () => [
              {
                insert: 'linked label',
                attributes: { link },
              },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test.each([
    'http://example.com',
    'https://example.com/path?q=one#two',
    'ftp://example.com',
  ])('rejects self-describing link %s', link => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: {},
          text: {
            toDelta: () => [
              {
                insert: link,
                attributes: { link },
              },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test('allows a link whose label differs from its target', () => {
    const link = 'https://example.com';
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: {},
          text: {
            toDelta: () => [
              { insert: 'Example website', attributes: { link } },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: true,
      reasons: [],
    });
  });

  test('rejects combined active link and code attributes in one delta', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: {},
          text: {
            toDelta: () => [
              {
                insert: 'linked code',
                attributes: {
                  code: true,
                  link: 'https://example.com',
                },
              },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test.each([
    ['bold', true],
    ['code', true],
    ['italic', true],
    ['link', 'https://example.com'],
    ['strike', true],
  ])('rejects inline LaTeX combined with active %s', (attribute, value) => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: {},
          text: {
            toDelta: () => [
              {
                insert: ' ',
                attributes: { latex: 'x', [attribute]: value },
              },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test('rejects adjacent inline LaTeX deltas because Markdown merges them', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: {},
          text: {
            toDelta: () => [
              { insert: ' ', attributes: { latex: 'a' } },
              { insert: ' ', attributes: { latex: 'b' } },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test('rejects footnotes because the generic Markdown path cannot restore them', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: {},
          text: {
            toDelta: () => [
              {
                insert: 'source',
                attributes: { footnote: { identifier: '1' } },
              },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test.each(['link', 'preview'])(
    'rejects active local-file %s extensions',
    localFileMode => {
      const doc = mockStore({
        models: [
          {
            flavour: 'affine:paragraph',
            props: {},
            text: {
              toDelta: () => [
                {
                  insert: '/Users/me/notes.md',
                  attributes: {
                    link: '/Users/me/notes.md',
                    localFileMode,
                  },
                },
              ],
            },
          },
        ],
      });

      expect(getMarkdownReplacementCompatibility(doc)).toEqual({
        compatible: false,
        reasons: ['rich-text'],
      });
    }
  );

  test('rejects excluded blocks and edgeless block content', () => {
    const doc = mockStore({
      blocks: {
        'affine:image': [{}],
      },
      models: [
        {
          flavour: 'affine:frame',
          parent: { flavour: 'affine:surface' },
          props: {},
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['image', 'unsupported-block', 'edgeless'],
    });
  });

  test('accepts one visible note and the known Markdown body flavours', () => {
    const doc = mockStore({
      blocks: {
        'affine:note': [{ model: { props: { displayMode: 'doc' } } }],
      },
      models: [
        { flavour: 'affine:page', props: {} },
        { flavour: 'affine:surface', props: {} },
        { flavour: 'affine:note', props: {} },
        { flavour: 'affine:paragraph', props: {} },
        { flavour: 'affine:list', props: {} },
        { flavour: 'affine:code', props: {} },
        { flavour: 'affine:divider', props: {} },
        { flavour: 'affine:latex', props: {} },
        {
          flavour: 'affine:table',
          props: validTableProps(),
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: true,
      reasons: [],
    });
  });

  test('rejects multiple page-visible notes because Markdown flattens them', () => {
    const doc = mockStore({
      blocks: {
        'affine:note': [
          { model: { props: { displayMode: 'doc' } } },
          { model: { props: { displayMode: 'both' } } },
        ],
      },
      models: [
        { flavour: 'affine:note', props: {} },
        { flavour: 'affine:note', props: {} },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['unsupported-block'],
    });
  });

  test('continues to reject an edgeless-only note', () => {
    const doc = mockStore({
      blocks: {
        'affine:note': [{ model: { props: { displayMode: 'edgeless' } } }],
      },
      models: [{ flavour: 'affine:note', props: {} }],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['edgeless'],
    });
  });

  test('rejects multiple surface blocks because later elements may be hidden', () => {
    const doc = mockStore({
      models: [
        { flavour: 'affine:surface', props: {} },
        { flavour: 'affine:surface', props: {} },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['unsupported-block'],
    });
  });

  test('rejects an unknown page body flavour until it is reviewed', () => {
    const doc = mockStore({
      models: [
        { flavour: 'affine:note', props: {} },
        {
          flavour: 'affine:future-content',
          parent: { flavour: 'affine:note' },
          props: {},
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['unsupported-block'],
    });
  });

  test('rejects Markdown-invisible block formatting and comments', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:paragraph',
          props: {
            textAlign: 'center',
            comments: { 'comment-1': true },
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['block-formatting'],
    });
  });

  test.each([
    ['collapsed heading', 'affine:paragraph', { type: 'h2', collapsed: true }],
    ['toggle list', 'affine:list', { type: 'toggle' }],
    [
      'checked state on a non-todo list',
      'affine:list',
      { type: 'bulleted', checked: true },
    ],
    [
      'non-boolean checked state on a non-todo list',
      'affine:list',
      { type: 'bulleted', checked: null },
    ],
  ])(
    'rejects %s metadata that Markdown does not preserve',
    (_, flavour, props) => {
      const doc = mockStore({ models: [{ flavour, props }] });

      expect(getMarkdownReplacementCompatibility(doc)).toEqual({
        compatible: false,
        reasons: ['block-formatting'],
      });
    }
  );

  test('accepts a standard numbered list sequence', () => {
    const doc = mockStore({
      models: listSiblings([{ order: 1 }, { order: 2 }]),
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: true,
      reasons: [],
    });
  });

  test('accepts the default unchecked state on a non-todo list', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:list',
          props: { type: 'bulleted', order: null, checked: false },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: true,
      reasons: [],
    });
  });

  test.each([
    ['custom restart', [{ order: 3 }]],
    ['discontinuous sequence', [{ order: 1 }, { order: 3 }]],
  ])('rejects a numbered list %s', (_, entries) => {
    const doc = mockStore({ models: listSiblings(entries) });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['block-formatting'],
    });
  });

  test('validates nested numbered list sequences independently', () => {
    const outer = listSiblings([{ order: 1 }]);
    const nested = listSiblings([{ order: 1 }, { order: 2 }]);
    (outer[0] as { children?: unknown[] }).children = nested;
    for (const model of nested) {
      (model as { parent: unknown }).parent = outer[0];
    }
    const doc = mockStore({ models: [...outer, ...nested] });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: true,
      reasons: [],
    });
  });

  test('accepts Markdown-preserved body topology under a list', () => {
    const paragraph: {
      flavour: string;
      props: Record<string, never>;
      children: unknown[];
      parent?: unknown;
    } = {
      flavour: 'affine:paragraph',
      props: {},
      children: [],
    };
    const list = {
      flavour: 'affine:list',
      props: { type: 'bulleted', order: null },
      children: [paragraph],
    };
    paragraph.parent = list;
    const doc = mockStore({ models: [list, paragraph] });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: true,
      reasons: [],
    });
  });

  test('rejects children under a paragraph because Markdown flattens them', () => {
    const child: {
      flavour: string;
      props: { type: string; order: null };
      children: unknown[];
      parent?: unknown;
    } = {
      flavour: 'affine:list',
      props: { type: 'bulleted', order: null },
      children: [],
    };
    const paragraph = {
      flavour: 'affine:paragraph',
      props: {},
      children: [child],
    };
    child.parent = paragraph;
    const doc = mockStore({ models: [paragraph, child] });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['unsupported-block'],
    });
  });

  test('rejects callouts as unsupported Markdown extension blocks', () => {
    const doc = mockStore({
      models: [{ flavour: 'affine:callout', props: {} }],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['unsupported-block'],
    });
  });

  test('checks rich text inside table cells', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:table',
          props: {
            ...validTableProps({
              toDelta: () => [
                {
                  attributes: { mention: { member: 'user-1' } },
                },
              ],
            }),
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test.each([' leading', 'trailing ', ' '])(
    'rejects table cell whitespace that GFM trims: %j',
    insert => {
      const doc = mockStore({
        models: [
          {
            flavour: 'affine:table',
            props: validTableProps({
              toDelta: () => [{ insert }],
            }),
          },
        ],
      });

      expect(getMarkdownReplacementCompatibility(doc)).toEqual({
        compatible: false,
        reasons: ['rich-text'],
      });
    }
  );

  test('allows a truly empty table cell', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:table',
          props: validTableProps({ toDelta: () => [] }),
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: true,
      reasons: [],
    });
  });

  test('rejects customized table layout', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:table',
          props: {
            ...validTableProps(),
            columns: {
              column: { columnId: 'column', order: 'a0', width: 320 },
            },
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['block-formatting'],
    });
  });

  test.each([
    ['empty matrix', { rows: {}, columns: {}, cells: {} }],
    [
      'mismatched row key',
      {
        ...validTableProps(),
        rows: { row: { rowId: 'other-row', order: 'a0' } },
      },
    ],
    [
      'missing cell',
      {
        ...validTableProps(),
        cells: {},
      },
    ],
    [
      'orphan cell',
      {
        ...validTableProps(),
        cells: {
          ...validTableProps().cells,
          'other-row:column': { text: { toDelta: () => [] } },
        },
      },
    ],
    [
      'malformed cell',
      {
        ...validTableProps(),
        cells: { 'row:column': { text: null } },
      },
    ],
  ])('rejects a table with an %s', (_, props) => {
    const doc = mockStore({
      models: [{ flavour: 'affine:table', props }],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['block-formatting'],
    });
  });

  test('allows Markdown-default code display flags', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:code',
          props: { preview: false, lineNumber: true, collapsed: false },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: true,
      reasons: [],
    });
  });

  test('rejects inline attributes inside code text', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:code',
          props: {},
          text: {
            toDelta: () => [
              { insert: 'const value = 1;', attributes: { bold: true } },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['rich-text'],
    });
  });

  test('allows inactive inline attributes inside code text', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:code',
          props: {},
          text: {
            toDelta: () => [
              {
                insert: 'const value = 1;',
                attributes: { bold: false, link: null },
              },
            ],
          },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: true,
      reasons: [],
    });
  });

  test.each(['preview', 'collapsed'])(
    'rejects enabled code %s metadata',
    property => {
      const doc = mockStore({
        models: [
          {
            flavour: 'affine:code',
            props: { [property]: true },
          },
        ],
      });

      expect(getMarkdownReplacementCompatibility(doc)).toEqual({
        compatible: false,
        reasons: ['block-formatting'],
      });
    }
  );

  test('rejects explicitly disabled code line numbers', () => {
    const doc = mockStore({
      models: [
        {
          flavour: 'affine:code',
          props: { lineNumber: false },
        },
      ],
    });

    expect(getMarkdownReplacementCompatibility(doc)).toEqual({
      compatible: false,
      reasons: ['block-formatting'],
    });
  });
});
