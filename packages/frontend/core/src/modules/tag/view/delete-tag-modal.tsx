import { toast, useConfirmModal } from '@affine/component';
import { Trans, useI18n } from '@affine/i18n';
import { useLiveData, useService } from '@toeverything/infra';
import { useCallback } from 'react';

import { TagService } from '../service/tag';
import { deleteTagsOnce } from './delete-tags';

/**
 * Show a confirm modal AND delete the tags
 */
export const useDeleteTagConfirmModal = () => {
  const { openConfirmModal } = useConfirmModal();

  const t = useI18n();
  const tagService = useService(TagService);
  const tags = useLiveData(tagService.tagList.tags$);

  const confirm = useCallback(
    (tagIdsToDelete: string[]) => {
      let closed = false;
      const { resolve, promise } = Promise.withResolvers<boolean>();
      const tagToDelete = tags.find(tag => tagIdsToDelete.includes(tag.id));
      const tagName = tagToDelete?.value$.value;
      const handleCancel = () => {
        if (closed) return;
        closed = true;
        resolve(false);
      };
      const handleConfirm = async () => {
        if (closed) return;
        closed = true;

        const result = await deleteTagsOnce(
          tagIdsToDelete,
          tagService.tagList.deleteTagWithResult.bind(tagService.tagList)
        );
        if (result.status === 'success') {
          toast(
            result.requestedTagIds.length > 1
              ? t['com.affine.delete-tags.count']({
                  count: result.deletedTagIds.length,
                })
              : t['com.affine.tags.delete-tags.toast']()
          );
        } else if (result.status === 'partial') {
          toast(
            `${result.deletedTagIds.length} tag${result.deletedTagIds.length === 1 ? '' : 's'} deleted; ${result.failedTagIds.length} could not be deleted.`
          );
        } else {
          const reason = result.failureReasons[result.failedTagIds[0]];
          toast(
            reason === 'auth-session-unavailable'
              ? 'Verify your workspace login before deleting tags.'
              : reason === 'offline'
                ? 'Reconnect and wait for workspace sync before deleting tags.'
                : reason === 'sync-unavailable'
                  ? 'Tags cannot be safely deleted until workspace sync recovers.'
                  : reason === 'permission-denied'
                    ? 'You do not have permission to delete these tags.'
                    : result.requestedTagIds.length === 1
                      ? 'Tag could not be deleted. Please try again.'
                      : 'No tags were deleted. Please try again.'
          );
        }
        resolve(result.status === 'success');
      };
      openConfirmModal({
        title: t['com.affine.delete-tags.confirm.title'](),
        description:
          tagIdsToDelete.length === 1 ? (
            <Trans
              i18nKey={'com.affine.delete-tags.confirm.description'}
              values={{ tag: tagName }}
              components={{ 1: <strong /> }}
            />
          ) : (
            t['com.affine.delete-tags.confirm.multi-tag-description']({
              count: tagIdsToDelete.length.toString(),
            })
          ),
        confirmText: t['Delete'](),
        confirmButtonOptions: {
          variant: 'error',
        },
        onConfirm: async () => {
          await handleConfirm();
        },
        onCancel: () => {
          handleCancel();
        },
        onOpenChange: open => {
          if (!open) handleCancel();
        },
      });
      return promise;
    },
    [openConfirmModal, t, tagService.tagList, tags]
  );

  return confirm;
};
