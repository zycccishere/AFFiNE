import { Framework } from '@toeverything/infra';
import { describe, expect, test, vi } from 'vitest';
import { applyUpdate, Doc as YDoc, encodeStateAsUpdate } from 'yjs';

import { WorkspaceService } from '../../workspace';
import { WorkspaceMetaImpl } from '../../workspace/impls/meta';
import { sortTagOptions, type Tag, TagStore } from './tag';

function createStoreFromDoc(rootYDoc: YDoc) {
  const meta = new WorkspaceMetaImpl(rootYDoc);
  const workspaceService = {
    workspace: {
      rootYDoc,
      docCollection: {
        meta,
        doc: rootYDoc,
        docs: new Map(),
        slots: {
          docListUpdated: { subscribe: () => ({ unsubscribe() {} }) },
        },
      },
    },
  } as unknown as WorkspaceService;
  const framework = new Framework();
  framework
    .service(WorkspaceService, workspaceService)
    .store(TagStore, [WorkspaceService]);
  return {
    meta,
    rootYDoc,
    store: framework.provider().get(TagStore),
  };
}

function createStore(initial: Tag[]) {
  const rootYDoc = new YDoc();
  const result = createStoreFromDoc(rootYDoc);
  result.meta.setProperties({ tags: { options: initial } });
  return result;
}

const tag = (id: string, index?: string): Tag => ({
  id,
  value: id,
  color: 'red',
  ...(index ? { index } : {}),
});

const tagOptions = (store: TagStore) => {
  const options = store.properties.tags?.options;
  if (!options) throw new Error('Expected initialized tag options');
  return options as Tag[];
};

const orderedIds = (store: TagStore) =>
  sortTagOptions(tagOptions(store)).map(tag => tag.id);

