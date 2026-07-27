import type { TagDeleteResult } from '../entities/tag-list';
import type { TagDeleteFailureReason } from '../providers/tag-delete-middleware';

export type DeleteTagsResult = Readonly<{
  requestedTagIds: readonly string[];
  deletedTagIds: readonly string[];
  failedTagIds: readonly string[];
  failureReasons: Readonly<Partial<Record<string, TagDeleteFailureReason>>>;
  status: 'success' | 'partial' | 'failure';
}>;

export async function deleteTagsOnce(
  tagIds: readonly string[],
  deleteTag: (tagId: string) => Promise<TagDeleteResult>
): Promise<DeleteTagsResult> {
  const requestedTagIds = [...new Set(tagIds)];
  const outcomes = await Promise.all(
    requestedTagIds.map(async tagId => {
      try {
        return { tagId, result: await deleteTag(tagId) };
      } catch {
        return {
          tagId,
          result: { deleted: false, reason: 'unknown' } as const,
        };
      }
    })
  );
  const deletedTagIds = outcomes
    .filter(outcome => outcome.result.deleted)
    .map(outcome => outcome.tagId);
  const failedTagIds = outcomes
    .filter(outcome => !outcome.result.deleted)
    .map(outcome => outcome.tagId);
  const failureReasons = Object.fromEntries(
    outcomes.flatMap(outcome =>
      outcome.result.deleted
        ? []
        : [[outcome.tagId, outcome.result.reason] as const]
    )
  );
  return {
    requestedTagIds,
    deletedTagIds,
    failedTagIds,
    failureReasons,
    status:
      failedTagIds.length === 0
        ? 'success'
        : deletedTagIds.length === 0
          ? 'failure'
          : 'partial',
  };
}
