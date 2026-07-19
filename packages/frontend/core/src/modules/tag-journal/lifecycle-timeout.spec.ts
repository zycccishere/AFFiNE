import { createIdentifier, Framework } from '@toeverything/infra';
import { afterEach, describe, expect, test, vi } from 'vitest';

import type { GuardService } from '../permissions';
import type { WorkspaceService } from '../workspace';
import { TagJournalLifecycleCoordinator } from './coordinator';
import {
  TagJournalDeletionInProgressError,
  TagJournalPermissionError,
} from './errors';
import { TagJournalPermissionService } from './permission';

const WorkspaceDependency = createIdentifier<WorkspaceService>(
  'TagJournalTimeoutWorkspace'
);
const GuardDependency = createIdentifier<GuardService>(
  'TagJournalTimeoutGuard'
);

afterEach(() => {
  vi.useRealTimers();
});

describe('Tag Journal bounded lifecycle operations', () => {
  test('times out a permission lookup that never settles', async () => {
    vi.useFakeTimers();
    const workspaceService = {
      workspace: {
        flavour: 'cloud',
        openOptions: { isSharedMode: false },
      },
    } as unknown as WorkspaceService;
    const guardService = {
      can: vi.fn(() => new Promise<boolean>(() => {})),
    } as unknown as GuardService;
    const framework = new Framework();
    framework
      .impl(WorkspaceDependency, workspaceService)
      .impl(GuardDependency, guardService)
      .service(TagJournalPermissionService, [
        WorkspaceDependency,
        GuardDependency,
      ]);
    const permission = framework.provider().get(TagJournalPermissionService);

    const pending = permission.assertCanSyncRegistry();
    const rejected = expect(pending).rejects.toBeInstanceOf(
      TagJournalPermissionError
    );
    await vi.advanceTimersByTimeAsync(10_001);

    await rejected;
  });

  test('bounds deletion waiting for an abandoned ensure lease', async () => {
    vi.useFakeTimers();
    const framework = new Framework();
    framework.service(TagJournalLifecycleCoordinator);
    const coordinator = framework
      .provider()
      .get(TagJournalLifecycleCoordinator);
    const abandoned = coordinator.enterEnsure('tag-1');

    const pendingDeletion = coordinator.beginTagDeletion('tag-1');
    const rejected = expect(pendingDeletion).rejects.toBeInstanceOf(
      TagJournalDeletionInProgressError
    );
    await vi.advanceTimersByTimeAsync(15_001);

    await rejected;
    expect(coordinator.isTagDeletionStarted('tag-1')).toBe(false);

    abandoned.release();
    const retry = await coordinator.beginTagDeletion('tag-1');
    retry.complete(false);
  });
});
