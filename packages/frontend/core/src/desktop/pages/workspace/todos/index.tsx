import { Checkbox, DatePicker, Input, Menu, toast } from '@affine/component';
import { TagService } from '@affine/core/modules/tag';
import {
  ViewBody,
  ViewHeader,
  ViewIcon,
  ViewTitle,
  WorkbenchService,
} from '@affine/core/modules/workbench';
import {
  filterWorkspaceTodos,
  groupWorkspaceTodosByDate,
  groupWorkspaceTodosByTag,
  sortWorkspaceTodos,
  type WorkspaceTodoDocumentQueryResult,
  type WorkspaceTodoItem,
  type WorkspaceTodoMutationResult,
  type WorkspaceTodosCompleteness,
  WorkspaceTodosService,
  type WorkspaceTodoTab,
  type WorkspaceTodoView,
} from '@affine/core/modules/workspace-todos';
import { SearchIcon } from '@blocksuite/icons/rc';
import { useLiveData, useService } from '@toeverything/infra';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import * as styles from './index.css';
import {
  applyWorkspaceTodoDocumentResult,
  applyWorkspaceTodoItem,
  createWorkspaceTodoRecoveryReloadCoordinator,
  mergeWorkspaceTodoSnapshot,
  redactWorkspaceTodoDocuments,
  workspaceTodoSnapshotPreserveDocIds,
} from './projection';

const TABS: { id: WorkspaceTodoTab; label: string }[] = [
  { id: 'open', label: 'Open' },
  { id: 'completed', label: 'Completed' },
  { id: 'all', label: 'All' },
];

const VIEWS: { id: WorkspaceTodoView; label: string }[] = [
  { id: 'list', label: 'List' },
  { id: 'date', label: 'Date' },
  { id: 'tag', label: 'Tag' },
];

