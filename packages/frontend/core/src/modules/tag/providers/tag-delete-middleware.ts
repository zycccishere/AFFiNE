import { createIdentifier } from '@toeverything/infra';

export interface TagDeleteMiddleware {
  beforeDeleteTag(tagId: string): Promise<void>;
  afterDeleteTag?(tagId: string, deleted: boolean): Promise<void> | void;
}

export const TagDeleteMiddleware = createIdentifier<TagDeleteMiddleware>(
  'TagDeleteMiddleware'
);
