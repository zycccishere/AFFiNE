import { WorkspaceImpl } from '@affine/core/modules/workspace/impls/workspace';
import { getSurfaceBlock } from '@blocksuite/affine/blocks/surface';
import {
  DatabaseBlockModel,
  EmbedLinkedDocModel,
  EmbedSyncedDocModel,
  ImageBlockModel,
  NoteBlockModel,
  NoteDisplayMode,
} from '@blocksuite/affine/model';
import {
  embedSyncedDocMiddleware,
  MarkdownAdapter,
  titleMiddleware,
} from '@blocksuite/affine/shared/adapters';
import {
  getImageSelectionsCommand,
  getSelectedBlocksCommand,
} from '@blocksuite/affine/shared/commands';
import { DocModeProvider } from '@blocksuite/affine/shared/services';
import {
  getBlockProps,
  isInsideEdgelessEditor,
  matchModels,
} from '@blocksuite/affine/shared/utils';
import { BlockStdScope, type EditorHost } from '@blocksuite/affine/std';
import {
  GfxControllerIdentifier,
  GfxPrimitiveElementModel,
} from '@blocksuite/affine/std/gfx';
import type { BlockModel, DocSnapshot, Store } from '@blocksuite/affine/store';
import { Slice, toDraftModel } from '@blocksuite/affine/store';
import { getElementProps } from '@blocksuite/affine-block-root';
import { Doc as YDoc } from 'yjs';

import { getStoreManager } from '../../manager/store';
import type { ChatContextValue } from '../components/ai-chat-content';
import { isAttachment } from './attachment';
import { isImage } from './image';
import {
  getSelectedAttachments,
  getSelectedImagesAsBlobs,
  getSelectedTextContent,
  selectedToCanvas,
} from './selection-utils';

export type MarkdownReplacementCompatibility = {
  compatible: boolean;
  reasons: Array<
    | 'block-formatting'
    | 'database'
    | 'edgeless'
    | 'image'
    | 'rich-text'
    | 'unsupported-block'
  >;
};

const MARKDOWN_ROUND_TRIP_INLINE_ATTRIBUTES = new Set([
  'bold',
  'code',
  'italic',
  'latex',
  'link',
  'strike',
]);

const MARKDOWN_SAFE_CONTAINER_BLOCK_FLAVOURS = new Set([
  'affine:page',
  'affine:note',
  'affine:surface',
]);

// Keep this list explicit so new block types fail closed until their local
// Markdown round-trip behavior has been reviewed.
const MARKDOWN_SAFE_BODY_BLOCK_FLAVOURS = new Set([
  'affine:paragraph',
  'affine:list',
  'affine:code',
  'affine:divider',
  'affine:latex',
  'affine:table',
]);

const MARKDOWN_SAFE_PARENT_FLAVOURS: Record<string, ReadonlySet<string>> = {
  'affine:surface': new Set(['affine:page']),
  'affine:note': new Set(['affine:page']),
  'affine:paragraph': new Set(['affine:note', 'affine:list']),
  'affine:list': new Set(['affine:note', 'affine:list']),
  'affine:code': new Set(['affine:note', 'affine:list']),
  'affine:divider': new Set(['affine:note', 'affine:list']),
  'affine:latex': new Set(['affine:note', 'affine:list']),
  'affine:table': new Set(['affine:note']),
};

const MARKDOWN_SAFE_CHILD_FLAVOURS: Record<string, ReadonlySet<string>> = {
  'affine:page': new Set(['affine:surface', 'affine:note']),
  'affine:surface': new Set(),
  'affine:note': MARKDOWN_SAFE_BODY_BLOCK_FLAVOURS,
  'affine:paragraph': new Set(),
  'affine:list': new Set([
    'affine:paragraph',
    'affine:list',
    'affine:code',
    'affine:divider',
    'affine:latex',
  ]),
  'affine:code': new Set(),
  'affine:divider': new Set(),
  'affine:latex': new Set(),
  'affine:table': new Set(),
};

type MarkdownTextLike = {
  toDelta(): Array<{
    attributes?: Record<string, unknown>;
    insert?: unknown;
  }>;
};

function isActiveInlineAttribute(value: unknown) {
  return value !== null && value !== undefined && value !== false;
}

function hasActiveInlineAttributes(text: MarkdownTextLike | undefined) {
  return !!text
    ?.toDelta()
    .some(delta =>
      Object.values(delta.attributes ?? {}).some(isActiveInlineAttribute)
    );
}