const exactDateFormatter = new Intl.DateTimeFormat(undefined, {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

const completionDateFormatter = new Intl.DateTimeFormat(undefined, {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

const safeFormatInstant = (formatter: Intl.DateTimeFormat, instant: number) => {
  try {
    return formatter.format(instant);
  } catch {
    return undefined;
  }
};

const dueDateLabel = (item: WorkspaceTodoItem) => {
  if (item.dueAt !== undefined) {
    return safeFormatInstant(exactDateFormatter, item.dueAt);
  }
  return item.dueDate;
};

export const WorkspaceTodosPage = () => {
  const service = useService(WorkspaceTodosService);
  const tagService = useService(TagService);
  const workbench = useService(WorkbenchService).workbench;
  const tagMetas = useLiveData(tagService.tagList.tagMetas$);
  const indexerState = useLiveData(service.indexerState$);
  const docsListReady = useLiveData(service.docsListReady$);
  const sourceCatalogReady = useLiveData(service.sourceCatalogReady$);
  const [items, setItems] = useState<WorkspaceTodoItem[]>([]);
  const [completeness, setCompleteness] =
    useState<WorkspaceTodosCompleteness>();
  const [scanWarning, setScanWarning] = useState<string>();
  const [documentWarnings, setDocumentWarnings] = useState(
    () => new Map<string, string>()
  );
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [tab, setTab] = useState<WorkspaceTodoTab>('open');
  const [view, setView] = useState<WorkspaceTodoView>('list');
  const [pending, setPending] = useState(() => new Map<string, number>());
  const [agendaNow, setAgendaNow] = useState(Date.now);
  const requestId = useRef(0);
  const mounted = useRef(true);
  const fullReloadInFlight = useRef<Promise<
    WorkspaceTodosCompleteness | undefined
  > | null>(null);
  const initialLoadStarted = useRef(false);
  const hasSnapshot = useRef(false);
  const buildingRefreshStarted = useRef(false);
  const latestDocumentRevision = useRef(0);
  const dirtyDocumentRevisions = useRef(new Map<string, number>());
  const latestDocumentOutcomeRevision = useRef(0);
  const documentOutcomeRevisions = useRef(new Map<string, number>());
  const documentRefreshRequests = useRef(new Map<string, number>());
  const pendingDocumentIds = useRef(new Set<string>());
  const retryDocumentIds = useRef(new Set<string>());
  const documentRetryAttempts = useRef(new Map<string, number>());
  const previousSourceCatalogReady = useRef(sourceCatalogReady);
  const freshReloadRequested = useRef(0);
  const freshReloadCompleted = useRef(0);
  const freshReloadDrain = useRef<Promise<
    WorkspaceTodosCompleteness | undefined
  > | null>(null);
  const latestCompleteness = useRef<WorkspaceTodosCompleteness | undefined>(
    undefined
  );

  const reload = useCallback(
    (showInitialLoading = false) => {
      const existing = fullReloadInFlight.current;
      if (existing) {
        if (showInitialLoading && !hasSnapshot.current) setLoading(true);
        return existing;
      }
      const currentRequest = ++requestId.current;
      const startingDocumentRevision = latestDocumentRevision.current;
      const startingDocumentOutcomeRevision =
        latestDocumentOutcomeRevision.current;
      if (showInitialLoading && !hasSnapshot.current) setLoading(true);
      let current!: Promise<WorkspaceTodosCompleteness | undefined>;
      current = (async () => {
        try {
          const result = await service.query();
          if (!mounted.current || currentRequest !== requestId.current) return;
          const dirtyDocIds = workspaceTodoSnapshotPreserveDocIds(
            startingDocumentRevision,
            startingDocumentOutcomeRevision,
            dirtyDocumentRevisions.current,
            documentOutcomeRevisions.current,
            pendingDocumentIds.current,
            result.preserveDocIds
          );
          const failClosedDocIds = new Set(result.failClosedDocIds ?? []);
          setItems(previousItems => {
            let next: readonly WorkspaceTodoItem[];
            if (result.completeness === 'failed' && hasSnapshot.current) {
              next = previousItems;
            } else {
              next =
                dirtyDocIds.size === 0
                  ? result.items
                  : mergeWorkspaceTodoSnapshot(
                      previousItems,
                      result.items,
                      dirtyDocIds
                    );
              hasSnapshot.current = true;
            }
            return sortWorkspaceTodos(
              redactWorkspaceTodoDocuments(next, failClosedDocIds)
            );
          });
          if (result.completeness === 'complete') {
            for (const docId of retryDocumentIds.current) {
              if (!dirtyDocIds.has(docId)) {
                retryDocumentIds.current.delete(docId);
              }
            }
            setDocumentWarnings(previous => {
              const next = new Map(previous);
              for (const docId of next.keys()) {
                if (!dirtyDocIds.has(docId)) next.delete(docId);
              }
              return next;
            });
            for (const docId of dirtyDocumentRevisions.current.keys()) {
              if (!dirtyDocIds.has(docId)) {
                dirtyDocumentRevisions.current.delete(docId);
              }
            }
            for (const docId of documentOutcomeRevisions.current.keys()) {
              if (!dirtyDocIds.has(docId)) {
                documentOutcomeRevisions.current.delete(docId);
                documentRefreshRequests.current.delete(docId);
              }
            }
          }
          latestCompleteness.current = result.completeness;
          setCompleteness(result.completeness);
          setScanWarning(result.warning);
          return result.completeness;
        } catch (error) {
          if (!mounted.current || currentRequest !== requestId.current) return;
          latestCompleteness.current = 'failed';
          setCompleteness('failed');
          setScanWarning(
            `Workspace task scan failed. Existing rows were preserved. ${
              error instanceof Error ? error.message : String(error)
            }`
          );
          return 'failed' as const;
        } finally {
          if (fullReloadInFlight.current === current) {
            fullReloadInFlight.current = null;
          }
          if (mounted.current && currentRequest === requestId.current) {
            setLoading(false);
          }
        }
      })();
      fullReloadInFlight.current = current;
      return current;
    },
    [service]
  );

  const requestFreshReload = useCallback(() => {
    freshReloadRequested.current++;
    const existingDrain = freshReloadDrain.current;
    if (existingDrain) return existingDrain;

    let drain!: Promise<WorkspaceTodosCompleteness | undefined>;
    drain = (async () => {
      let result: WorkspaceTodosCompleteness | undefined;
      while (
        mounted.current &&
        freshReloadCompleted.current < freshReloadRequested.current
      ) {
        const requestedRevision = freshReloadRequested.current;
        const existingReload = fullReloadInFlight.current;
        if (existingReload) await existingReload;
        if (!mounted.current) break;
        result = await reload(false);
        freshReloadCompleted.current = requestedRevision;
      }
      return result;
    })().finally(() => {
      if (freshReloadDrain.current === drain) freshReloadDrain.current = null;
    });
    freshReloadDrain.current = drain;
    return drain;
  }, [reload]);

  const recoveryReloadCoordinator = useMemo(
    () =>
      createWorkspaceTodoRecoveryReloadCoordinator({
        isActive: () => mounted.current,
        getCompleteness: () => latestCompleteness.current,
        getFullReload: () => fullReloadInFlight.current,
        requestFreshReload,
      }),
    [requestFreshReload]
  );

  const refreshDocument = useCallback(
    async (docId: string, removeImmediately = false) => {
      const wasRetrying = retryDocumentIds.current.has(docId);
      const request = (documentRefreshRequests.current.get(docId) ?? 0) + 1;
      documentRefreshRequests.current.set(docId, request);
      pendingDocumentIds.current.add(docId);
      if (removeImmediately) {
        setItems(current => current.filter(item => item.ref.docId !== docId));
      }

      let result: WorkspaceTodoDocumentQueryResult;
      try {
        result = await service.queryDocument(docId);
      } catch {
        result = {
          ok: false as const,
          reason: 'sync-failed' as const,
          failClosed: false,
        };
      }
      if (
        !mounted.current ||
        documentRefreshRequests.current.get(docId) !== request
      ) {
        return;
      }
      pendingDocumentIds.current.delete(docId);
      const outcomeRevision = ++latestDocumentOutcomeRevision.current;
      documentOutcomeRevisions.current.set(docId, outcomeRevision);

      if (!result.ok) {
        if (result.failClosed) {
          setItems(current =>
            applyWorkspaceTodoDocumentResult(current, docId, result)
          );
        }
        retryDocumentIds.current.add(docId);
        documentRetryAttempts.current.set(
          docId,
          (documentRetryAttempts.current.get(docId) ?? 0) + 1
        );
        setDocumentWarnings(current => {
          const next = new Map(current);
          next.set(
            docId,
            `Could not refresh tasks from one document (${result.reason}).`
          );
          return next;
        });
        return;
      }

      setItems(current =>
        applyWorkspaceTodoDocumentResult(current, docId, result)
      );
      retryDocumentIds.current.delete(docId);
      documentRetryAttempts.current.delete(docId);
      setDocumentWarnings(current => {
        if (!current.has(docId)) return current;
        const next = new Map(current);
        next.delete(docId);
        return next;
      });
      if (wasRetrying) {
        recoveryReloadCoordinator.request().catch(console.error);
      }
    },
    [recoveryReloadCoordinator, service]
  );

  useEffect(() => {
    const requestIdRef = requestId;
    const fullReloadInFlightRef = fullReloadInFlight;
    const freshReloadDrainRef = freshReloadDrain;
    const initialLoadStartedRef = initialLoadStarted;
    const documentRetryAttemptsRef = documentRetryAttempts;
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestIdRef.current++;
      fullReloadInFlightRef.current = null;
      freshReloadDrainRef.current = null;
      recoveryReloadCoordinator.reset();
      initialLoadStartedRef.current = false;
      documentRetryAttemptsRef.current.clear();
    };
  }, [recoveryReloadCoordinator]);

  useEffect(() => {
    if (!docsListReady || initialLoadStarted.current) return;
    initialLoadStarted.current = true;
    reload(true).catch(console.error);
  }, [docsListReady, reload]);

  useEffect(() => {
    const recovered =
      sourceCatalogReady && previousSourceCatalogReady.current === false;
    previousSourceCatalogReady.current = sourceCatalogReady;
    if (!recovered || !docsListReady) return;

    // Retry only projections preserved while a local catalog was reconnecting;
    // the initial hydration latch intentionally never moves back to false.
    for (const docId of retryDocumentIds.current) {
      documentRetryAttempts.current.delete(docId);
      refreshDocument(docId).catch(console.error);
    }
    // A catalog pulse can also make a full projection stale without creating a
    // per-document retry entry. Queue one scan after any in-flight scan so its
    // warning and preserved rows converge as well.
    requestFreshReload().catch(console.error);
  }, [docsListReady, refreshDocument, requestFreshReload, sourceCatalogReady]);

  useEffect(() => {
    const retryable = [...retryDocumentIds.current].filter(
      docId => (documentRetryAttempts.current.get(docId) ?? 0) <= 3
    );
    if (retryable.length === 0) return;
    const timer = window.setTimeout(() => {
      for (const docId of retryable) {
        refreshDocument(docId).catch(console.error);
      }
    }, 750);
    return () => window.clearTimeout(timer);
  }, [documentWarnings, refreshDocument]);

  useEffect(() => {
    if (completeness !== 'building') {
      buildingRefreshStarted.current = false;
      return;
    }
    if (indexerState.indexing > 0) {
      buildingRefreshStarted.current = false;
      return;
    }
    if (buildingRefreshStarted.current || !indexerState.completed) {
      return;
    }
    buildingRefreshStarted.current = true;
    let cancelled = false;
    (async () => {
      try {
        for (let attempt = 0; attempt < 4 && !cancelled; attempt++) {
          if (attempt > 0) {
            await new Promise(resolve => window.setTimeout(resolve, 750));
          }
          if (cancelled) break;
          const result = await requestFreshReload();
          if (result !== 'building') break;
        }
      } finally {
        if (!cancelled) buildingRefreshStarted.current = false;
      }
    })().catch(console.error);
    return () => {
      cancelled = true;
    };
  }, [
    completeness,
    indexerState.completed,
    indexerState.indexing,
    requestFreshReload,
  ]);

  useEffect(() => {
    const subscription = service.documentChange$.subscribe(documentChange => {
      if (!documentChange) return;
      latestDocumentRevision.current = Math.max(
        latestDocumentRevision.current,
        documentChange.revision
      );
      dirtyDocumentRevisions.current.set(
        documentChange.docId,
        documentChange.revision
      );
      documentRetryAttempts.current.delete(documentChange.docId);
      refreshDocument(
        documentChange.docId,
        documentChange.removeImmediately
      ).catch(console.error);
    });
    return () => subscription.unsubscribe();
  }, [refreshDocument, service]);

  useEffect(() => {
    const revalidate = () => {
      for (const docId of retryDocumentIds.current) {
        documentRetryAttempts.current.delete(docId);
        refreshDocument(docId).catch(console.error);
      }
      const permissionsRevalidating = service.revalidatePermissions();
      if (
        completeness === 'failed' ||
        completeness === 'stale' ||
        completeness === 'building' ||
        !permissionsRevalidating
      ) {
        reload(false).catch(console.error);
      }
    };
    const revalidateWhenVisible = () => {
      if (document.visibilityState === 'visible') revalidate();
    };
    window.addEventListener('focus', revalidate);
    document.addEventListener('visibilitychange', revalidateWhenVisible);
    return () => {
      window.removeEventListener('focus', revalidate);
      document.removeEventListener('visibilitychange', revalidateWhenVisible);
    };
  }, [completeness, refreshDocument, reload, service]);

  const visibleItems = useMemo(() => {
    const knownTagIds = new Set(tagMetas.map(tag => tag.id));
    return filterWorkspaceTodos(
      items.filter(
        item => !item.journal || knownTagIds.has(item.journal.ownerTagId)
      ),
      tab,
      search
    );
  }, [items, search, tab, tagMetas]);

  useEffect(() => {
    if (view !== 'date') return;
    const now = Date.now();
    const nextMinute = now - (now % 60_000) + 60_000;
    const nextExactDue = visibleItems.reduce((next, item) => {
      if (item.checked || item.dueAt === undefined || item.dueAt <= now) {
        return next;
      }
      return Math.min(next, item.dueAt);
    }, Number.POSITIVE_INFINITY);
    const wakeAt = Math.min(nextMinute, nextExactDue);
    const timer = window.setTimeout(
      () => setAgendaNow(Date.now()),
      Math.max(25, wakeAt - now + 25)
    );
    return () => window.clearTimeout(timer);
  }, [agendaNow, view, visibleItems]);

  useEffect(() => {
    if (view !== 'date') return;
    const refreshAgendaClock = () => setAgendaNow(Date.now());
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') refreshAgendaClock();
    };
    window.addEventListener('focus', refreshAgendaClock);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      window.removeEventListener('focus', refreshAgendaClock);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [view]);

  const groups = useMemo(() => {
    if (view === 'date') {
      return groupWorkspaceTodosByDate(visibleItems, agendaNow);
    }
    if (view === 'tag') {
      return groupWorkspaceTodosByTag(visibleItems, tagMetas);
    }
    return [{ id: 'list', label: '', items: visibleItems }];
  }, [agendaNow, tagMetas, view, visibleItems]);

  const warning = useMemo(() => {
    const documentWarning =
      documentWarnings.size === 0
        ? undefined
        : documentWarnings.size === 1
          ? documentWarnings.values().next().value
          : `${documentWarnings.size} source documents could not be refreshed. Existing rows were preserved unless access was lost.`;
    return (
      [scanWarning, documentWarning].filter(Boolean).join(' ') || undefined
    );
  }, [documentWarnings, scanWarning]);

  const runMutation = useCallback(
    async (
      item: WorkspaceTodoItem,
      mutation: () => Promise<WorkspaceTodoMutationResult>
    ) => {
      const key = `${item.ref.docId}:${item.ref.blockId}`;
      setPending(current => {
        const next = new Map(current);
        next.set(key, (next.get(key) ?? 0) + 1);
        return next;
      });
      let result: WorkspaceTodoMutationResult;
      try {
        result = await mutation();
      } catch {
        result = { ok: false, reason: 'sync-failed' };
      }
      if (!mounted.current) return;
      setPending(current => {
        const next = new Map(current);
        const remaining = (next.get(key) ?? 1) - 1;
        if (remaining > 0) next.set(key, remaining);
        else next.delete(key);
        return next;
      });
      if (!result.ok) {
        toast(`Could not update this task (${result.reason}).`);
        return;
      }
      const outcomeRevision = ++latestDocumentOutcomeRevision.current;
      documentOutcomeRevisions.current.set(item.ref.docId, outcomeRevision);
      setItems(current => applyWorkspaceTodoItem(current, result.item));
    },
    []
  );

  const renderTodo = (item: WorkspaceTodoItem) => {
    const key = `${item.ref.docId}:${item.ref.blockId}`;
    const dateLabel = dueDateLabel(item);
    const completionLabel =
      item.checked && item.completedAt !== undefined
        ? safeFormatInstant(completionDateFormatter, item.completedAt)
        : undefined;
    const isPending = (pending.get(key) ?? 0) > 0;
    return (
      <div className={styles.row} key={key}>
        <Checkbox
          className={styles.checkbox}
          checked={item.checked}
          disabled={!item.editable || isPending}
          aria-label={`Mark ${item.text || 'task'} as ${item.checked ? 'open' : 'completed'}`}
          onChange={(_event, checked) => {
            if (item.editable && !isPending) {
              runMutation(item, () =>
                service.setChecked(item.ref, checked)
              ).catch(console.error);
            }
          }}
        />
        <button
          type="button"
          className={styles.rowContent}
          onClick={() => {
            if (item.journal) {
              workbench.open(
                `/tag/${encodeURIComponent(item.journal.ownerTagId)}/journal?date=${encodeURIComponent(item.journal.dateKey)}&blockId=${encodeURIComponent(item.ref.blockId)}`
              );
              return;
            }
            workbench.openDoc({
              docId: item.ref.docId,
              mode: 'page',
              blockIds: [item.ref.blockId],
            });
          }}
        >
          <span className={styles.todoLine}>
            <span className={styles.todoText} data-checked={item.checked}>
              {item.text || 'Untitled task'}
            </span>
          </span>
          <span className={styles.source}>
            {item.docTitle || 'Untitled document'}
            {completionLabel ? ` · Completed ${completionLabel}` : ''}
          </span>
        </button>
        <div className={styles.rowProperties}>
          <Menu
            contentOptions={{ style: { padding: '12px 16px' } }}
            items={
              <div className={styles.dateMenu}>
                <DatePicker
                  value={item.dueDate}
                  onChange={value => {
                    if (!item.editable || isPending) return;
                    runMutation(item, () =>
                      service.setDueDate(item.ref, value)
                    ).catch(console.error);
                  }}
                />
                {dateLabel ? (
                  <button
                    type="button"
                    className={styles.clearDate}
                    onClick={() => {
                      if (!item.editable || isPending) return;
                      runMutation(item, () =>
                        service.setDueDate(item.ref, undefined)
                      ).catch(console.error);
                    }}
                  >
                    Clear date
                  </button>
                ) : null}
              </div>
            }
          >
            <button
              type="button"
              className={styles.propertyButton}
              disabled={!item.editable || isPending}
            >
              {dateLabel ?? 'Add date'}
            </button>
          </Menu>
        </div>
      </div>
    );
  };

  return (
    <>
      <ViewTitle title="Workspace Todos" />
      <ViewIcon icon="allDocs" />
      <ViewHeader>
        <div className={styles.header}>Workspace Todos</div>
      </ViewHeader>
      <ViewBody>
        <div className={styles.body}>
          <main className={styles.content}>
            <h1 className={styles.title}>Workspace Todos</h1>
            <div className={styles.subtitle}>
              Tasks stay in their original documents. Changes here update the
              source block.
            </div>
            <div className={styles.toolbar}>
              <div className={styles.tabs} role="tablist">
                {TABS.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={tab === item.id}
                    data-active={tab === item.id}
                    className={styles.tab}
                    onClick={() => setTab(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <Input
                className={styles.search}
                value={search}
                onChange={setSearch}
                placeholder="Search tasks or documents"
                preFix={<SearchIcon />}
              />
            </div>
            <div className={styles.viewToolbar}>
              <span className={styles.viewLabel}>View</span>
              <div className={styles.tabs} aria-label="Todo view">
                {VIEWS.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={view === item.id}
                    data-active={view === item.id}
                    className={styles.tab}
                    onClick={() => {
                      setView(item.id);
                      if (item.id === 'date') setAgendaNow(Date.now());
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <span className={styles.viewCount}>
                {visibleItems.length}{' '}
                {visibleItems.length === 1 ? 'task' : 'tasks'}
              </span>
            </div>
            {warning ? <div className={styles.banner}>{warning}</div> : null}
            {loading ? (
              <div className={styles.empty}>Loading workspace tasks…</div>
            ) : visibleItems.length === 0 ? (
              <div className={styles.empty}>
                {search ? 'No matching tasks.' : `No ${tab} tasks.`}
              </div>
            ) : (
              <div className={styles.groups}>
                {groups.map(group => (
                  <section className={styles.group} key={group.id}>
                    {view !== 'list' ? (
                      <div className={styles.groupHeader}>
                        {group.color ? (
                          <span
                            className={styles.tagDot}
                            style={{ backgroundColor: group.color }}
                          />
                        ) : null}
                        <h2 className={styles.groupTitle}>{group.label}</h2>
                        <span className={styles.groupCount}>
                          {group.items.length}
                        </span>
                      </div>
                    ) : null}
                    <div className={styles.list}>
                      {group.items.map(renderTodo)}
                    </div>
                  </section>
                ))}
              </div>
            )}
          </main>
        </div>
      </ViewBody>
    </>
  );
};

export const Component = WorkspaceTodosPage;
