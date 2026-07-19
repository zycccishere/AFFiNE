import { type Store, Text } from '@blocksuite/affine/store';

export type LocalWorkspaceToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export type LocalWorkspaceToolExecutor = (input: {
  workspaceId: string;
  toolName: string;
  args: Record<string, unknown>;
}) => Promise<LocalWorkspaceToolResult>;

export type LocalWorkspaceDocumentAccess = {
  searchTagJournal: (workspaceId: string, query: string) => Promise<unknown>;
  readDocument: (workspaceId: string, docId: string) => Promise<unknown>;
};

type TextLocation =
  | { kind: 'block-text'; blockId: string }
  | { kind: 'table-cell'; blockId: string; cellId: string };

type StoredMatch = {
  workspaceId: string;
  docId: string;
  location: TextLocation;
  start: number;
  end: number;
  expectedText: string;
  blockTextSnapshot: string;
  expiresAt: number;
};

type TextTarget = {
  location: TextLocation;
  text: Text;
};

const MAX_QUERY_LENGTH = 4096;
const MAX_REPLACEMENT_LENGTH = 64 * 1024;
const MAX_MATCHES = 100;
const MAX_SCANNED_CHARS = 2 * 1024 * 1024;
const MATCH_TTL_MS = 10 * 60 * 1000;
const CONTEXT_CHARS = 80;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textResult(value: unknown, isError = false): LocalWorkspaceToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(value) }],
  };
}

function errorResult(code: string, message: string) {
  return textResult({ error: { code, message } }, true);
}

function requiredString(
  args: Record<string, unknown>,
  name: string,
  maxLength: number,
  allowEmpty = false
) {
  const value = args[name];
  if (
    typeof value !== 'string' ||
    value.length > maxLength ||
    (!allowEmpty && value.length === 0)
  ) {
    throw new Error(`${name} must be a valid string.`);
  }
  return value;
}

function collectTextTargets(store: Store): TextTarget[] {
  const targets: TextTarget[] = [];
  const seen = new Set<Text>();
  for (const model of store.getAllModels()) {
    const props = asRecord(model.props);
    const blockText = props?.text;
    if (blockText instanceof Text && !seen.has(blockText)) {
      seen.add(blockText);
      targets.push({
        location: { kind: 'block-text', blockId: model.id },
        text: blockText,
      });
    }

    const cells = asRecord(props?.cells);
    if (!cells) continue;
    for (const [cellId, rawCell] of Object.entries(cells)) {
      const cellText = asRecord(rawCell)?.text;
      if (!(cellText instanceof Text) || seen.has(cellText)) continue;
      seen.add(cellText);
      targets.push({
        location: { kind: 'table-cell', blockId: model.id, cellId },
        text: cellText,
      });
    }
  }
  return targets;
}

function resolveTextTarget(store: Store, location: TextLocation) {
  const model = store.getBlock(location.blockId)?.model;
  const props = asRecord(model?.props);
  if (location.kind === 'block-text') {
    return props?.text instanceof Text ? props.text : null;
  }
  const cell = asRecord(asRecord(props?.cells)?.[location.cellId]);
  return cell?.text instanceof Text ? cell.text : null;
}

export class LocalWorkspaceTextToolExecutor {
  private readonly matches = new Map<string, StoredMatch>();

  constructor(
    private readonly getStore: (
      workspaceId: string,
      docId: string
    ) => Store | null,
    private readonly now: () => number = Date.now,
    private readonly createId: () => string = () => crypto.randomUUID(),
    private readonly documentAccess?: LocalWorkspaceDocumentAccess
  ) {}

  readonly execute: LocalWorkspaceToolExecutor = async input => {
    try {
      if (input.toolName === 'find_text') {
        return this.findText(input.workspaceId, input.args);
      }
      if (input.toolName === 'replace_text') {
        return this.replaceText(input.workspaceId, input.args);
      }
      if (input.toolName === 'search_tag_journal') {
        const query = requiredString(input.args, 'query', MAX_QUERY_LENGTH);
        if (!this.documentAccess) {
          return errorResult(
            'LOCAL_SEARCH_UNAVAILABLE',
            'Local Tag Journal search is unavailable in this workspace.'
          );
        }
        return textResult(
          await this.documentAccess.searchTagJournal(input.workspaceId, query)
        );
      }
      if (input.toolName === 'read_local_document') {
        const docId = requiredString(input.args, 'docId', 512);
        if (!this.documentAccess) {
          return errorResult(
            'LOCAL_READ_UNAVAILABLE',
            'Local document reading is unavailable in this workspace.'
          );
        }
        return textResult(
          await this.documentAccess.readDocument(input.workspaceId, docId)
        );
      }
      return errorResult(
        'UNSUPPORTED_TOOL',
        `Unsupported local document tool: ${input.toolName}`
      );
    } catch (error) {
      return errorResult(
        'INVALID_ARGUMENT',
        error instanceof Error ? error.message : 'Invalid tool arguments.'
      );
    }
  };