function hasUnsupportedInlineFormatting(text: MarkdownTextLike | undefined) {
  const deltas = text?.toDelta() ?? [];
  return deltas.some((delta, index) => {
    const attributes = delta.attributes ?? {};
    if (
      Object.hasOwn(attributes, 'latex') &&
      (typeof attributes.latex !== 'string' || attributes.latex.length === 0)
    ) {
      return true;
    }
    if (isActiveInlineAttribute(attributes.localFileMode)) {
      return true;
    }
    if (
      isActiveInlineAttribute(attributes.latex) &&
      Object.entries(attributes).some(
        ([key, value]) => key !== 'latex' && isActiveInlineAttribute(value)
      )
    ) {
      return true;
    }
    if (
      index > 0 &&
      isActiveInlineAttribute(attributes.latex) &&
      isActiveInlineAttribute(deltas[index - 1]?.attributes?.latex)
    ) {
      return true;
    }
    if (
      isActiveInlineAttribute(attributes.strike) &&
      typeof delta.insert === 'string' &&
      (/^\s/.test(delta.insert) || /\s$/.test(delta.insert))
    ) {
      return true;
    }
    if (
      Object.hasOwn(attributes, 'link') &&
      isActiveInlineAttribute(attributes.link) &&
      (typeof attributes.link !== 'string' || attributes.link.length === 0)
    ) {
      return true;
    }
    if (
      typeof attributes.link === 'string' &&
      !attributes.localFileMode &&
      (delta.insert === '' || delta.insert === attributes.link)
    ) {
      return true;
    }
    if (
      isActiveInlineAttribute(attributes.link) &&
      isActiveInlineAttribute(attributes.code)
    ) {
      return true;
    }
    return Object.entries(attributes).some(
      ([key, value]) =>
        isActiveInlineAttribute(value) &&
        !MARKDOWN_ROUND_TRIP_INLINE_ATTRIBUTES.has(key)
    );
  });
}

function hasMarkdownStructuralLineBreaks(text: MarkdownTextLike | undefined) {
  const content = (text?.toDelta() ?? [])
    .map(delta => (typeof delta.insert === 'string' ? delta.insert : ''))
    .join('');
  return (
    content.startsWith('\n') ||
    content.endsWith('\n') ||
    content.includes('\n\n')
  );
}

function isMarkdownInvisibleEmptyTextParagraph(model: BlockModel) {
  if (
    model.flavour !== 'affine:paragraph' ||
    (model.props as Record<string, unknown>).type !== 'text'
  ) {
    return false;
  }
  return (model.text?.toDelta() ?? []).every(
    delta => typeof delta.insert !== 'string' || delta.insert.length === 0
  );
}

function hasMarkdownTrimmedTableCellWhitespace(
  text: MarkdownTextLike | undefined
) {
  const content = (text?.toDelta() ?? [])
    .map(delta => (typeof delta.insert === 'string' ? delta.insert : ''))
    .join('');
  return (
    content.length > 0 && (/^[\t ]/.test(content) || /[\t ]$/.test(content))
  );
}

function hasActiveComments(value: unknown) {
  return (
    !!value &&
    typeof value === 'object' &&
    Object.values(value).some(comment => comment === true)
  );
}

function hasUnsupportedBlockFormatting(model: BlockModel) {
  const props = model.props as Record<string, unknown>;
  if (
    hasActiveComments(props.comments) ||
    (props.textAlign !== undefined && props.textAlign !== null)
  ) {
    return true;
  }
  if (model.flavour === 'affine:paragraph' && props.collapsed === true) {
    return true;
  }
  if (model.flavour === 'affine:list') {
    return (
      props.collapsed === true ||
      (props.type !== 'numbered' &&
        props.order !== undefined &&
        props.order !== null) ||
      (props.type !== 'todo' &&
        props.checked !== undefined &&
        props.checked !== false) ||
      props.type === 'toggle'
    );
  }
  if (model.flavour === 'affine:code') {
    return (
      props.wrap === true ||
      (typeof props.caption === 'string' && props.caption.length > 0) ||
      props.preview === true ||
      props.lineNumber === false ||
      props.collapsed === true
    );
  }
  if (model.flavour === 'affine:table') {
    const rows = Object.values(
      (props.rows as Record<string, Record<string, unknown>> | undefined) ?? {}
    );
    const columns = Object.values(
      (props.columns as Record<string, Record<string, unknown>> | undefined) ??
        {}
    );
    return (
      rows.some(row => row.backgroundColor !== undefined) ||
      columns.some(
        column =>
          column.backgroundColor !== undefined || column.width !== undefined
      )
    );
  }
  return false;
}

