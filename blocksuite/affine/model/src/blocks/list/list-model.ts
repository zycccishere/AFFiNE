import type { Store, Text } from '@blocksuite/store';
import {
  BlockModel,
  BlockSchemaExtension,
  defineBlockSchema,
} from '@blocksuite/store';

import type { TextAlign } from '../../consts';
import type { BlockMeta } from '../../utils/types';

// `toggle` type has been deprecated, do not use it
export type ListType = 'bulleted' | 'numbered' | 'todo' | 'toggle';

export type ListProps = {
  type: ListType;
  text: Text;
  textAlign?: TextAlign;
  checked: boolean;
  /** Calendar-only due date. This is intentionally not a timestamp. */
  dueDate?: string;
  /** Exact due instant in epoch milliseconds. Mutually exclusive with dueDate. */
  dueAt?: number;
  /** CRDT conflict discriminator for the two mutually exclusive due modes. */
  dueKind?: 'date' | 'instant';
  /** IANA timezone used when the exact due instant was chosen. */
  dueTimezone?: string;
  /** Epoch milliseconds when a todo was completed. */
  completedAt?: number;
  collapsed: boolean;
  order: number | null;
  comments?: Record<string, boolean>;
} & BlockMeta;

export const ListBlockSchema = defineBlockSchema({
  flavour: 'affine:list',
  props: internal =>
    ({
      type: 'bulleted',
      text: internal.Text(),
      textAlign: undefined,
      checked: false,
      dueDate: undefined,
      dueAt: undefined,
      dueKind: undefined,
      dueTimezone: undefined,
      completedAt: undefined,
      collapsed: false,

      // number type only for numbered list
      order: null,
      comments: undefined,
      'meta:createdAt': undefined,
      'meta:createdBy': undefined,
      'meta:updatedAt': undefined,
      'meta:updatedBy': undefined,
    }) as ListProps,
  metadata: {
    version: 1,
    role: 'content',
    parent: [
      'affine:note',
      'affine:database',
      'affine:list',
      'affine:paragraph',
      'affine:edgeless-text',
      'affine:callout',
    ],
  },
  toModel: () => new ListBlockModel(),
});

export const ListBlockSchemaExtension = BlockSchemaExtension(ListBlockSchema);

export class ListBlockModel extends BlockModel<ListProps> {}

/**
 * Calculates the checked/completion metadata for a todo transition. Use
 * `updateTodoChecked` to persist it because reopening must delete the optional
 * Yjs property rather than pass `undefined` through `updateBlock`.
 */
export function getTodoCheckedProps(
  props: Pick<ListProps, 'checked' | 'completedAt'>,
  checked: boolean,
  now = Date.now()
): Pick<ListProps, 'checked' | 'completedAt'> {
  return {
    checked,
    completedAt: checked
      ? props.checked && props.completedAt !== undefined
        ? props.completedAt
        : now
      : undefined,
  };
}

/** Commit checked and completedAt atomically, including deletion on reopen. */
export function updateTodoChecked(
  store: Store,
  model: ListBlockModel,
  checked: boolean,
  now = Date.now()
) {
  const next = getTodoCheckedProps(model.props, checked, now);
  store.updateBlock(model, () => {
    model.props.checked = next.checked;
    if (next.completedAt === undefined) {
      model.yBlock.delete('prop:completedAt');
    } else {
      model.props.completedAt = next.completedAt;
    }
  });
}
