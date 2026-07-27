import { createIdentifier } from '@toeverything/infra';

export type TagDeleteFailureReason =
  | 'auth-session-unavailable'
  | 'offline'
  | 'sync-unavailable'
  | 'permission-denied'
  | 'unknown';

/** A safe, user-actionable reason for refusing to remove an owner Tag. */
export class TagDeleteBlockedError extends Error {
  constructor(
    readonly reason: Exclude<TagDeleteFailureReason, 'unknown'>,
    options?: ErrorOptions
  ) {
    super(`Tag deletion is blocked: ${reason}`, options);
    this.name = 'TagDeleteBlockedError';
  }
}

export interface TagDeleteMiddleware {
  beforeDeleteTag(tagId: string): Promise<void>;
  /** Final synchronous guard immediately before the owner tag is removed. */
  assertDeleteTag?(tagId: string): void;
  afterDeleteTag?(tagId: string, deleted: boolean): Promise<void> | void;
}

export const TagDeleteMiddleware = createIdentifier<TagDeleteMiddleware>(
  'TagDeleteMiddleware'
);
