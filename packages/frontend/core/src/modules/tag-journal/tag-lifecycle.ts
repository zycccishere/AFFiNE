import { Service } from '@toeverything/infra';

import { TagDeleteBlockedError } from '../tag/providers/tag-delete-middleware';
import type {
  TagJournalDeletionLease,
  TagJournalLifecycleCoordinator,
} from './coordinator';
import {
  TagJournalPermissionError,
  TagJournalRegistryNotReadyError,
  TagJournalRegistrySyncError,
  TagJournalRegistrySyncTimeoutError,
} from './errors';
import type { TagJournalPermissionService } from './permission';
import type { TagJournalSectionRegistry } from './registry';

type ArchivedTransition = {
  sectionId: string;
  archivedAt: number;
};

type TagDeletionAttempt = {
  lease: TagJournalDeletionLease;
  transitions: ArchivedTransition[];
};

function syncFailureReason(error: TagJournalRegistrySyncError) {
  return error.reason === 'auth-session-unavailable'
    ? ('auth-session-unavailable' as const)
    : error.reason === 'offline'
      ? ('offline' as const)
      : error.reason === 'permission-denied'
        ? ('permission-denied' as const)
        : ('sync-unavailable' as const);
}

/** Keeps tag-owned section state consistent before the owner tag is removed. */
export class TagJournalTagLifecycle extends Service {
  private readonly attempts = new Map<string, TagDeletionAttempt>();

  constructor(
    private readonly registry: TagJournalSectionRegistry,
    private readonly permission: TagJournalPermissionService,
    private readonly coordinator: TagJournalLifecycleCoordinator
  ) {
    super();
  }

  async beforeDeleteTag(tagId: string) {
    const lease = await this.coordinator.beginTagDeletion(tagId);
    const attempt: TagDeletionAttempt = { lease, transitions: [] };
    this.attempts.set(tagId, attempt);
    try {
      let registrySyncAuthorized = false;
      await this.registry.waitUntilReady();
      lease.assertOwner();
      if (!this.registry.isSynchronized) {
        await this.permission.assertCanSyncRegistry();
        registrySyncAuthorized = true;
        lease.assertOwner();
        this.registry.bootstrapSynchronization();
      }
      // Deletion must see every remotely synced section before archiving the
      // owner relationship; an ordinary first write only needs local loading.
      await this.registry.waitUntilSynchronized();
      lease.assertOwner();
      this.registry.assertSynchronized();
      const active = this.registry
        .queryByTag(tagId)
        .filter(record => record.state === 'active');
      if (active.length > 0) {
        if (!registrySyncAuthorized) {
          await this.permission.assertCanSyncRegistry();
          lease.assertOwner();
          this.registry.assertSynchronized();
        }

        // Permissions yield. Re-read and record only the exact transitions
        // performed by this deletion attempt so compensation cannot revive
        // pre-existing archived or orphaned sections.
        const currentActive = this.registry
          .queryByTag(tagId)
          .filter(record => record.state === 'active');
        const archivedAt = Math.max(
          Date.now(),
          ...currentActive.map(record => record.updatedAt)
        );
        for (const record of currentActive) {
          lease.assertOwner();
          const archived = this.registry.setState(
            record.sectionId,
            'archived',
            archivedAt
          );
          if (archived?.state === 'archived') {
            attempt.transitions.push({
              sectionId: archived.sectionId,
              archivedAt: archived.updatedAt,
            });
          }
        }
      }
    } catch (error) {
      try {
        this.rollback(attempt);
        lease.complete(false);
        this.attempts.delete(tagId);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `Failed to prepare or compensate tag deletion: ${tagId}`
        );
      }
      if (
        error instanceof TagJournalRegistryNotReadyError ||
        error instanceof TagJournalRegistrySyncTimeoutError
      ) {
        throw new TagDeleteBlockedError('sync-unavailable', { cause: error });
      }
      if (error instanceof TagJournalRegistrySyncError) {
        throw new TagDeleteBlockedError(syncFailureReason(error), {
          cause: error,
        });
      }
      if (error instanceof TagJournalPermissionError) {
        throw new TagDeleteBlockedError(
          error.action.endsWith(':timeout')
            ? 'sync-unavailable'
            : 'permission-denied',
          { cause: error }
        );
      }
      throw error;
    }
  }

  async afterDeleteTag(tagId: string, deleted: boolean) {
    const attempt = this.attempts.get(tagId);
    if (!attempt) return;

    if (deleted) {
      attempt.lease.complete(true);
      this.attempts.delete(tagId);
      return;
    }

    // Keep the tombstone owned until compensation is complete. If rollback
    // fails, the tombstone intentionally remains fail-closed.
    this.rollback(attempt);
    attempt.lease.complete(false);
    this.attempts.delete(tagId);
  }

  assertDeleteTag(tagId: string) {
    const attempt = this.attempts.get(tagId);
    if (!attempt) {
      throw new TagDeleteBlockedError('sync-unavailable');
    }
    attempt.lease.assertOwner();
    // Archiving makes this document temporarily "updating", so requiring
    // full synchronization here would reject the deletion's own write. Still
    // reject any newly surfaced safe synchronization failure immediately
    // before removing the owner tag.
    try {
      this.registry.assertNoSynchronizationFailure();
    } catch (error) {
      if (error instanceof TagJournalRegistrySyncError) {
        throw new TagDeleteBlockedError(syncFailureReason(error), {
          cause: error,
        });
      }
      throw error;
    }
  }

  private rollback(attempt: TagDeletionAttempt) {
    attempt.lease.assertOwner();
    for (const transition of attempt.transitions.slice().reverse()) {
      attempt.lease.assertOwner();
      const current = this.registry.get(transition.sectionId);
      if (
        current?.state !== 'archived' ||
        current.updatedAt !== transition.archivedAt
      ) {
        continue;
      }
      const restored = this.registry.setState(
        transition.sectionId,
        'active',
        Math.max(Date.now(), transition.archivedAt + 1)
      );
      if (restored?.state !== 'active') {
        throw new Error(
          `Failed to compensate tag journal section: ${transition.sectionId}`
        );
      }
    }
  }
}
