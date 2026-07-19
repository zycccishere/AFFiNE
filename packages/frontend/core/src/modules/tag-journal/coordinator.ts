import { Service } from '@toeverything/infra';

import { TagJournalDeletionInProgressError } from './errors';

const ENSURE_DRAIN_TIMEOUT_MS = 15_000;

export type TagJournalEnsureLease = Readonly<{
  assertWritable(): void;
  release(): void;
}>;

export type TagJournalDeletionLease = Readonly<{
  tagId: string;
  assertOwner(): void;
  complete(deleted: boolean): void;
}>;

type DeletionState = {
  token: symbol;
  completed: boolean;
};

/** Coordinates first materialization with owner-tag deletion. */
export class TagJournalLifecycleCoordinator extends Service {
  private readonly deletions = new Map<string, DeletionState>();
  private readonly activeEnsures = new Map<string, number>();
  private readonly idleWaiters = new Map<string, Set<() => void>>();

  enterEnsure(tagId: string): TagJournalEnsureLease {
    this.assertTagWritable(tagId);
    this.activeEnsures.set(tagId, (this.activeEnsures.get(tagId) ?? 0) + 1);
    let released = false;
    return {
      assertWritable: () => this.assertTagWritable(tagId),
      release: () => {
        if (released) return;
        released = true;
        const remaining = (this.activeEnsures.get(tagId) ?? 1) - 1;
        if (remaining > 0) {
          this.activeEnsures.set(tagId, remaining);
          return;
        }
        this.activeEnsures.delete(tagId);
        for (const resolve of this.idleWaiters.get(tagId) ?? []) resolve();
        this.idleWaiters.delete(tagId);
      },
    };
  }

  async beginTagDeletion(tagId: string): Promise<TagJournalDeletionLease> {
    this.assertTagWritable(tagId);
    const state: DeletionState = {
      token: Symbol(`tag-delete:${tagId}`),
      completed: false,
    };
    this.deletions.set(tagId, state);
    if ((this.activeEnsures.get(tagId) ?? 0) > 0) {
      let resolveIdle!: () => void;
      const idle = new Promise<void>(resolve => {
        resolveIdle = resolve;
        const waiters = this.idleWaiters.get(tagId) ?? new Set();
        waiters.add(resolve);
        this.idleWaiters.set(tagId, waiters);
      });
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          idle,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new TagJournalDeletionInProgressError(tagId)),
              ENSURE_DRAIN_TIMEOUT_MS
            );
          }),
        ]);
      } catch (error) {
        if (this.deletions.get(tagId)?.token === state.token) {
          this.deletions.delete(tagId);
        }
        throw error;
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        const waiters = this.idleWaiters.get(tagId);
        waiters?.delete(resolveIdle);
        if (waiters?.size === 0) this.idleWaiters.delete(tagId);
      }
    }

    const assertOwner = () => {
      if (this.deletions.get(tagId)?.token !== state.token || state.completed) {
        throw new TagJournalDeletionInProgressError(tagId);
      }
    };
    return {
      tagId,
      assertOwner,
      complete: deleted => {
        assertOwner();
        if (deleted) {
          state.completed = true;
        } else {
          this.deletions.delete(tagId);
        }
      },
    };
  }

  isTagDeletionStarted(tagId: string) {
    return this.deletions.has(tagId);
  }

  private assertTagWritable(tagId: string) {
    if (this.deletions.has(tagId)) {
      throw new TagJournalDeletionInProgressError(tagId);
    }
  }
}
