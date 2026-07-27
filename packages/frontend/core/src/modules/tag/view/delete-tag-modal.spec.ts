import { describe, expect, test, vi } from 'vitest';

import { deleteTagsOnce } from './delete-tags';

describe('deleteTagsOnce', () => {
  test('returns a structured partial-success result and deletes each tag once', async () => {
    const deleteTag = vi.fn(async (tagId: string) =>
      tagId !== 'tag-2'
        ? ({ deleted: true } as const)
        : ({ deleted: false, reason: 'offline' } as const)
    );

    await expect(
      deleteTagsOnce(['tag-1', 'tag-2', 'tag-3'], deleteTag)
    ).resolves.toEqual({
      requestedTagIds: ['tag-1', 'tag-2', 'tag-3'],
      deletedTagIds: ['tag-1', 'tag-3'],
      failedTagIds: ['tag-2'],
      failureReasons: { 'tag-2': 'offline' },
      status: 'partial',
    });
    expect(deleteTag.mock.calls).toEqual([['tag-1'], ['tag-2'], ['tag-3']]);
  });

  test('reports success when every deletion succeeds', async () => {
    const deleteTag = vi.fn(async () => ({ deleted: true }) as const);

    await expect(deleteTagsOnce(['tag-1'], deleteTag)).resolves.toEqual({
      requestedTagIds: ['tag-1'],
      deletedTagIds: ['tag-1'],
      failedTagIds: [],
      failureReasons: {},
      status: 'success',
    });
    expect(deleteTag).toHaveBeenCalledTimes(1);
  });

  test('deduplicates repeated tag ids before deletion', async () => {
    const deleteTag = vi.fn(async () => ({ deleted: true }) as const);

    await expect(
      deleteTagsOnce(['tag-1', 'tag-1'], deleteTag)
    ).resolves.toMatchObject({
      requestedTagIds: ['tag-1'],
      deletedTagIds: ['tag-1'],
      status: 'success',
    });
    expect(deleteTag).toHaveBeenCalledTimes(1);
  });

  test('reports full failure, including rejected deletions', async () => {
    const deleteTag = vi
      .fn()
      .mockResolvedValueOnce({ deleted: false, reason: 'permission-denied' })
      .mockRejectedValueOnce(new Error('failed'));

    await expect(
      deleteTagsOnce(['tag-1', 'tag-2'], deleteTag)
    ).resolves.toEqual({
      requestedTagIds: ['tag-1', 'tag-2'],
      deletedTagIds: [],
      failedTagIds: ['tag-1', 'tag-2'],
      failureReasons: {
        'tag-1': 'permission-denied',
        'tag-2': 'unknown',
      },
      status: 'failure',
    });
  });
});
