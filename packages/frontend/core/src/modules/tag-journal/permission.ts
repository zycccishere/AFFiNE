import { Service } from '@toeverything/infra';

import type { GuardService } from '../permissions';
import type { WorkspaceService } from '../workspace';
import { TagJournalPermissionError } from './errors';

const PERMISSION_TIMEOUT_MS = 10_000;

export class TagJournalPermissionService extends Service {
  constructor(
    private readonly workspaceService: WorkspaceService,
    private readonly guardService: GuardService
  ) {
    super();
  }

  assertNotSharedMode() {
    if (this.workspaceService.workspace.openOptions.isSharedMode) {
      throw new TagJournalPermissionError('SharedMode_Write');
    }
  }

  async assertCanCreateDoc() {
    await this.assertWorkspaceCan('Workspace_CreateDoc');
  }

  async assertCanSyncRegistry() {
    await this.assertWorkspaceCan('Workspace_Sync');
  }

  async assertCanUpdateContentProperties(contentDocId: string) {
    this.assertNotSharedMode();
    if (this.workspaceService.workspace.flavour === 'local') return;
    if (
      !(await this.canWithinTimeout(
        () => this.guardService.can('Doc_Properties_Update', contentDocId),
        `Doc_Properties_Update:${contentDocId}`
      ))
    ) {
      throw new TagJournalPermissionError(
        `Doc_Properties_Update:${contentDocId}`
      );
    }
  }

  async assertCanReadContent(contentDocId: string) {
    this.assertNotSharedMode();
    if (this.workspaceService.workspace.flavour === 'local') return;
    if (
      !(await this.canWithinTimeout(
        () => this.guardService.can('Doc_Read', contentDocId),
        `Doc_Read:${contentDocId}`
      ))
    ) {
      throw new TagJournalPermissionError(`Doc_Read:${contentDocId}`);
    }
  }

  private async assertWorkspaceCan(
    action: 'Workspace_CreateDoc' | 'Workspace_Sync'
  ) {
    this.assertNotSharedMode();
    if (this.workspaceService.workspace.flavour === 'local') return;
    if (
      !(await this.canWithinTimeout(
        () => this.guardService.can(action),
        action
      ))
    ) {
      throw new TagJournalPermissionError(action);
    }
  }

  private async canWithinTimeout(
    request: () => Promise<boolean>,
    action: string
  ) {
    return await new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        callback();
      };
      const timeout = setTimeout(
        () =>
          finish(() =>
            reject(new TagJournalPermissionError(`${action}:timeout`))
          ),
        PERMISSION_TIMEOUT_MS
      );
      void request().then(
        value => finish(() => resolve(value)),
        error => finish(() => reject(error))
      );
    });
  }
}