  private pruneMatches(docId?: string) {
    const now = this.now();
    for (const [matchId, match] of this.matches) {
      if (match.expiresAt <= now || match.docId === docId) {
        this.matches.delete(matchId);
      }
    }
  }

  private findText(
    workspaceId: string,
    args: Record<string, unknown>
  ): LocalWorkspaceToolResult {
    const docId = requiredString(args, 'docId', 512);
    const query = requiredString(args, 'text', MAX_QUERY_LENGTH);
    const store = this.getStore(workspaceId, docId);
    if (!store) {
      return errorResult(
        'DOCUMENT_NOT_AVAILABLE',
        'The requested local document is not loaded in this workspace.'
      );
    }

    this.pruneMatches(docId);
    const matches: Array<Record<string, unknown>> = [];
    let totalMatches = 0;
    let scannedChars = 0;
    let truncated = false;

    outer: for (const target of collectTextTargets(store)) {
      const blockText = target.text.toString();
      scannedChars += blockText.length;
      if (scannedChars > MAX_SCANNED_CHARS) {
        truncated = true;
        break;
      }
      let searchFrom = 0;
      while (searchFrom <= blockText.length - query.length) {
        const start = blockText.indexOf(query, searchFrom);
        if (start === -1) break;
        const end = start + query.length;
        totalMatches++;
        if (matches.length >= MAX_MATCHES) {
          truncated = true;
          break outer;
        }
        const matchId = this.createId();
        this.matches.set(matchId, {
          workspaceId,
          docId,
          location: target.location,
          start,
          end,
          expectedText: query,
          blockTextSnapshot: blockText,
          expiresAt: this.now() + MATCH_TTL_MS,
        });
        matches.push({
          matchId,
          blockId: target.location.blockId,
          field:
            target.location.kind === 'block-text'
              ? 'text'
              : `table-cell:${target.location.cellId}`,
          start,
          end,
          before: blockText.slice(Math.max(0, start - CONTEXT_CHARS), start),
          match: query,
          after: blockText.slice(end, end + CONTEXT_CHARS),
        });
        searchFrom = start + Math.max(1, query.length);
      }
    }

    return textResult({
      docId,
      query,
      matches,
      totalMatches,
      truncated,
      instruction:
        matches.length > 1
          ? 'Multiple matches were found. Select the intended matchId from its surrounding context; if the user intent is ambiguous, ask before editing.'
          : undefined,
    });
  }

  private replaceText(
    workspaceId: string,
    args: Record<string, unknown>
  ): LocalWorkspaceToolResult {
    const docId = requiredString(args, 'docId', 512);
    const matchId = requiredString(args, 'matchId', 512);
    const expectedText = requiredString(args, 'expectedText', MAX_QUERY_LENGTH);
    const replacement = requiredString(
      args,
      'replacement',
      MAX_REPLACEMENT_LENGTH,
      true
    );
    if (replacement.includes('\r')) {
      return errorResult(
        'INVALID_REPLACEMENT',
        'Replacement text must use line feeds instead of carriage returns.'
      );
    }

    const match = this.matches.get(matchId);
    if (!match || match.workspaceId !== workspaceId || match.docId !== docId) {
      return errorResult(
        'MATCH_NOT_FOUND',
        'The matchId is unknown. Call find_text again before replacing.'
      );
    }
    if (match.expiresAt <= this.now()) {
      this.matches.delete(matchId);
      return errorResult(
        'MATCH_EXPIRED',
        'The match expired. Call find_text again before replacing.'
      );
    }
    if (match.expectedText !== expectedText) {
      return errorResult(
        'EXPECTED_TEXT_MISMATCH',
        'expectedText does not match the text associated with matchId.'
      );
    }

    const store = this.getStore(workspaceId, docId);
    if (!store) {
      return errorResult(
        'DOCUMENT_NOT_AVAILABLE',
        'The requested local document is no longer loaded.'
      );
    }
    if (store.readonly) {
      return errorResult(
        'DOCUMENT_READ_ONLY',
        'The requested local document is read-only.'
      );
    }
    const text = resolveTextTarget(store, match.location);
    const currentText = text?.toString();
    if (
      !text ||
      currentText !== match.blockTextSnapshot ||
      currentText.slice(match.start, match.end) !== expectedText
    ) {
      this.matches.delete(matchId);
      return errorResult(
        'MATCH_CONFLICT',
        'The document changed after find_text. No change was made; call find_text again.'
      );
    }

    if (expectedText === replacement) {
      this.matches.delete(matchId);
      return textResult({
        docId,
        matchId,
        blockId: match.location.blockId,
        changed: false,
      });
    }

    const deltas = text.sliceToDelta(match.start, match.end);
    // Match normal editor replacement behavior by inheriting the formatting
    // at the beginning of the selected range.
    const attributes = asRecord(deltas[0]?.attributes) ?? undefined;
    store.captureSync();
    try {
      text.replace(match.start, expectedText.length, replacement, attributes);
    } finally {
      store.captureSync();
    }
    this.pruneMatches(docId);
    return textResult({
      docId,
      matchId,
      blockId: match.location.blockId,
      changed: true,
      replaced: expectedText,
      replacement,
    });
  }
}