describe('TagStore collaborative ordering', () => {
  test('migrates legacy tags and persists a move before the first tag', () => {
    const { store } = createStore([tag('a'), tag('b'), tag('c')]);

    expect(store.reorderTag('c', 'a', 'before')).toBe(true);
    expect(orderedIds(store)).toEqual(['c', 'a', 'b']);
    expect(
      tagOptions(store).every(
        option => typeof option.index === 'string' && option.index.length > 0
      )
    ).toBe(true);
  });

  test('moves before and after without changing the tag id multiset', () => {
    const { store } = createStore([tag('a'), tag('b'), tag('c')]);

    expect(store.reorderTag('a', 'c', 'after')).toBe(true);
    expect(orderedIds(store)).toEqual(['b', 'c', 'a']);
    expect(store.reorderTag('a', 'b', 'before')).toBe(true);
    expect(orderedIds(store)).toEqual(['a', 'b', 'c']);
    expect(orderedIds(store).slice().sort()).toEqual(['a', 'b', 'c']);
  });

  test('rejects self, adjacent, and missing targets without writing', () => {
    const { rootYDoc, store } = createStore([tag('a'), tag('b'), tag('c')]);
    const before = rootYDoc.toJSON();

    expect(store.reorderTag('a', 'a', 'before')).toBe(false);
    expect(store.reorderTag('a', 'b', 'before')).toBe(false);
    expect(store.reorderTag('missing', 'b', 'after')).toBe(false);
    expect(store.reorderTag('a', 'missing', 'after')).toBe(false);
    expect(rootYDoc.toJSON()).toEqual(before);
  });

  test('rename preserves order and a new tag appends after indexed tags', () => {
    const { store } = createStore([tag('a'), tag('b'), tag('c')]);
    expect(store.reorderTag('c', 'a', 'before')).toBe(true);
    const c = tagOptions(store).find(option => option.id === 'c');
    const index = c?.index;

    store.updateTagInfo('c', { value: 'renamed' });
    expect(c?.value).toBe('renamed');
    expect(c?.index).toBe(index);

    const newId = store.createNewTag('new', 'blue');
    expect(orderedIds(store).at(-1)).toBe(newId);
  });

  test('deletes exactly one live option without rebuilding its siblings', () => {
    const { store } = createStore([tag('a'), tag('b'), tag('c')]);
    const a = tagOptions(store)[0];
    const c = tagOptions(store)[2];

    store.deleteTag('b');

    expect(orderedIds(store)).toEqual(['a', 'c']);
    expect(tagOptions(store)[0]).toBe(a);
    expect(tagOptions(store)[1]).toBe(c);
  });

  test('treats an already-removed tag as an idempotent deletion', () => {
    const { store } = createStore([tag('a'), tag('c')]);

    expect(() => store.deleteTag('b')).not.toThrow();
    expect(orderedIds(store)).toEqual(['a', 'c']);
  });

  test('preserves reordered tags after reopening from a persisted update', () => {
    const { rootYDoc, store } = createStore([tag('a'), tag('b'), tag('c')]);
    expect(store.reorderTag('c', 'a', 'before')).toBe(true);

    const reopenedDoc = new YDoc();
    applyUpdate(reopenedDoc, encodeStateAsUpdate(rootYDoc));
    const reopened = createStoreFromDoc(reopenedDoc);

    expect(orderedIds(reopened.store)).toEqual(['c', 'a', 'b']);
  });

  test('emits reordered ids for local and remote nested index updates', async () => {
    const local = createStore([tag('a'), tag('b'), tag('c')]);
    const emissions: string[][] = [];
    const subscription = local.store
      .watchTagIds()
      .subscribe(ids => emissions.push(ids));

    await vi.waitFor(() => {
      expect(emissions.at(-1)).toEqual(['a', 'b', 'c']);
    });
    expect(local.store.reorderTag('c', 'a', 'before')).toBe(true);
    await vi.waitFor(() => {
      expect(emissions.at(-1)).toEqual(['c', 'a', 'b']);
    });

    const remoteDoc = new YDoc();
    applyUpdate(remoteDoc, encodeStateAsUpdate(local.rootYDoc));
    const remote = createStoreFromDoc(remoteDoc);
    expect(remote.store.reorderTag('b', 'c', 'before')).toBe(true);
    applyUpdate(local.rootYDoc, encodeStateAsUpdate(remoteDoc));
    await vi.waitFor(() => {
      expect(emissions.at(-1)).toEqual(['b', 'c', 'a']);
    });

    subscription.unsubscribe();
  });

  test('concurrent rename and reorder converge without losing either edit', () => {
    const original = createStore([tag('a'), tag('b'), tag('c')]);
    const leftDoc = new YDoc();
    const rightDoc = new YDoc();
    const initialUpdate = encodeStateAsUpdate(original.rootYDoc);
    applyUpdate(leftDoc, initialUpdate);
    applyUpdate(rightDoc, initialUpdate);
    const left = createStoreFromDoc(leftDoc);
    const right = createStoreFromDoc(rightDoc);

    left.store.updateTagInfo('b', { value: 'renamed' });
    expect(right.store.reorderTag('c', 'a', 'before')).toBe(true);
    const leftUpdate = encodeStateAsUpdate(leftDoc);
    const rightUpdate = encodeStateAsUpdate(rightDoc);
    applyUpdate(leftDoc, rightUpdate);
    applyUpdate(rightDoc, leftUpdate);

    expect(orderedIds(left.store)).toEqual(['c', 'a', 'b']);
    expect(orderedIds(right.store)).toEqual(['c', 'a', 'b']);
    expect(
      tagOptions(left.store).find(option => option.id === 'b')?.value
    ).toBe('renamed');
    expect(
      tagOptions(right.store).find(option => option.id === 'b')?.value
    ).toBe('renamed');
  });

  test('concurrent creation and reorder converge with the new tag appended', () => {
    const original = createStore([tag('a'), tag('b'), tag('c')]);
    const leftDoc = new YDoc();
    const rightDoc = new YDoc();
    const initialUpdate = encodeStateAsUpdate(original.rootYDoc);
    applyUpdate(leftDoc, initialUpdate);
    applyUpdate(rightDoc, initialUpdate);
    const left = createStoreFromDoc(leftDoc);
    const right = createStoreFromDoc(rightDoc);

    const newId = left.store.createNewTag('new', 'blue');
    expect(right.store.reorderTag('c', 'a', 'before')).toBe(true);
    const leftUpdate = encodeStateAsUpdate(leftDoc);
    const rightUpdate = encodeStateAsUpdate(rightDoc);
    applyUpdate(leftDoc, rightUpdate);
    applyUpdate(rightDoc, leftUpdate);

    expect(orderedIds(left.store)).toEqual(['c', 'a', 'b', newId]);
    expect(orderedIds(right.store)).toEqual(['c', 'a', 'b', newId]);
  });

  test('concurrent deletion and reorder converge without reviving the tag', () => {
    const original = createStore([tag('a'), tag('b'), tag('c')]);
    const leftDoc = new YDoc();
    const rightDoc = new YDoc();
    const initialUpdate = encodeStateAsUpdate(original.rootYDoc);
    applyUpdate(leftDoc, initialUpdate);
    applyUpdate(rightDoc, initialUpdate);
    const left = createStoreFromDoc(leftDoc);
    const right = createStoreFromDoc(rightDoc);

    left.store.deleteTag('b');
    expect(right.store.reorderTag('c', 'a', 'before')).toBe(true);
    const leftUpdate = encodeStateAsUpdate(leftDoc);
    const rightUpdate = encodeStateAsUpdate(rightDoc);
    applyUpdate(leftDoc, rightUpdate);
    applyUpdate(rightDoc, leftUpdate);

    expect(orderedIds(left.store)).toEqual(['c', 'a']);
    expect(orderedIds(right.store)).toEqual(['c', 'a']);
  });

  test('concurrent reorders converge to one complete deterministic order', () => {
    const original = createStore([tag('a'), tag('b'), tag('c')]);
    const leftDoc = new YDoc();
    const rightDoc = new YDoc();
    const initialUpdate = encodeStateAsUpdate(original.rootYDoc);
    applyUpdate(leftDoc, initialUpdate);
    applyUpdate(rightDoc, initialUpdate);
    const left = createStoreFromDoc(leftDoc);
    const right = createStoreFromDoc(rightDoc);

    expect(left.store.reorderTag('c', 'a', 'before')).toBe(true);
    expect(right.store.reorderTag('a', 'c', 'after')).toBe(true);
    const leftUpdate = encodeStateAsUpdate(leftDoc);
    const rightUpdate = encodeStateAsUpdate(rightDoc);
    applyUpdate(leftDoc, rightUpdate);
    applyUpdate(rightDoc, leftUpdate);

    expect(orderedIds(left.store)).toEqual(orderedIds(right.store));
    expect(orderedIds(left.store).slice().sort()).toEqual(['a', 'b', 'c']);
  });
});
