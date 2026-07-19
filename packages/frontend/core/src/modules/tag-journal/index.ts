import type { Framework } from '@toeverything/infra';

import { WorkspaceDBService } from '../db';
import { DocsService } from '../doc';
import { GuardService } from '../permissions';
import { TagDeleteMiddleware } from '../tag/providers/tag-delete-middleware';
import { TagService } from '../tag/service/tag';
import { WorkspaceScope, WorkspaceService } from '../workspace';
import { TagJournalLifecycleCoordinator } from './coordinator';
import { TagJournalPermissionService } from './permission';
import { TagJournalSectionRegistry } from './registry';
import { TagJournalSectionService } from './service';
import { TagJournalTagLifecycle } from './tag-lifecycle';

export { TagJournalLifecycleCoordinator } from './coordinator';
export * from './date';
export * from './errors';
export * from './identity';
export { TagJournalPermissionService } from './permission';
export {
  type TagJournalSectionListState,
  type TagJournalSectionRecordState,
  TagJournalSectionRegistry,
} from './registry';
export { TagJournalSectionService } from './service';
export { TagJournalTagLifecycle } from './tag-lifecycle';
export * from './types';

export function configureTagJournalModule(framework: Framework) {
  framework
    .scope(WorkspaceScope)
    .store(TagJournalSectionRegistry, [WorkspaceDBService, WorkspaceService])
    .service(TagJournalPermissionService, [WorkspaceService, GuardService])
    .service(TagJournalLifecycleCoordinator)
    .impl(TagDeleteMiddleware, TagJournalTagLifecycle, [
      TagJournalSectionRegistry,
      TagJournalPermissionService,
      TagJournalLifecycleCoordinator,
    ])
    .service(TagJournalSectionService, [
      TagJournalSectionRegistry,
      DocsService,
      WorkspaceDBService,
      WorkspaceService,
      TagService,
      TagJournalPermissionService,
      TagJournalLifecycleCoordinator,
    ]);
}
