export type WorkspaceTodoRef = Readonly<{
  workspaceId: string;
  docId: string;
  blockId: string;
}>;

export type WorkspaceTodoItem = Readonly<{
  ref: WorkspaceTodoRef;
  text: string;
  checked: boolean;
  docTitle: string;
  editable: boolean;
  /** Calendar-only due date (YYYY-MM-DD), interpreted in Asia/Shanghai. */
  dueDate?: string;
  /** Exact due instant in epoch milliseconds. */
  dueAt?: number;
  dueTimezone?: string;
  /** Only exposed for checked tasks. */
  completedAt?: number;
  /** Ordinary document tags, or the owning Tag for a Tag Journal section. */
  documentTagIds: readonly string[];
  /** Present only when the Todo lives in a Tag Journal section document. */
  journal?: Readonly<{ ownerTagId: string; dateKey: string }>;
}>;

export type WorkspaceTodosCompleteness =
  | 'complete'
  | 'building'
  | 'failed'
  | 'truncated'
  | 'stale';

export type WorkspaceTodosQueryResult = {
  items: WorkspaceTodoItem[];
  completeness: WorkspaceTodosCompleteness;
  warning?: string;
  /** Documents whose previous rows must be redacted after an access error. */
  failClosedDocIds?: readonly string[];
  /** Documents whose last known rows must survive a transient source read. */
  preserveDocIds?: readonly string[];
};

export type WorkspaceTodoDocumentChange = Readonly<{
  docId: string;
  revision: number;
  /** Remove the previous rows before the authoritative per-document read. */
  removeImmediately: boolean;
}>;

export type WorkspaceTodoDocumentQueryResult =
  | { ok: true; items: WorkspaceTodoItem[] }
  | {
      ok: false;
      reason: 'sync-failed' | 'no-permission';
      /** Permission failures must not leave old document text rendered. */
      failClosed: boolean;
    };

export type WorkspaceTodoTab = 'open' | 'completed' | 'all';

export type WorkspaceTodoView = 'list' | 'date' | 'tag';

export type WorkspaceTodoDateGroupId =
  | 'overdue'
  | 'today'
  | 'tomorrow'
  | 'this-week'
  | 'later'
  | 'no-date'
  | 'completed';

export type WorkspaceTodoTagMeta = Readonly<{
  id: string;
  name: string;
  color?: string;
}>;

export type WorkspaceTodoGroup = Readonly<{
  id: string;
  label: string;
  color?: string;
  items: readonly WorkspaceTodoItem[];
}>;

export type WorkspaceTodoMutationResult =
  | { ok: true; item: WorkspaceTodoItem }
  | {
      ok: false;
      reason:
        | 'wrong-workspace'
        | 'missing-doc'
        | 'trashed-doc'
        | 'stale-block'
        | 'readonly'
        | 'no-permission'
        | 'sync-failed'
        | 'invalid-input';
    };

export type WorkspaceTodoUpdate = Readonly<{
  checked?: boolean;
  /** `null` clears the calendar-only due date. */
  dueDate?: string | null;
  /** `null` clears the exact due instant. */
  dueAt?: Readonly<{ timestamp: number; timezone?: string }> | null;
}>;
