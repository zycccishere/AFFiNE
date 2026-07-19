// packages/frontend/core/src/blocksuite/ai/hooks/useChatPanelConfig.ts
import { AIPlaygroundService } from '@affine/core/modules/ai-button/services/playground';
import { AIReasoningService } from '@affine/core/modules/ai-button/services/reasoning';
import { CollectionService } from '@affine/core/modules/collection';
import {
  type DocRecord,
  DocsService,
  isHiddenSystemDocProperties,
} from '@affine/core/modules/doc';
import { DocDisplayMetaService } from '@affine/core/modules/doc-display-meta';
import { DocsSearchService } from '@affine/core/modules/docs-search';
import { GuardService } from '@affine/core/modules/permissions';
import {
  type SearchCollectionMenuAction,
  type SearchDocMenuAction,
  SearchMenuService,
  type SearchTagMenuAction,
} from '@affine/core/modules/search-menu/services';
import { TagService } from '@affine/core/modules/tag';
import { TagJournalSectionService } from '@affine/core/modules/tag-journal';
import { WorkspaceService } from '@affine/core/modules/workspace';
import { createSignalFromObservable } from '@blocksuite/affine/shared/utils';
import { useFramework } from '@toeverything/infra';
import { useCallback, useMemo } from 'react';
import { firstValueFrom, timeout } from 'rxjs';

import { LocalWorkspaceTextToolExecutor } from '../../../blocksuite/ai/runtime/request/local-workspace-tools';
import type { LocalWorkspaceContextProvider } from '../../../blocksuite/ai/runtime/request/service';
import {
  extractMarkdownFromDoc,
  getMarkdownReplacementCompatibility,
} from '../../../blocksuite/ai/utils/extract';

const MAX_LOCAL_AI_DOCUMENTS = 1000;
const MAX_LOCAL_AI_DOCUMENT_INDEX_BYTES = 256 * 1024;
const MAX_LOCAL_AI_CURRENT_DOCUMENT_BYTES = 512 * 1024;
// Keep the serialized tool envelope below the main process's 1 MiB limit even
// after Markdown quotes, backslashes and line breaks are JSON escaped.
const MAX_LOCAL_AI_READ_DOCUMENT_BYTES = 384 * 1024;
const MAX_LOCAL_AI_DOCUMENT_TITLE_CHARS = 512;
const MAX_LOCAL_TAG_JOURNAL_SEARCH_DOCS = 250;
const MAX_LOCAL_TAG_JOURNAL_RESULTS = 25;
const LOCAL_DOCUMENT_SYNC_TIMEOUT_MS = 12_000;
const LOCAL_SEARCH_DOCUMENT_SYNC_TIMEOUT_MS = 1_500;
const LOCAL_TAG_JOURNAL_SEARCH_DEADLINE_MS = 20_000;
const LOCAL_DOCUMENT_PERMISSION_TIMEOUT_MS = 8_000;

type LocalDocumentDescriptor = {
  title: string;
  route?: string;
  tagId?: string;
  dateKey?: string;
};

function truncateUtf8(value: string, maxBytes: number) {
  const encoder = new TextEncoder();
  if (encoder.encode(value).byteLength <= maxBytes) {
    return { value, truncated: false };
  }

  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encoder.encode(value.slice(0, middle)).byteLength <= maxBytes) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  let end = low;
  if (end > 0 && /[\uD800-\uDBFF]/u.test(value[end - 1])) {
    end -= 1;
  }
  return { value: value.slice(0, end), truncated: true };
}

