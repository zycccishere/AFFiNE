import type { Framework } from '@toeverything/infra';

import { DocsService } from '../doc';
import { DocsSearchService } from '../docs-search';
import { GuardService } from '../permissions';
import { TagJournalSectionService } from '../tag-journal';
import { WorkspaceScope, WorkspaceService } from '../workspace';
import { WorkspaceTodosService } from './services/workspace-todos';

export {
  filterWorkspaceTodos,
  groupWorkspaceTodosByDate,
  groupWorkspaceTodosByTag,
  sortWorkspaceTodos,
} from './query';
export { WorkspaceTodosService } from './services/workspace-todos';
export type {
  WorkspaceTodoDateGroupId,
  WorkspaceTodoDocumentChange,
  WorkspaceTodoDocumentQueryResult,
  WorkspaceTodoGroup,
  WorkspaceTodoItem,
  WorkspaceTodoMutationResult,
  WorkspaceTodoRef,
  WorkspaceTodosCompleteness,
  WorkspaceTodosQueryResult,
  WorkspaceTodoTab,
  WorkspaceTodoTagMeta,
  WorkspaceTodoUpdate,
  WorkspaceTodoView,
} from './types';

export function configureWorkspaceTodosModule(framework: Framework) {
  framework
    .scope(WorkspaceScope)
    .service(WorkspaceTodosService, [
      WorkspaceService,
      DocsService,
      DocsSearchService,
      GuardService,
      TagJournalSectionService,
    ]);
}
