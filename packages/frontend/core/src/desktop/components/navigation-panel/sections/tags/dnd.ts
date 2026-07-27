import type { DropTargetGetFeedback } from '@affine/component';
import type { AffineDNDData } from '@affine/core/types/dnd';

import type { NavigationPanelTreeNodeDropEffect } from '../../tree';

export function isTagReorderDrop(data: {
  source: { data: AffineDNDData['draggable'] };
  treeInstruction?: { type: string } | null;
}) {
  return (
    (data.treeInstruction?.type === 'reorder-above' ||
      data.treeInstruction?.type === 'reorder-below') &&
    data.source.data.from?.at === 'navigation-panel:tags:list' &&
    data.source.data.entity?.type === 'tag'
  );
}

export const tagChildrenCanDrop = (
  data: DropTargetGetFeedback<AffineDNDData>
) => isTagReorderDrop(data);

export const tagChildrenDropEffect: NavigationPanelTreeNodeDropEffect = data =>
  isTagReorderDrop(data) ? 'move' : undefined;
