export type DeleteTagsResult = Readonly<{
  requestedTagIds: readonly string[];
  deletedTagIds: readonly string[];
  failedTagIds: readonly string[];
  status: 'success' | 'partial' | 'failure';
}>;

export async function deleteTagsOnce(
  tagIds: readonly string[],
  deleteTag: (tagId: string) => Promise<boolean>
): Promise<DeleteTagsResult> {
  const requestedTagIds = [...new Set(tagIds)];
  const outcomes = await Promise.all(
    requestedTagIds.map(async tagId => {
      try {
        return { tagId, deleted: await deleteTag(tagId) };
      } catch {
        return { tagId, deleted: false };
      }
    })
  );
  const deletedTagIds = outcomes
    .filter(outcome => outcome.deleted)
    .map(outcome => outcome.tagId);
  const failedTagIds = outcomes
    .filter(outcome => !outcome.deleted)
    .map(outcome => outcome.tagId);
  return {
    requestedTagIds,
    deletedTagIds,
    failedTagIds,
    status:
      failedTagIds.length === 0
        ? 'success'
        : deletedTagIds.length === 0
          ? 'failure'
          : 'partial',
  };
}
