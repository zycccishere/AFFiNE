import { listBlockMarkdownAdapterMatcher } from '@blocksuite/affine-block-list';
import {
  getTodoCheckedProps,
  type ListBlockModel,
  ListBlockSchemaExtension,
  NoteBlockSchemaExtension,
  RootBlockSchemaExtension,
  updateTodoChecked,
} from '@blocksuite/affine-model';
import { Text } from '@blocksuite/store';
import {
  createAutoIncrementIdGenerator,
  TestWorkspace,
} from '@blocksuite/store/test';
import { describe, expect, test, vi } from 'vitest';
import {
  applyUpdate,
  Doc as YDoc,
  encodeStateAsUpdate,
  encodeStateVector,
} from 'yjs';

describe('todo completion metadata', () => {
  test('sets, preserves and clears completedAt with checked', () => {
    expect(
      getTodoCheckedProps({ checked: false, completedAt: undefined }, true, 42)
    ).toEqual({ checked: true, completedAt: 42 });
    expect(
      getTodoCheckedProps({ checked: true, completedAt: 21 }, true, 42)
    ).toEqual({ checked: true, completedAt: 21 });
    expect(
      getTodoCheckedProps({ checked: true, completedAt: 21 }, false, 42)
    ).toEqual({ checked: false, completedAt: undefined });
  });

  test('a scalar dueKind resolves concurrent due-date modes deterministically', () => {
    const initial = new YDoc();
    initial.getMap('todo').set('prop:type', 'todo');
    const initialUpdate = encodeStateAsUpdate(initial);
    const left = new YDoc();
    const right = new YDoc();
    applyUpdate(left, initialUpdate);
    applyUpdate(right, initialUpdate);

    const leftBefore = encodeStateVector(left);
    left.getMap('todo').set('prop:dueKind', 'date');
    left.getMap('todo').set('prop:dueDate', '2026-07-20');
    const leftUpdate = encodeStateAsUpdate(left, leftBefore);

    const rightBefore = encodeStateVector(right);
    right.getMap('todo').set('prop:dueKind', 'instant');
    right.getMap('todo').set('prop:dueAt', 1234);
    const rightUpdate = encodeStateAsUpdate(right, rightBefore);

    applyUpdate(left, rightUpdate);
    applyUpdate(right, leftUpdate);

    const leftTodo = left.getMap('todo');
    const rightTodo = right.getMap('todo');
    expect(leftTodo.toJSON()).toEqual(rightTodo.toJSON());
    expect(['date', 'instant']).toContain(leftTodo.get('prop:dueKind'));
    const effective = (todo: ReturnType<YDoc['getMap']>) =>
      todo.get('prop:dueKind') === 'date'
        ? { dueDate: todo.get('prop:dueDate'), dueAt: undefined }
        : { dueDate: undefined, dueAt: todo.get('prop:dueAt') };
    const selected = effective(leftTodo);
    expect(
      Number(selected.dueDate !== undefined) +
        Number(selected.dueAt !== undefined)
    ).toBe(1);
  });

  test('commits checked and completedAt in one update and deletes on reopen', () => {
    const model = {
      props: { checked: false, completedAt: undefined as number | undefined },
      yBlock: {
        delete: vi.fn(() => {
          delete model.props.completedAt;
        }),
      },
    };
    const store = {
      updateBlock: vi.fn((_model: unknown, update: () => void) => update()),
    };

    updateTodoChecked(store as never, model as never, true, 42);
    expect(model.props).toEqual({ checked: true, completedAt: 42 });
    expect(store.updateBlock).toHaveBeenCalledTimes(1);

    updateTodoChecked(store as never, model as never, false, 99);
    expect(model.props).toEqual({ checked: false });
    expect(model.yBlock.delete).toHaveBeenCalledWith('prop:completedAt');
    expect(store.updateBlock).toHaveBeenCalledTimes(2);
  });

  test('persists completion metadata through a real Store reopen', () => {
    const workspace = new TestWorkspace({
      id: 'todo-completed-at',
      idGenerator: createAutoIncrementIdGenerator(),
    });
    workspace.meta.initialize();
    const doc = workspace.createDoc('doc');
    doc.load();
    const extensions = [
      RootBlockSchemaExtension,
      NoteBlockSchemaExtension,
      ListBlockSchemaExtension,
    ];
    const first = doc.getStore({ id: 'first', extensions });
    const pageId = first.addBlock('affine:page');
    const noteId = first.addBlock('affine:note', {}, pageId);
    const todoId = first.addBlock(
      'affine:list',
      { type: 'todo', checked: false, text: new Text('persist me') },
      noteId
    );
    const todo = first.getModelById(todoId) as ListBlockModel;

    updateTodoChecked(first, todo, true, 42);
    doc.removeStore({ id: 'first' });

    const reopened = doc.getStore({ id: 'second', extensions });
    const completed = reopened.getModelById(todoId) as ListBlockModel;
    expect(completed.props.checked).toBe(true);
    expect(completed.props.completedAt).toBe(42);

    updateTodoChecked(reopened, completed, false, 99);
    doc.removeStore({ id: 'second' });
    const reopenedAgain = doc.getStore({ id: 'third', extensions });
    const open = reopenedAgain.getModelById(todoId) as ListBlockModel;
    expect(open.props.checked).toBe(false);
    expect(open.props.completedAt).toBeUndefined();
  });

  test('keeps completedAt internal while exporting the checked state', async () => {
    const opened: unknown[] = [];
    const walkerContext = {
      currentNode: () => ({ type: 'root' }),
      getNodeContext: () => undefined,
      openNode: vi.fn((node: unknown) => {
        opened.push(node);
        return walkerContext;
      }),
      setNodeContext: vi.fn(() => walkerContext),
      closeNode: vi.fn(() => walkerContext),
    };

    await listBlockMarkdownAdapterMatcher.fromBlockSnapshot.enter!(
      {
        node: {
          type: 'block',
          id: 'todo',
          flavour: 'affine:list',
          props: {
            type: 'todo',
            checked: true,
            completedAt: 123,
            text: { delta: [{ insert: 'done' }] },
          },
          children: [],
        },
        parent: null,
      } as never,
      {
        walkerContext,
        deltaConverter: {
          deltaToAST: () => [{ type: 'text', value: 'done' }],
        },
      } as never
    );

    expect(opened).toContainEqual(
      expect.objectContaining({ type: 'listItem', checked: true })
    );
    expect(JSON.stringify(opened)).not.toContain('completedAt');
  });
});
