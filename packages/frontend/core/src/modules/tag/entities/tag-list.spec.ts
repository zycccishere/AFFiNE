import { createIdentifier, Framework } from '@toeverything/infra';
import { of } from 'rxjs';
import { describe, expect, test, vi } from 'vitest';

import type { DocsService } from '../../doc';
import {
  TagDeleteBlockedError,
  TagDeleteMiddleware,
} from '../providers/tag-delete-middleware';
import type { TagStore } from '../stores/tag';
import { TagList } from './tag-list';

const StoreDependency = createIdentifier<TagStore>('TagListTestStore');
const DocsDependency = createIdentifier<DocsService>('TagListTestDocs');

function createHarness(
  beforeDeleteTag: (tagId: string) => Promise<void>,
  afterDeleteTag = vi.fn<(tagId: string, deleted: boolean) => void>(),
  assertDeleteTag = vi.fn<(tagId: string) => void>()
) {
  const deleteTag = vi.fn();
  const store = {
    deleteTag,
    watchTagIds: () => of([]),
  };
  const framework = new Framework();
  framework
    .impl(StoreDependency, store as unknown as TagStore)
    .impl(DocsDependency, {} as DocsService)
    .impl(TagDeleteMiddleware, {
      beforeDeleteTag,
      assertDeleteTag,
      afterDeleteTag,
    })
    .entity(TagList, [StoreDependency, DocsDependency, [TagDeleteMiddleware]]);
  return {
    deleteTag,
    assertDeleteTag,
    afterDeleteTag,
    list: framework.provider().get(TagList),
  };
}

describe('TagList journal lifecycle', () => {
  test('runs lifecycle hooks before deleting the owner tag', async () => {
    const order: string[] = [];
    const harness = createHarness(
      async () => {
        order.push('archive');
      },
      undefined,
      vi.fn((_tagId: string) => {
        order.push('assert');
      })
    );
    harness.deleteTag.mockImplementation(() => order.push('delete'));

    await expect(harness.list.deleteTag('tag-1')).resolves.toBe(true);
    expect(order).toEqual(['archive', 'assert', 'delete']);
    expect(harness.deleteTag).toHaveBeenCalledTimes(1);
    expect(harness.afterDeleteTag).toHaveBeenCalledWith('tag-1', true);
  });

  test('singleflights concurrent deletion attempts for the same tag', async () => {
    let release!: () => void;
    const harness = createHarness(
      () => new Promise<void>(resolve => (release = resolve))
    );

    const first = harness.list.deleteTag('tag-1');
    const second = harness.list.deleteTag('tag-1');
    expect(second).toBe(first);
    release();

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(harness.deleteTag).toHaveBeenCalledTimes(1);
    expect(harness.afterDeleteTag).toHaveBeenCalledTimes(1);
  });

  test('fails closed when archiving cannot complete', async () => {
    const error = new Error('permission denied');
    const harness = createHarness(async () => {
      throw error;
    });
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    await expect(harness.list.deleteTag('tag-1')).resolves.toBe(false);
    expect(harness.deleteTag).not.toHaveBeenCalled();
    expect(harness.afterDeleteTag).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to archive tag journal sections before deletion',
      { tagId: 'tag-1', error }
    );
    consoleError.mockRestore();
  });

  test('preserves an actionable synchronization failure for the UI', async () => {
    const harness = createHarness(async () => {
      throw new TagDeleteBlockedError('sync-unavailable');
    });
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    await expect(harness.list.deleteTagWithResult('tag-1')).resolves.toEqual({
      deleted: false,
      reason: 'sync-unavailable',
    });
    expect(harness.deleteTag).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  test('rolls back completed lifecycle hooks when the store deletion fails', async () => {
    const error = new Error('store failure');
    const harness = createHarness(async () => {});
    harness.deleteTag.mockImplementation(() => {
      throw error;
    });
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    await expect(harness.list.deleteTag('tag-1')).resolves.toBe(false);
    expect(harness.deleteTag).toHaveBeenCalledTimes(1);
    expect(harness.afterDeleteTag).toHaveBeenCalledWith('tag-1', false);
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to archive tag journal sections before deletion',
      { tagId: 'tag-1', error }
    );
    consoleError.mockRestore();
  });

  test('runs the final guard synchronously before deletion and rolls back on failure', async () => {
    const error = new TagDeleteBlockedError('offline');
    const harness = createHarness(
      async () => {},
      undefined,
      vi.fn(() => {
        throw error;
      })
    );
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    await expect(harness.list.deleteTagWithResult('tag-1')).resolves.toEqual({
      deleted: false,
      reason: 'offline',
    });
    expect(harness.assertDeleteTag).toHaveBeenCalledWith('tag-1');
    expect(harness.deleteTag).not.toHaveBeenCalled();
    expect(harness.afterDeleteTag).toHaveBeenCalledWith('tag-1', false);
    consoleError.mockRestore();
  });
});
