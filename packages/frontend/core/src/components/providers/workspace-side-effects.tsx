import { notify, toast } from '@affine/component';
import {
  pushGlobalLoadingEventAtom,
  resolveGlobalLoadingEventAtom,
} from '@affine/component/global-loading';
import {
  AIAppEvents,
  createAIRequestService,
  setupAIProvider,
} from '@affine/core/blocksuite/ai';
import { useRegisterFindInPageCommands } from '@affine/core/components/hooks/affine/use-register-find-in-page-commands';
import { useRegisterWorkspaceCommands } from '@affine/core/components/hooks/use-register-workspace-commands';
import { OverCapacityNotification } from '@affine/core/components/over-capacity';
import {
  AuthService,
  EventSourceService,
  GraphQLService,
  RealtimeService,
  ServerService,
} from '@affine/core/modules/cloud';
import {
  GlobalDialogService,
  WorkspaceDialogService,
} from '@affine/core/modules/dialogs';
import { DocsService } from '@affine/core/modules/doc';
import { EditorSettingService } from '@affine/core/modules/editor-setting';
import { useRegisterNavigationCommands } from '@affine/core/modules/navigation/view/use-register-navigation-commands';
import { QuickSearchContainer } from '@affine/core/modules/quicksearch';
import { NbstoreService } from '@affine/core/modules/storage';
import { TagJournalSectionService } from '@affine/core/modules/tag-journal';
import { WorkbenchService } from '@affine/core/modules/workbench';
import {
  getAFFiNEWorkspaceSchema,
  WorkspaceService,
} from '@affine/core/modules/workspace';
import { apis } from '@affine/electron-api';
import { useI18n } from '@affine/i18n';
import track from '@affine/track';
import type { DocMode } from '@blocksuite/affine/model';
import { ZipTransformer } from '@blocksuite/affine/widgets/linked-doc';
import {
  effect,
  fromPromise,
  onStart,
  throwIfAborted,
  useLiveData,
  useService,
  useServices,
} from '@toeverything/infra';
import { useSetAtom } from 'jotai';
import { useEffect } from 'react';
import { catchError, EMPTY, finalize, switchMap, tap, timeout } from 'rxjs';

const TAG_JOURNAL_HOUSEKEEPING_INTERVAL_MS = 60 * 60 * 1000;

/**
 * @deprecated just for legacy code, will be removed in the future
 */