function hasUnsupportedBlockTopology(model: BlockModel) {
  if (model.flavour === 'affine:page') {
    if (model.parent) return true;
  } else {
    const allowedParents = MARKDOWN_SAFE_PARENT_FLAVOURS[model.flavour];
    if (!allowedParents?.has(model.parent?.flavour ?? '')) return true;
  }

  const allowedChildren = MARKDOWN_SAFE_CHILD_FLAVOURS[model.flavour];
  return (
    !allowedChildren ||
    model.children.some(child => !allowedChildren.has(child.flavour))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function tableHasInvalidMatrix(model: BlockModel) {
  if (model.flavour !== 'affine:table') return false;
  const props = model.props as Record<string, unknown>;
  const rows = props.rows;
  const columns = props.columns;
  const cells = props.cells;
  if (!isRecord(rows) || !isRecord(columns) || !isRecord(cells)) {
    return true;
  }

  const rowEntries = Object.entries(rows);
  const columnEntries = Object.entries(columns);
  const cellEntries = Object.entries(cells);
  if (rowEntries.length === 0 || columnEntries.length === 0) return true;
  if (
    rowEntries.some(
      ([key, row]) =>
        !isRecord(row) ||
        row.rowId !== key ||
        typeof row.order !== 'string' ||
        row.order.length === 0
    ) ||
    columnEntries.some(
      ([key, column]) =>
        !isRecord(column) ||
        column.columnId !== key ||
        typeof column.order !== 'string' ||
        column.order.length === 0
    ) ||
    new Set(rowEntries.map(([, row]) => isRecord(row) && row.order)).size !==
      rowEntries.length ||
    new Set(columnEntries.map(([, column]) => isRecord(column) && column.order))
      .size !== columnEntries.length
  ) {
    return true;
  }

  const expectedCellKeys = new Set(
    rowEntries.flatMap(([rowId]) =>
      columnEntries.map(([columnId]) => `${rowId}:${columnId}`)
    )
  );
  return (
    cellEntries.length !== expectedCellKeys.size ||
    cellEntries.some(
      ([key, cell]) =>
        !expectedCellKeys.has(key) ||
        !isRecord(cell) ||
        !isRecord(cell.text) ||
        typeof cell.text.toDelta !== 'function'
    )
  );
}

function hasUnsupportedNumberedListOrdering(models: BlockModel[]) {
  return models.some(model => {
    const props = model.props as Record<string, unknown>;
    if (model.flavour !== 'affine:list' || props.type !== 'numbered') {
      return false;
    }

    const siblings = model.parent?.children;
    const index = siblings?.indexOf(model) ?? -1;
    if (
      !siblings ||
      index < 0 ||
      typeof props.order !== 'number' ||
      !Number.isInteger(props.order)
    ) {
      return true;
    }

    let expectedOrder = 1;
    for (let siblingIndex = index - 1; siblingIndex >= 0; siblingIndex--) {
      const sibling = siblings[siblingIndex];
      if (
        sibling.flavour !== 'affine:list' ||
        (sibling.props as Record<string, unknown>).type !== 'numbered'
      ) {
        break;
      }
      expectedOrder++;
    }
    return props.order !== expectedOrder;
  });
}

function tableHasUnsupportedInlineFormatting(model: BlockModel) {
  if (model.flavour !== 'affine:table') return false;
  const props = model.props as Record<string, unknown>;
  const cells =
    (props.cells as Record<string, { text?: MarkdownTextLike }> | undefined) ??
    {};
  return Object.values(cells).some(
    cell =>
      hasUnsupportedInlineFormatting(cell.text) ||
      hasMarkdownTrimmedTableCellWhitespace(cell.text)
  );
}

/**
 * Reports whether the current local Markdown extractor covers every document
 * body block that the server's Markdown replacement path supports. This is a
 * coverage check, not a claim that Markdown preserves BlockSuite IDs or other
 * internal metadata losslessly.
 */
export function getMarkdownReplacementCompatibility(
  doc: Store
): MarkdownReplacementCompatibility {
  const reasons = new Set<
    MarkdownReplacementCompatibility['reasons'][number]
  >();
  const models = doc.getAllModels();
  const noteBlocks = doc.getBlocksByFlavour('affine:note');
  if (doc.getBlocksByFlavour('affine:image').length > 0) {
    reasons.add('image');
  }
  if (doc.getBlocksByFlavour('affine:database').length > 0) {
    reasons.add('database');
  }
  if (
    doc.getBlocksByFlavour('affine:data-view').length > 0 ||
    doc.getBlocksByFlavour('affine:surface-ref').length > 0 ||
    models.some(
      model =>
        model.flavour === 'affine:attachment' ||
        model.flavour === 'affine:bookmark' ||
        model.flavour === 'affine:callout' ||
        model.flavour.startsWith('affine:embed-')
    ) ||
    models.some(
      model =>
        !MARKDOWN_SAFE_CONTAINER_BLOCK_FLAVOURS.has(model.flavour) &&
        !MARKDOWN_SAFE_BODY_BLOCK_FLAVOURS.has(model.flavour)
    ) ||
    models.some(hasUnsupportedBlockTopology) ||
    models.filter(model => model.flavour === 'affine:surface').length > 1 ||
    noteBlocks.filter(
      note =>
        (note.model as NoteBlockModel).props.displayMode !==
        NoteDisplayMode.EdgelessOnly
    ).length > 1
  ) {
    reasons.add('unsupported-block');
  }
  if (
    models.some(
      model =>
        (model.flavour === 'affine:code'
          ? hasActiveInlineAttributes(model.text)
          : hasUnsupportedInlineFormatting(model.text)) ||
        ((model.flavour === 'affine:paragraph' ||
          model.flavour === 'affine:list') &&
          hasMarkdownStructuralLineBreaks(model.text)) ||
        isMarkdownInvisibleEmptyTextParagraph(model) ||
        tableHasUnsupportedInlineFormatting(model)
    )
  ) {
    reasons.add('rich-text');
  }
  if (
    models.some(hasUnsupportedBlockFormatting) ||
    hasUnsupportedNumberedListOrdering(models) ||
    models.some(tableHasInvalidMatrix)
  ) {
    reasons.add('block-formatting');
  }
  if (
    noteBlocks.some(
      note =>
        (note.model as NoteBlockModel).props.displayMode ===
        NoteDisplayMode.EdgelessOnly
    ) ||
    (getSurfaceBlock(doc)?.elementModels.length ?? 0) > 0 ||
    models.some(
      model =>
        model.parent?.flavour === 'affine:surface' ||
        (model.parent?.role === 'root' &&
          model.flavour !== 'affine:note' &&
          model.flavour !== 'affine:surface')
    )
  ) {
    reasons.add('edgeless');
  }
  return { compatible: reasons.size === 0, reasons: [...reasons] };
}

export async function extractSelectedContent(
  host: EditorHost
): Promise<Partial<ChatContextValue> | null> {
  const docModeService = host.std.get(DocModeProvider);
  const mode = docModeService.getEditorMode() || 'page';
  if (mode === 'edgeless') {
    return await extractEdgelessSelected(host);
  } else {
    return await extractPageSelected(host);
  }
}

async function extractEdgelessSelected(
  host: EditorHost
): Promise<Partial<ChatContextValue> | null> {
  if (!isInsideEdgelessEditor(host)) return null;
  const gfx = host.std.get(GfxControllerIdentifier);
  const selectedElements = gfx.selection.selectedElements;

  let snapshot: DocSnapshot | null = null;
  let markdown = '';
  const attachments: ChatContextValue['attachments'] = [];
  const images: File[] = [];
  const docs: ChatContextValue['docs'] = [];

  if (selectedElements.length) {
    const transformer = host.store.getTransformer();
    const markdownAdapter = new MarkdownAdapter(
      transformer,
      host.store.provider
    );
    const collection = new WorkspaceImpl({
      id: 'AI_EXTRACT',
      rootDoc: new YDoc({ guid: 'AI_EXTRACT' }),
    });
    collection.meta.initialize();

    let needSnapshot = false;
    let needMarkdown = false;
    try {
      const fragmentDoc = collection.createDoc();
      const fragment = fragmentDoc.getStore();
      fragmentDoc.load();

      const rootId = fragment.addBlock('affine:page');
      fragment.addBlock('affine:surface', {}, rootId);
      const noteId = fragment.addBlock('affine:note', {}, rootId);
      const surface = getSurfaceBlock(fragment);
      if (!surface) {
        throw new Error('Failed to get surface block');
      }

      for (const element of selectedElements) {
        if (element instanceof NoteBlockModel) {
          needMarkdown = true;
          for (const child of element.children) {
            const props = getBlockProps(child);
            fragment.addBlock(child.flavour, props, noteId);
          }
        } else if (isAttachment(element)) {
          const { name, sourceId } = element.props;
          if (name && sourceId) {
            attachments.push({ name, sourceId });
          }
        } else if (isImage(element)) {
          const { sourceId } = element.props;
          if (sourceId) {
            const blob = await host.store.blobSync.get(sourceId);
            if (blob) {
              images.push(new File([blob], sourceId));
            }
          }
        } else if (element instanceof GfxPrimitiveElementModel) {
          needSnapshot = true;
          const props = getElementProps(element, new Map());
          surface.addElement(props);
        } else if (
          element instanceof EmbedSyncedDocModel ||
          element instanceof EmbedLinkedDocModel
        ) {
          const docId = element.props.pageId;
          docs.push(docId);
        }
      }

      if (needSnapshot) {
        snapshot = transformer.docToSnapshot(fragment) ?? null;
      }
      if (needMarkdown) {
        markdown = (await markdownAdapter.fromDoc(fragment))?.file ?? '';
      }
    } finally {
      collection.dispose();
    }
  }

  const canvas = await selectedToCanvas(host);
  if (!canvas) return null;

  const blob: Blob | null = await new Promise(resolve =>
    canvas.toBlob(resolve)
  );
  if (!blob) return null;

  return {
    images: [new File([blob], 'selected.png'), ...images],
    snapshot: snapshot ? JSON.stringify(snapshot) : null,
    combinedElementsMarkdown: markdown.length ? markdown : null,
    attachments,
    docs,
  };
}

async function extractPageSelected(
  host: EditorHost
): Promise<Partial<ChatContextValue> | null> {
  const text = await getSelectedTextContent(host, 'plain-text');
  const images = await getSelectedImagesAsBlobs(host);
  const attachments = await getSelectedAttachments(host);
  const hasText = text.length > 0;
  const hasImages = images.length > 0;

  if (hasText && !hasImages) {
    const markdown = await getSelectedTextContent(host, 'markdown');
    return {
      quote: text,
      markdown: markdown,
      attachments,
    };
  } else if (!hasText && hasImages && images.length === 1) {
    host.command
      .chain()
      .tryAll(chain => [chain.pipe(getImageSelectionsCommand)])
      .pipe(getSelectedBlocksCommand, {
        types: ['image'],
      })
      .run();
    return {
      attachments,
      images,
    };
  } else {
    const markdown =
      (await getSelectedTextContent(host, 'markdown')).trim() || '';
    return {
      quote: text,
      markdown,
      images,
      attachments,
    };
  }
}

export async function extractMarkdownFromDoc(doc: Store): Promise<string> {
  const std = new BlockStdScope({
    store: doc,
    extensions: getStoreManager().config.init().value.get('store'),
  });
  const transformer = await getTransformer(doc);
  const adapter = new MarkdownAdapter(transformer, std.provider);
  const blockModels = getNoteBlockModels(doc);
  const textModels = blockModels.filter(
    model => !matchModels(model, [ImageBlockModel, DatabaseBlockModel])
  );
  const drafts = textModels.map(toDraftModel);
  const slice = Slice.fromModels(doc, drafts);

  const snapshot = transformer.sliceToSnapshot(slice);
  if (!snapshot) {
    throw new Error('Failed to extract markdown, snapshot is undefined');
  }
  const content = await adapter.fromSliceSnapshot({
    snapshot,
    assets: transformer.assetsManager,
  });
  return content.file;
}

function getNoteBlockModels(doc: Store) {
  const notes = doc
    .getBlocksByFlavour('affine:note')
    .filter(
      note =>
        (note.model as NoteBlockModel).props.displayMode !==
        NoteDisplayMode.EdgelessOnly
    )
    .map(note => note.model as NoteBlockModel);
  const blockModels = notes.reduce((acc, note) => {
    acc.push(...note.children);
    return acc;
  }, [] as BlockModel[]);
  return blockModels;
}

async function getTransformer(doc: Store) {
  return doc.getTransformer([
    titleMiddleware(doc.workspace.meta.docMetas),
    embedSyncedDocMiddleware('content'),
  ]);
}
