import { ServerFeature } from '@affine/graphql';
import { SearchIcon } from '@blocksuite/icons/rc';
import {
  effect,
  Entity,
  LiveData,
  onComplete,
  onStart,
} from '@toeverything/infra';
import { truncate } from 'lodash-es';
import {
  catchError,
  combineLatest,
  EMPTY,
  map,
  of,
  switchMap,
  tap,
  throttleTime,
} from 'rxjs';

import type { WorkspaceServerService } from '../../cloud';
import {
  type DocRecord,
  type DocsService,
  isHiddenSystemDocProperties,
} from '../../doc';
import type { DocDisplayMetaService } from '../../doc-display-meta';
import type { DocsSearchService } from '../../docs-search';
import type { FeatureFlagService } from '../../feature-flag';
import type { GuardService } from '../../permissions';
import type { TagService } from '../../tag';
import type { TagJournalSectionService } from '../../tag-journal';
import type { WorkspaceService } from '../../workspace';
import type { QuickSearchSession } from '../providers/quick-search-provider';
import type { QuickSearchItem } from '../types/item';
import { mergeRemoteAndLocalTagJournalDocs } from './docs-merge';

interface DocsPayload {
  docId: string;
  title?: string;
  blockId?: string | undefined;
  blockContent?: string | undefined;
  tagJournalHref?: string;
}