export function useAIChatConfig() {
  const framework = useFramework();

  const reasoningService = framework.get(AIReasoningService);
  const playgroundService = framework.get(AIPlaygroundService);
  const docDisplayMetaService = framework.get(DocDisplayMetaService);
  const workspaceService = framework.get(WorkspaceService);
  const searchMenuService = framework.get(SearchMenuService);
  const docsSearchService = framework.get(DocsSearchService);
  const tagService = framework.get(TagService);
  const collectionService = framework.get(CollectionService);
  const docsService = framework.get(DocsService);
  const tagJournalService = framework.get(TagJournalSectionService);
  const guardService = framework.get(GuardService);

  const canReadLocalDocument = useCallback(
    async (docId: string) => {
      if (workspaceService.workspace.flavour === 'local') return true;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          guardService.can('Doc_Read', docId),
          new Promise<false>(resolve => {
            timeoutHandle = setTimeout(
              () => resolve(false),
              LOCAL_DOCUMENT_PERMISSION_TIMEOUT_MS
            );
          }),
        ]);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    },
    [guardService, workspaceService]
  );

  const canReadLocalDocumentFromCache = useCallback(
    (docId: string) =>
      workspaceService.workspace.flavour === 'local' ||
      guardService.can$('Doc_Read', docId).value === true,
    [guardService, workspaceService]
  );

  const describeLocalDocument = useCallback(
    (record: DocRecord): LocalDocumentDescriptor | null => {
      const properties = record.properties$.value;
      if (!isHiddenSystemDocProperties(properties)) {
        return { title: record.title$.value || 'Untitled' };
      }
      if (!tagJournalService.isActiveContentSource(record.id, properties)) {
        return null;
      }
      const tagId = properties.ownerTagId;
      const dateKey = properties.journalDate;
      if (typeof tagId !== 'string' || typeof dateKey !== 'string') {
        return null;
      }
      const tag = tagService.tagList.tagByTagId$(tagId).value;
      if (!tag) return null;
      return {
        title: `#${tag.value$.value || 'Untitled tag'} · ${dateKey}`,
        route: `/tag/${encodeURIComponent(tagId)}/journal?date=${encodeURIComponent(dateKey)}`,
        tagId,
        dateKey,
      };
    },
    [tagJournalService, tagService]
  );

  const readLocalDocument = useCallback(
    async (
      workspaceId: string,
      docId: string,
      syncTimeoutMs = LOCAL_DOCUMENT_SYNC_TIMEOUT_MS
    ) => {
      const workspace = workspaceService.workspace;
      if (workspace.id !== workspaceId) {
        throw new Error('The active workspace changed before local reading.');
      }
      const record = docsService.list.doc$(docId).value;
      if (!record || record.trash$.value) {
        throw new Error('The requested document is not available.');
      }
      if (!(await canReadLocalDocument(docId))) {
        throw new Error('You do not have permission to read this document.');
      }
      const descriptor = describeLocalDocument(record);
      if (!descriptor) {
        throw new Error(
          'The requested hidden document is not an active Tag Journal section.'
        );
      }
      const opened = docsService.open(docId);
      const undoPriority = opened.doc.addPriorityLoad(10);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          opened.doc.waitForSyncReady(),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error('Local document sync timed out.')),
              syncTimeoutMs
            );
          }),
        ]);
        const extractedMarkdown = await extractMarkdownFromDoc(
          opened.doc.blockSuiteDoc
        );
        const localMarkdown = truncateUtf8(
          extractedMarkdown,
          MAX_LOCAL_AI_READ_DOCUMENT_BYTES
        );
        const compatibility = getMarkdownReplacementCompatibility(
          opened.doc.blockSuiteDoc
        );
        return {
          docId,
          ...descriptor,
          markdown: localMarkdown.value,
          truncated: localMarkdown.truncated,
          partial: !compatibility.compatible || localMarkdown.truncated,
          lossless: false,
          markdownCompatible: compatibility.compatible,
          incompatibilities: compatibility.reasons,
          source: 'local-workspace',
        };
      } finally {
        if (timeout) clearTimeout(timeout);
        undoPriority();
        opened.release();
      }
    },
    [canReadLocalDocument, describeLocalDocument, docsService, workspaceService]
  );

  const searchLocalTagJournal = useCallback(
    async (workspaceId: string, query: string) => {
      const normalizedQuery = query.trim().toLocaleLowerCase();
      if (!normalizedQuery) throw new Error('query must not be blank.');
      const indexedMatches = await firstValueFrom(
        docsSearchService
          .search$(query, 'local')
          .pipe(timeout({ first: 5_000 }))
      ).catch(() => []);
      const indexedCandidates = indexedMatches.flatMap(match => {
        const record = docsService.list.doc$(match.docId).value;
        if (!record || record.trash$.value) return [];
        const properties = record.properties$.value;
        if (
          !isHiddenSystemDocProperties(properties) ||
          !tagJournalService.isActiveContentSource(record.id, properties)
        ) {
          return [];
        }
        const descriptor = describeLocalDocument(record);
        if (!descriptor) return [];
        return [{ record, descriptor, match }];
      });
      const indexedPermissions = await Promise.all(
        indexedCandidates.map(({ record }) => canReadLocalDocument(record.id))
      );
      const indexedResults = indexedCandidates.flatMap(
        ({ record, descriptor, match }, index) =>
          indexedPermissions[index]
            ? [
                {
                  docId: record.id,
                  ...descriptor,
                  blockId: match.blockId,
                  excerpt: match.blockContent || match.title,
                },
              ]
            : []
      );
      if (indexedCandidates.length) {
        return {
          query,
          results: indexedResults.slice(0, MAX_LOCAL_TAG_JOURNAL_RESULTS),
          truncated: indexedResults.length > MAX_LOCAL_TAG_JOURNAL_RESULTS,
          source: 'local-index',
        };
      }

      // The native indexer can reject an independently synchronized document
      // snapshot. Fall back to a strictly time-bounded scan so one bad section
      // cannot keep the renderer working after the main process's 30s client
      // tool deadline.
      const deadline = Date.now() + LOCAL_TAG_JOURNAL_SEARCH_DEADLINE_MS;
      const candidates = docsService.list.docs$.value
        .filter(record => {
          const properties = record.properties$.value;
          return (
            !record.trash$.value &&
            isHiddenSystemDocProperties(properties) &&
            tagJournalService.isActiveContentSource(record.id, properties)
          );
        })
        .slice(0, MAX_LOCAL_TAG_JOURNAL_SEARCH_DOCS);
      const results: Array<Record<string, unknown>> = [];
      for (const record of candidates) {
        if (Date.now() >= deadline) break;
        let document: Awaited<ReturnType<typeof readLocalDocument>>;
        try {
          document = await readLocalDocument(
            workspaceId,
            record.id,
            Math.min(
              LOCAL_SEARCH_DOCUMENT_SYNC_TIMEOUT_MS,
              Math.max(1, deadline - Date.now())
            )
          );
        } catch {
          continue;
        }
        const haystack = `${document.title}\n${document.dateKey ?? ''}\n${document.markdown}`;
        const index = haystack.toLocaleLowerCase().indexOf(normalizedQuery);
        if (index < 0) continue;
        const start = Math.max(0, index - 180);
        const end = Math.min(haystack.length, index + query.length + 260);
        results.push({
          docId: document.docId,
          title: document.title,
          tagId: document.tagId,
          dateKey: document.dateKey,
          route: document.route,
          excerpt: haystack.slice(start, end).replace(/\s+/gu, ' ').trim(),
        });
        if (results.length >= MAX_LOCAL_TAG_JOURNAL_RESULTS) break;
      }
      return {
        query,
        results,
        truncated:
          Date.now() >= deadline ||
          candidates.length === MAX_LOCAL_TAG_JOURNAL_SEARCH_DOCS ||
          results.length === MAX_LOCAL_TAG_JOURNAL_RESULTS,
        source: 'bounded-local-scan',
      };
    },
    [
      describeLocalDocument,
      canReadLocalDocument,
      docsSearchService,
      docsService,
      readLocalDocument,
      tagJournalService,
    ]
  );

  const localWorkspaceTextTools = useMemo(
    () =>
      new LocalWorkspaceTextToolExecutor(
        (workspaceId, docId) => {
          const workspace = workspaceService.workspace;
          if (workspace.id !== workspaceId) return null;
          return workspace.docCollection.getDoc(docId)?.getStore() ?? null;
        },
        Date.now,
        () => crypto.randomUUID(),
        {
          searchTagJournal: searchLocalTagJournal,
          readDocument: readLocalDocument,
        }
      ),
    [readLocalDocument, searchLocalTagJournal, workspaceService]
  );

  const localWorkspaceContextProvider =
    useCallback<LocalWorkspaceContextProvider>(
      async ({ workspaceId, docId, toolsConfig }) => {
        const workspace = workspaceService.workspace;
        if (workspace.id !== workspaceId) {
          throw new Error(
            'The active workspace changed before AI context capture.'
          );
        }

        const documentCandidates =
          toolsConfig?.searchWorkspace === false
            ? []
            : workspace.docCollection.meta.docMetas.filter(meta => !meta.trash);
        const permissionOmitted = documentCandidates.some(
          meta => !canReadLocalDocumentFromCache(meta.id)
        );
        const allDocuments = documentCandidates
          .filter(meta => canReadLocalDocumentFromCache(meta.id))
          .flatMap(meta => {
            const record = docsService.list.doc$(meta.id).value;
            if (!record) return [];
            const descriptor = describeLocalDocument(record);
            if (!descriptor) return [];
            return [
              {
                docId: meta.id,
                title: descriptor.title.slice(
                  0,
                  MAX_LOCAL_AI_DOCUMENT_TITLE_CHARS
                ),
                createdAt: Number.isFinite(meta.createDate)
                  ? new Date(meta.createDate).toISOString()
                  : undefined,
                updatedAt:
                  meta.updatedDate && Number.isFinite(meta.updatedDate)
                    ? new Date(meta.updatedDate).toISOString()
                    : undefined,
              },
            ];
          });
        const encoder = new TextEncoder();
        const documents = [] as typeof allDocuments;
        let documentIndexBytes = 2;
        for (const document of allDocuments) {
          if (documents.length >= MAX_LOCAL_AI_DOCUMENTS) break;
          const documentBytes = encoder.encode(
            JSON.stringify(document)
          ).byteLength;
          if (
            documentIndexBytes + documentBytes >
            MAX_LOCAL_AI_DOCUMENT_INDEX_BYTES
          ) {
            break;
          }
          documents.push(document);
          documentIndexBytes += documentBytes;
        }
        const documentsTruncated =
          permissionOmitted || documents.length < allDocuments.length;

        if (!docId || toolsConfig?.readingDocs === false) {
          return {
            documents,
            documentsTruncated,
          };
        }

        const doc = workspace.docCollection.getDoc(docId);
        const store = doc?.getStore();
        if (!store) {
          return {
            documents,
            documentsTruncated,
          };
        }
        let markdown: string;
        try {
          markdown = await extractMarkdownFromDoc(store);
        } catch (error) {
          console.warn(
            'Failed to extract the current document for local AI fallback.',
            error
          );
          const title =
            workspace.docCollection.meta.getDocMeta(docId)?.title || 'Untitled';
          return {
            documents,
            documentsTruncated,
            // Text tools operate directly on the loaded BlockSuite store and
            // do not depend on Markdown extraction. Keep the current-document
            // identity available even when this lossy read fallback fails.
            currentDocument: {
              docId,
              title: title.slice(0, MAX_LOCAL_AI_DOCUMENT_TITLE_CHARS),
              markdown: '',
              truncated: true,
              markdownReplacementCompatible: false,
              markdownReplacementIncompatibilities: ['extraction-failed'],
            },
          };
        }
        const localMarkdown = truncateUtf8(
          markdown,
          MAX_LOCAL_AI_CURRENT_DOCUMENT_BYTES
        );
        const title =
          workspace.docCollection.meta.getDocMeta(docId)?.title || 'Untitled';
        const markdownCompatibility =
          getMarkdownReplacementCompatibility(store);
        return {
          documents,
          documentsTruncated,
          currentDocument: {
            docId,
            title: title.slice(0, MAX_LOCAL_AI_DOCUMENT_TITLE_CHARS),
            markdown: localMarkdown.value,
            truncated: localMarkdown.truncated,
            markdownReplacementCompatible:
              markdownCompatibility.compatible && !localMarkdown.truncated,
            markdownReplacementIncompatibilities: localMarkdown.truncated
              ? [...markdownCompatibility.reasons, 'truncated']
              : markdownCompatibility.reasons,
          },
        };
      },
      [
        canReadLocalDocumentFromCache,
        describeLocalDocument,
        docsService,
        workspaceService,
      ]
    );

  const reasoningConfig = {
    enabled: reasoningService.enabled,
    setEnabled: reasoningService.setEnabled,
  };

  const playgroundConfig = {
    visible: playgroundService.visible,
  };

  const docDisplayConfig = {
    getIcon: (docId: string) => {
      return docDisplayMetaService.icon$(docId, { type: 'lit' }).value;
    },
    getTitle: (docId: string) => {
      return docDisplayMetaService.title$(docId).value;
    },
    getTitleSignal: (docId: string) => {
      const title$ = docDisplayMetaService.title$(docId);
      return createSignalFromObservable(title$, '');
    },
    getDocMeta: (docId: string) => {
      const docRecord = docsService.list.doc$(docId).value;
      return docRecord?.meta$.value ?? null;
    },
    getDocPrimaryMode: (docId: string) => {
      const docRecord = docsService.list.doc$(docId).value;
      return docRecord?.primaryMode$.value ?? 'page';
    },
    getDoc: (docId: string) => {
      const doc = workspaceService.workspace.docCollection.getDoc(docId);
      return doc?.getStore() ?? null;
    },
    getReferenceDocs: (docIds: string[]) => {
      const docs$ = docsSearchService.watchRefsFrom(docIds);
      return createSignalFromObservable(docs$, []);
    },
    getTags: () => {
      const tagMetas$ = tagService.tagList.tagMetas$;
      return createSignalFromObservable(tagMetas$, []);
    },
    getTagTitle: (tagId: string) => {
      const tag$ = tagService.tagList.tagByTagId$(tagId);
      return tag$.value?.value$.value ?? '';
    },
    getTagPageIds: (tagId: string) => {
      const tag$ = tagService.tagList.tagByTagId$(tagId);
      if (!tag$) return [];
      return tag$.value?.pageIds$.value ?? [];
    },
    getCollections: () => {
      const collectionMetas$ = collectionService.collectionMetas$;
      return createSignalFromObservable(collectionMetas$, []);
    },
    getCollectionPageIds: (collectionId: string) => {
      const collection$ = collectionService.collection$(collectionId);
      // TODO: lack of documents that meet the collection rules
      return collection$?.value?.info$.value.allowList ?? [];
    },
  };

  const searchMenuConfig = {
    getDocMenuGroup: (
      query: string,
      action: SearchDocMenuAction,
      abortSignal: AbortSignal
    ) => {
      return searchMenuService.getDocMenuGroup(query, action, abortSignal);
    },
    getTagMenuGroup: (
      query: string,
      action: SearchTagMenuAction,
      abortSignal: AbortSignal
    ) => {
      return searchMenuService.getTagMenuGroup(query, action, abortSignal);
    },
    getCollectionMenuGroup: (
      query: string,
      action: SearchCollectionMenuAction,
      abortSignal: AbortSignal
    ) => {
      return searchMenuService.getCollectionMenuGroup(
        query,
        action,
        abortSignal
      );
    },
  };

  return {
    reasoningConfig,
    docDisplayConfig,
    searchMenuConfig,
    playgroundConfig,
    localWorkspaceContextProvider,
    localWorkspaceToolExecutor: localWorkspaceTextTools.execute,
  };
}
