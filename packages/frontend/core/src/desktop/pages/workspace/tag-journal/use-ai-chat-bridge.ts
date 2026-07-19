import {
  AIAppEvents,
  type AIChatParams,
  type AISendParams,
  setPendingWorkspaceChatContext,
} from '@affine/core/blocksuite/ai';
import { extractSelectedContent } from '@affine/core/blocksuite/ai/utils/extract';
import {
  useIsActiveView,
  ViewService,
  WorkbenchService,
} from '@affine/core/modules/workbench';
import { WorkspaceService } from '@affine/core/modules/workspace';
import type { EditorHost } from '@blocksuite/affine/std';
import { useService } from '@toeverything/infra';
import { useEffect } from 'react';
import type { Subscription } from 'rxjs';

/** Opens the shared chat sidebar for shortcuts originating in section editors. */
export function useTagJournalAIChatBridge(targetHost?: EditorHost | null) {
  const isActiveView = useIsActiveView();
  const workbench = useService(WorkbenchService).workbench;
  const view = useService(ViewService).view;
  const workspaceId = useService(WorkspaceService).workspace.id;

  useEffect(() => {
    const subscriptions: Subscription[] = [];
    let disposed = false;
    let requestGeneration = 0;
    const isSectionRequest = (params: AIChatParams | AISendParams | null) =>
      !!(isActiveView && params?.host.closest('[data-tag-journal-section]'));
    const resolveContext = async (params: AIChatParams | AISendParams) => {
      if (params.context) return params.context;
      try {
        return (await extractSelectedContent(params.host)) ?? {};
      } catch (error) {
        console.error('Failed to extract Tag Journal selection', error);
        return {};
      }
    };

    const open = (params: AIChatParams | null) => {
      if (!isSectionRequest(params) || !params) return;
      const generation = ++requestGeneration;
      AIAppEvents.requestOpenWithChat.next(null);
      void resolveContext(params)
        .then(context => {
          if (disposed || generation !== requestGeneration) return;
          if (targetHost) {
            workbench.openSidebar();
            view.activeSidebarTab('chat');
            AIAppEvents.requestOpenWithChat.next({
              ...params,
              host: targetHost,
              context,
              fromAnswer: true,
            });
            return;
          }
          setPendingWorkspaceChatContext(workspaceId, {
            context,
            input: params.input,
            send: false,
          });
          workbench.open('/chat', { at: 'active' });
        })
        .catch(console.error);
    };
    const send = (params: AISendParams | null) => {
      if (!isSectionRequest(params) || !params) return;
      const generation = ++requestGeneration;
      AIAppEvents.requestSendWithChat.next(null);
      void resolveContext(params)
        .then(context => {
          if (disposed || generation !== requestGeneration) return;
          if (targetHost) {
            workbench.openSidebar();
            view.activeSidebarTab('chat');
            AIAppEvents.requestSendWithChat.next({
              ...params,
              host: targetHost,
              context,
            });
            return;
          }
          setPendingWorkspaceChatContext(workspaceId, {
            context,
            input: params.input,
            send: true,
          });
          workbench.open('/chat', { at: 'active' });
        })
        .catch(console.error);
    };
    subscriptions.push(AIAppEvents.requestOpenWithChat.subscribe(open));
    subscriptions.push(AIAppEvents.requestSendWithChat.subscribe(send));
    return () => {
      disposed = true;
      requestGeneration += 1;
      subscriptions.forEach(subscription => subscription.unsubscribe());
    };
  }, [isActiveView, targetHost, view, workbench, workspaceId]);
}
