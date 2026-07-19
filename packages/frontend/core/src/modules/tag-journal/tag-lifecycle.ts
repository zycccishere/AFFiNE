import { Service } from '@toeverything/infra';

import type {
  TagJournalDeletionLease,
  TagJournalLifecycleCoordinator,
} from './coordinator';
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
      const active = this.registry
        .queryByTag(tagId)
        .filter(record => record.state === 'active');
      if (active.length > 0) {
        if (!registrySyncAuthorized) {
          await this.permission.assertCanSyncRegistry();
          lease.assertOwner();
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