export const WorkspaceSideEffects = () => {
  const t = useI18n();
  const pushGlobalLoadingEvent = useSetAtom(pushGlobalLoadingEventAtom);
  const resolveGlobalLoadingEvent = useSetAtom(resolveGlobalLoadingEventAtom);
  const { workspaceService, docsService } = useServices({
    WorkspaceService,
    DocsService,
    EditorSettingService,
  });
  const currentWorkspace = workspaceService.workspace;
  const docsList = docsService.list;
  const tagJournalSectionService = useService(TagJournalSectionService);
  const tagJournalStorageReady = useLiveData(
    tagJournalSectionService.storageReady$
  );

  useEffect(() => {
    if (!tagJournalStorageReady) return;
    const runWhenVisible = () => {
      if (document.visibilityState !== 'visible') return;
      void tagJournalSectionService
        .archiveStaleEmptySectionsInWorkspace()
        .catch(() => {});
    };
    runWhenVisible();
    const interval = window.setInterval(
      runWhenVisible,
      TAG_JOURNAL_HOUSEKEEPING_INTERVAL_MS
    );
    document.addEventListener('visibilitychange', runWhenVisible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', runWhenVisible);
    };
  }, [tagJournalSectionService, tagJournalStorageReady]);

  const workbench = useService(WorkbenchService).workbench;
  useEffect(() => {
    const localFile = apis?.localFile;
    if (!BUILD_CONFIG.isElectron || !localFile) return;

    const onOpenLocalFile = (rawEvent: Event) => {
      if (!(rawEvent instanceof CustomEvent)) return;
      const detail = rawEvent.detail as { path?: unknown } | null;
      if (!detail || typeof detail.path !== 'string') return;

      void localFile
        .openPath(detail.path)
        .then(opened => {
          if (opened !== true) {
            toast('The local file could not be opened.');
          }
        })
        .catch(() => {
          toast('The local file could not be opened.');
        });
    };
    window.addEventListener('affine-local-file-open', onOpenLocalFile);
    return () => {
      window.removeEventListener('affine-local-file-open', onOpenLocalFile);
    };
  }, []);

  useEffect(() => {
    const insertTemplate = effect(
      switchMap(({ template, mode }: { template: string; mode: string }) => {
        return fromPromise(async abort => {
          const templateZip = await fetch(template, { signal: abort });
          const templateBlob = await templateZip.blob();
          throwIfAborted(abort);
          const [doc] = await ZipTransformer.importDocs(
            currentWorkspace.docCollection,
            getAFFiNEWorkspaceSchema(),
            templateBlob
          );
          if (doc) {
            doc.resetHistory();
          }

          return { doc, mode };
        }).pipe(
          timeout(10000 /* 10s */),
          tap(({ mode, doc }) => {
            if (doc) {
              docsList.setPrimaryMode(doc.id, mode as DocMode);
              workbench.openDoc(doc.id);
            }
          }),
          onStart(() => {
            pushGlobalLoadingEvent({
              key: 'insert-template',
            });
          }),
          catchError(err => {
            console.error(err);
            toast(t['com.affine.ai.template-insert.failed']());
            return EMPTY;
          }),
          finalize(() => {
            resolveGlobalLoadingEvent('insert-template');
          })
        );
      })
    );

    const disposable = AIAppEvents.requestInsertTemplate.subscribe(
      ({ template, mode }) => {
        insertTemplate({ template, mode });
      }
    );

    return () => {
      disposable.unsubscribe();
      insertTemplate.unsubscribe();
    };
  }, [
    currentWorkspace.docCollection,
    docsList,
    pushGlobalLoadingEvent,
    resolveGlobalLoadingEvent,
    t,
    workbench,
  ]);

  const workspaceDialogService = useService(WorkspaceDialogService);
  const globalDialogService = useService(GlobalDialogService);

  useEffect(() => {
    const disposable = AIAppEvents.requestUpgradePlan.subscribe(() => {
      workspaceDialogService.open('setting', {
        activeTab: 'billing',
      });
      track.$.paywall.aiAction.viewPlans();
    });
    return () => {
      disposable.unsubscribe();
    };
  }, [workspaceDialogService]);

  const graphqlService = useService(GraphQLService);
  const eventSourceService = useService(EventSourceService);
  const authService = useService(AuthService);
  const nbstoreService = useService(NbstoreService);
  const serverService = useService(ServerService);
  const realtimeConnectionError = useLiveData(
    useService(RealtimeService).connectionError$
  );

  useEffect(() => {
    if (!realtimeConnectionError) return;
    notify.warning(
      {
        title: t['com.affine.realtime.connection-error.title'](),
        message: t['com.affine.realtime.connection-error.message'](),
      },
      { id: `realtime-connection-error:${realtimeConnectionError.endpoint}` }
    );
  }, [realtimeConnectionError, t]);

  useEffect(() => {
    const dispose = setupAIProvider(
      createAIRequestService(
        graphqlService.gql,
        eventSourceService.eventSource,
        nbstoreService.realtime,
        serverService.server.baseUrl
      ),
      globalDialogService,
      authService
    );
    return () => {
      dispose();
    };
  }, [
    eventSourceService,
    nbstoreService,
    workspaceDialogService,
    graphqlService,
    globalDialogService,
    authService,
    serverService,
  ]);

  useRegisterWorkspaceCommands();
  useRegisterNavigationCommands();
  useRegisterFindInPageCommands();

  return (
    <>
      <QuickSearchContainer />
      <OverCapacityNotification />
    </>
  );
};