export class DocsQuickSearchSession
  extends Entity<{ includeTagJournal: boolean }>
  implements QuickSearchSession<'docs', DocsPayload>
{
  constructor(
    private readonly workspaceService: WorkspaceService,
    private readonly workspaceServerService: WorkspaceServerService,
    private readonly docsSearchService: DocsSearchService,
    private readonly docsService: DocsService,
    private readonly docDisplayMetaService: DocDisplayMetaService,
    private readonly featureFlagService: FeatureFlagService,
    private readonly tagService: TagService,
    private readonly tagJournalService: TagJournalSectionService,
    private readonly guardService: GuardService
  ) {
    super();
  }

  private readonly isSupportServerIndexer = () =>
    this.workspaceServerService.server?.config$.value.features.includes(
      ServerFeature.Indexer
    ) ?? false;

  private readonly isEnableBatterySaveMode = () =>
    this.featureFlagService.flags.enable_battery_save_mode.value;

  private readonly isActiveTagJournalDoc = (docId: string) => {
    const record = this.docsService.list.doc$(docId).value;
    return (
      !!record &&
      isHiddenSystemDocProperties(record.properties$.value) &&
      (this.workspaceService.workspace.flavour === 'local' ||
        this.guardService.can$('Doc_Read', docId).value === true) &&
      this.tagJournalService.isActiveContentSource(
        docId,
        record.properties$.value
      )
    );
  };

  private readonly isIndexerLoading$ = this.docsSearchService.indexerState$.map(
    ({ completed }) => {
      return !completed;
    }
  );

  private readonly isQueryLoading$ = new LiveData(false);

  isCloudWorkspace = this.workspaceService.workspace.flavour !== 'local';

  searchLocallyItem = {
    id: 'search-locally',
    source: 'docs',
    label: {
      title: {
        i18nKey: 'com.affine.quicksearch.search-locally',
      },
    },
    score: 1000,
    icon: SearchIcon,
    payload: {
      docId: '',
    },
    beforeSubmit: () => {
      this.searchLocally = true;
      this.query(this.lastQuery);
      return false;
    },
  } as QuickSearchItem<'docs', DocsPayload>;

  isLoading$ = LiveData.computed(get => {
    return (
      (this.isCloudWorkspace ? false : get(this.isIndexerLoading$)) ||
      get(this.isQueryLoading$)
    );
  });

  error$ = new LiveData<any>(null);

  lastQuery = '';

  items$ = new LiveData<QuickSearchItem<'docs', DocsPayload>[]>([]);

  searchLocally = !this.isCloudWorkspace;

  query = effect(
    tap(query => {
      this.lastQuery = query;
    }),
    throttleTime<string>(500, undefined, {
      leading: false,
      trailing: true,
    }),
    switchMap((query: string) => {
      let out;
      if (!query) {
        out = of({ items: [], useLocalLabel: false });
      } else {
        const preferRemote =
          !this.searchLocally && this.isSupportServerIndexer();
        const preferMode =
          this.searchLocally || !this.isSupportServerIndexer()
            ? 'local'
            : 'remote';
        const remoteSearch$ = this.docsSearchService.search$(query, 'remote');
        const localSearch$ = this.docsSearchService.search$(query, 'local');
        const tolerantRemoteSearch$ = remoteSearch$.pipe(
          map(docs => ({ docs, failed: false as const })),
          catchError(() => of({ docs: [], failed: true as const }))
        );
        const tolerantLocalSearch$ = localSearch$.pipe(
          catchError(() => of([]))
        );
        const search$ = preferRemote
          ? this.props.includeTagJournal
            ? combineLatest([tolerantRemoteSearch$, tolerantLocalSearch$]).pipe(
                map(([remote, localDocs]) =>
                  mergeRemoteAndLocalTagJournalDocs(
                    remote,
                    localDocs,
                    this.isActiveTagJournalDoc
                  )
                )
              )
            : remoteSearch$.pipe(
                switchMap(docs => {
                  if (docs.length > 0) {
                    return of({ docs, useLocalLabel: false });
                  }
                  return localSearch$.pipe(
                    map(localDocs => ({
                      docs: localDocs,
                      useLocalLabel: true,
                    }))
                  );
                }),
                catchError(() =>
                  localSearch$.pipe(
                    map(localDocs => ({
                      docs: localDocs,
                      useLocalLabel: true,
                    }))
                  )
                )
              )
          : this.docsSearchService.search$(query, preferMode).pipe(
              map(docs => ({
                docs,
                useLocalLabel: preferMode === 'local',
              }))
            );

        out = search$.pipe(
          map(({ docs, useLocalLabel }) => {
            const items = docs
              .map(doc => {
                const docRecord = this.docsService.list.doc$(doc.docId).value;
                return [doc, docRecord] as const;
              })
              .filter(
                (props): props is [(typeof props)[0], DocRecord] => !!props[1]
              )
              .flatMap(([doc, docRecord]) => {
                const properties = docRecord.properties$.value;
                const hidden = isHiddenSystemDocProperties(properties);
                let tagJournalHref: string | undefined;
                let logicalTitle: string | undefined;
                if (hidden) {
                  if (
                    !this.props.includeTagJournal ||
                    !this.isActiveTagJournalDoc(docRecord.id)
                  ) {
                    return [];
                  }
                  const tagId = properties.ownerTagId;
                  const dateKey = properties.journalDate;
                  if (
                    typeof tagId !== 'string' ||
                    typeof dateKey !== 'string'
                  ) {
                    return [];
                  }
                  const tag = this.tagService.tagList.tagByTagId$(tagId).value;
                  if (!tag) return [];
                  logicalTitle = `#${tag.value$.value || 'Untitled tag'} · ${dateKey}`;
                  const blockQuery = doc.blockId
                    ? `&blockId=${encodeURIComponent(doc.blockId)}`
                    : '';
                  tagJournalHref = `/tag/${encodeURIComponent(tagId)}/journal?date=${encodeURIComponent(dateKey)}${blockQuery}`;
                }
                const { title, icon, updatedDate } =
                  this.docDisplayMetaService.getDocDisplayMeta(docRecord);
                return {
                  id: 'doc:' + docRecord.id,
                  source: 'docs',
                  group: {
                    id: 'docs',
                    label: {
                      i18nKey: useLocalLabel
                        ? 'com.affine.quicksearch.group.searchfor-locally'
                        : 'com.affine.quicksearch.group.searchfor',
                      options: { query: truncate(query) },
                    },
                    score: 5,
                  },
                  label: {
                    title: logicalTitle ?? title,
                    subTitle: doc.blockContent,
                  },
                  score: doc.score,
                  icon,
                  timestamp: updatedDate,
                  payload: { ...doc, tagJournalHref },
                } as QuickSearchItem<'docs', DocsPayload>;
              });
            return { items, useLocalLabel };
          })
        );
      }
      return out.pipe(
        tap(({ items, useLocalLabel }) => {
          this.items$.next(
            this.isSupportServerIndexer() &&
              !this.searchLocally &&
              !this.isEnableBatterySaveMode() &&
              !useLocalLabel
              ? [...items, this.searchLocallyItem]
              : items
          );
          this.isQueryLoading$.next(false);
        }),
        onStart(() => {
          this.error$.next(null);
          this.items$.next(
            this.isSupportServerIndexer() &&
              !this.searchLocally &&
              !this.isEnableBatterySaveMode()
              ? [this.searchLocallyItem]
              : []
          );
          this.isQueryLoading$.next(true);
        }),
        catchError(err => {
          this.error$.next(err instanceof Error ? err.message : err);
          this.items$.next(
            this.isSupportServerIndexer() &&
              !this.searchLocally &&
              !this.isEnableBatterySaveMode()
              ? [this.searchLocallyItem]
              : []
          );
          this.isQueryLoading$.next(false);
          return EMPTY;
        }),
        onComplete(() => {})
      );
    })
  );

  // TODO(@EYHN): load more

  override dispose(): void {
    this.query.unsubscribe();
  }
}
