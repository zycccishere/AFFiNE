import { Button } from '@affine/component';
import type { AffineEditorContainer } from '@affine/core/blocksuite/block-suite-editor';
import { useGuard } from '@affine/core/components/guard';
import { installBlocksuiteEditorPhysicalShortcuts } from '@affine/core/components/hooks/affine/use-register-blocksuite-editor-physical-shortcuts';
import { PageDetailEditor } from '@affine/core/components/page-detail-editor';
import { DocsService } from '@affine/core/modules/doc';
import { type Editor, EditorsService } from '@affine/core/modules/editor';
import { GuardService } from '@affine/core/modules/permissions';
import type { Tag } from '@affine/core/modules/tag';
import {
  type TagJournalSectionRecord,
  TagJournalSectionService,
} from '@affine/core/modules/tag-journal';
import { WorkbenchLink } from '@affine/core/modules/workbench';
import { WorkspaceService } from '@affine/core/modules/workspace';
import { FrameworkScope, useLiveData, useService } from '@toeverything/infra';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {
  advanceConfirmedTagJournalRecord,
  advanceLatchedPermission,
  canRenderValidatedTagJournalContent,
  getTagJournalContentAvailability,
  getTagJournalContentValidationKey,
  getTagJournalEditorSelector,
  getTagJournalRecordForRender,
  getTagJournalSectionShellAvailability,
  type LatchedPermissionState,
  resolveLatchedPermission,
} from './section-shell-state';
import * as styles from './styles.css';

const SECTION_PERMISSION_TIMEOUT_MS = 10_000;
const SECTION_VALIDATION_TIMEOUT_MS = 10_000;

type SectionDoc = ReturnType<DocsService['open']>['doc'];

const ScopedSectionEditor = ({
  doc,
  readonly,
  focusBlockId,
}: {
  doc: SectionDoc;
  readonly: boolean;
  focusBlockId?: string;
}) => {
  const [editor, setEditor] = useState<Editor>();

  useLayoutEffect(() => {
    const next = doc.scope.get(EditorsService).createEditor();
    setEditor(next);
    return () => {
      next.dispose();
    };
  }, [doc]);

  useLayoutEffect(() => {
    editor?.setSelector(getTagJournalEditorSelector(focusBlockId));
  }, [editor, focusBlockId]);

  const onEditorReady = useCallback(
    (editorContainer: AffineEditorContainer) => {
      if (!editor) return;
      const unbind = editor.bindEditorContainer(editorContainer);
      const uninstallShortcuts = installBlocksuiteEditorPhysicalShortcuts(
        editorContainer,
        {
          isMacOS: environment.isMacOs,
          trash: false,
        }
      );
      return () => {
        uninstallShortcuts();
        unbind();
      };
    },
    [editor]
  );

  if (!editor) {
    return <div className={styles.sectionLoading}>Preparing editor…</div>;
  }

  return (
    <FrameworkScope scope={doc.scope}>
      <FrameworkScope scope={editor.scope}>
        <div className={styles.sectionEditor}>
          <PageDetailEditor
            contentOnly
            readonly={readonly}
            onLoad={onEditorReady}
          />
        </div>
      </FrameworkScope>
    </FrameworkScope>
  );
};

function useLatchedPermission(
  key: string,
  value: boolean | undefined
): boolean | undefined {
  const [state, setState] = useState<LatchedPermissionState>(() => ({
    key,
    value,
  }));
  const resolved = resolveLatchedPermission(state, key, value);

  useLayoutEffect(() => {
    setState(current => advanceLatchedPermission(current, key, value));
  }, [key, value]);

  return resolved;
}

const SectionEditor = ({
  contentDocId,
  focusBlockId,
}: {
  contentDocId: string;
  focusBlockId?: string;
}) => {
  const docsService = useService(DocsService);
  const guardService = useService(GuardService);
  const workspace = useService(WorkspaceService).workspace;
  const guardCanRead = useGuard('Doc_Read', contentDocId);
  const guardCanEdit = useGuard('Doc_Update', contentDocId);
  const isLocal = workspace.flavour === 'local';
  const latchedCanRead = useLatchedPermission(contentDocId, guardCanRead);
  const latchedCanEdit = useLatchedPermission(contentDocId, guardCanEdit);
  const canRead = isLocal ? true : latchedCanRead;
  const canEdit = isLocal ? true : latchedCanEdit;
  const [doc, setDoc] = useState<ReturnType<DocsService['open']>['doc'] | null>(
    null
  );
  const [error, setError] = useState<string>();
  const [retryToken, setRetryToken] = useState(0);
  const [permissionRetryToken, setPermissionRetryToken] = useState(0);
  const [permissionTimedOut, setPermissionTimedOut] = useState(false);

  useEffect(() => {
    setPermissionTimedOut(false);
    if (
      isLocal ||
      (canRead !== undefined && (!canRead || canEdit !== undefined))
    ) {
      return;
    }
    const timeout = window.setTimeout(
      () => setPermissionTimedOut(true),
      SECTION_PERMISSION_TIMEOUT_MS
    );
    return () => window.clearTimeout(timeout);
  }, [canEdit, canRead, contentDocId, isLocal, permissionRetryToken]);

  useLayoutEffect(() => {
    if (!canRead) {
      setDoc(null);
      setError(undefined);
      return;
    }
    let release: (() => void) | undefined;

    try {
      const opened = docsService.open(contentDocId);
      release = opened.release;
      setError(undefined);
      setDoc(opened.doc);
    } catch (error) {
      setDoc(null);
      setError(error instanceof Error ? error.message : String(error));
    }

    return () => {
      release?.();
      release = undefined;
    };
  }, [canRead, contentDocId, docsService, retryToken]);

  if (canRead === undefined && permissionTimedOut) {
    return (
      <div className={styles.sectionError}>
        <div>Unable to verify permission for this section.</div>
        <Button
          variant="plain"
          onClick={() => {
            setPermissionRetryToken(value => value + 1);
            guardService.revalidateCan('Doc_Read', contentDocId);
          }}
        >
          Retry permission check
        </Button>
      </div>
    );
  }
  if (
    canRead === undefined ||
    (canRead && canEdit === undefined && !permissionTimedOut)
  ) {
    return <div className={styles.sectionLoading}>Checking permissions…</div>;
  }
  if (!canRead) {
    return (
      <div className={styles.sectionError}>
        You do not have permission to read this section.
      </div>
    );
  }
  if (error) {
    return (
      <div className={styles.sectionError}>
        <div>{error}</div>
        <Button
          variant="plain"
          onClick={() => {
            setError(undefined);
            setDoc(null);
            setRetryToken(value => value + 1);
          }}
        >
          Retry opening section
        </Button>
      </div>
    );
  }
  if (!doc) {
    return <div className={styles.sectionLoading}>Loading section…</div>;
  }

  return (
    <ScopedSectionEditor
      doc={doc}
      readonly={canEdit !== true}
      focusBlockId={focusBlockId}
    />
  );
};

export const TagJournalSectionShell = ({
  tag,
  dateKey,
  initiallyExpanded = true,
  expandVirtualInitially = false,
  showJournalLink = false,
  focusBlockId,
}: {
  tag: Tag;
  dateKey: string;
  initiallyExpanded?: boolean;
  expandVirtualInitially?: boolean;
  showJournalLink?: boolean;
  focusBlockId?: string;
}) => {
  const service = useService(TagJournalSectionService);
  const docsService = useService(DocsService);
  const storageReady = useLiveData(service.storageReady$);
  const tagName = useLiveData(tag.value$);
  const tagColor = useLiveData(tag.color$);
  const identity = useMemo(
    () => service.getIdentity(tag.id, dateKey),
    [dateKey, service, tag.id]
  );
  const recordState$ = useMemo(
    () => service.sectionState$(identity.sectionId),
    [identity.sectionId, service]
  );
  const recordState = useLiveData(recordState$);
  const storedRecord =
    recordState.status === 'ready' ? recordState.record : undefined;
  const availability = getTagJournalSectionShellAvailability(
    storageReady,
    recordState.status
  );
  const mutationsReady = availability === 'ready';
  const [expanded, setExpanded] = useState(
    initiallyExpanded && (expandVirtualInitially || storedRecord !== undefined)
  );
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const currentSectionId = useRef(identity.sectionId);
  const mutationsReadyRef = useRef(mutationsReady);
  const mutationEpochRef = useRef(0);
  const mountedRef = useRef(false);
  const confirmedRecordRef = useRef<
    { sectionId: string; record: TagJournalSectionRecord } | undefined
  >(undefined);
  const record = getTagJournalRecordForRender(
    recordState,
    identity.sectionId,
    confirmedRecordRef.current
  );

  useLayoutEffect(() => {
    confirmedRecordRef.current = advanceConfirmedTagJournalRecord(
      recordState,
      identity.sectionId,
      confirmedRecordRef.current
    );
  }, [identity.sectionId, recordState]);

  const expectedContentIdentity = useMemo(
    () => ({
      sectionId: identity.sectionId,
      contentDocId: identity.contentDocId,
      tagId: tag.id,
      dateKey,
    }),
    [dateKey, identity.contentDocId, identity.sectionId, tag.id]
  );
  const contentKey = getTagJournalContentValidationKey(expectedContentIdentity);
  const validatedContentKeyRef = useRef<string | undefined>(undefined);
  const isActive = record?.state === 'active';
  const contentRecord$ = useMemo(
    () =>
      isActive
        ? docsService.list.doc$(expectedContentIdentity.contentDocId)
        : undefined,
    [docsService.list, expectedContentIdentity.contentDocId, isActive]
  );
  const contentRecord = useLiveData(contentRecord$);
  const contentCatalogReady = useLiveData(docsService.list.isLoaded$);
  const contentPropertiesReady = useLiveData(docsService.propertiesReady$);
  const contentProperties = useLiveData(contentRecord?.properties$);
  const contentTrash = useLiveData(contentRecord?.trash$);
  const contentAvailability = isActive
    ? getTagJournalContentAvailability({
        expected: expectedContentIdentity,
        catalogReady: contentCatalogReady,
        propertiesReady: contentPropertiesReady,
        contentRecordExists: !!contentRecord,
        properties: contentProperties,
        trash: contentTrash,
      })
    : 'missing';

  useLayoutEffect(() => {
    if (contentAvailability === 'valid') {
      validatedContentKeyRef.current = contentKey;
    } else if (contentAvailability !== 'loading') {
      validatedContentKeyRef.current = undefined;
    }
  }, [contentAvailability, contentKey]);
  const contentRenderable = canRenderValidatedTagJournalContent(
    contentAvailability,
    contentKey,
    validatedContentKeyRef.current
  );
  const [validationTimedOutSectionId, setValidationTimedOutSectionId] =
    useState<string>();

  // Keep async mutation guards tied to the last committed section. Concurrent
  // renders may be abandoned and therefore must not invalidate work for the
  // section that is still mounted and visible.
  useLayoutEffect(() => {
    currentSectionId.current = identity.sectionId;
    mutationsReadyRef.current = mutationsReady;
  }, [identity.sectionId, mutationsReady]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      mutationEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    setError(undefined);
    setCreating(false);
    setExpanded(initiallyExpanded && expandVirtualInitially);
  }, [expandVirtualInitially, identity.sectionId, initiallyExpanded]);

  useEffect(() => {
    mutationEpochRef.current += 1;
    if (mutationsReady) return;
    setCreating(false);
    setError(undefined);
  }, [identity.sectionId, mutationsReady]);

  useEffect(() => {
    setValidationTimedOutSectionId(undefined);
    if (!mutationsReady || !isActive || contentRenderable) return;
    const timeout = window.setTimeout(
      () => setValidationTimedOutSectionId(identity.sectionId),
      SECTION_VALIDATION_TIMEOUT_MS
    );
    return () => window.clearTimeout(timeout);
  }, [contentRenderable, identity.sectionId, isActive, mutationsReady]);

  useEffect(() => {
    if (initiallyExpanded && (expandVirtualInitially || storedRecord)) {
      setExpanded(true);
    }
  }, [expandVirtualInitially, initiallyExpanded, storedRecord]);

  const ensureSection = useCallback(async () => {
    if (!mountedRef.current || !mutationsReady || !mutationsReadyRef.current) {
      return;
    }
    const requestedSectionId = identity.sectionId;
    const requestedEpoch = mutationEpochRef.current;
    setCreating(true);
    setError(undefined);
    try {
      const next =
        record?.state === 'archived'
          ? await service.restoreSection(record.sectionId)
          : await service.ensureSection(tag.id, dateKey);
      if (!next) throw new Error('The section is no longer available.');
      if (
        !mountedRef.current ||
        currentSectionId.current !== requestedSectionId ||
        mutationEpochRef.current !== requestedEpoch ||
        !mutationsReadyRef.current
      ) {
        return;
      }
      setExpanded(true);
    } catch (error) {
      if (
        !mountedRef.current ||
        currentSectionId.current !== requestedSectionId ||
        mutationEpochRef.current !== requestedEpoch ||
        !mutationsReadyRef.current
      ) {
        return;
      }
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (
        mountedRef.current &&
        currentSectionId.current === requestedSectionId &&
        mutationEpochRef.current === requestedEpoch &&
        mutationsReadyRef.current
      ) {
        setCreating(false);
      }
    }
  }, [dateKey, identity.sectionId, mutationsReady, record, service, tag.id]);

  const recoverSection = useCallback(async () => {
    if (
      !mountedRef.current ||
      !mutationsReady ||
      !mutationsReadyRef.current ||
      !record
    ) {
      return;
    }
    const requestedSectionId = identity.sectionId;
    const requestedEpoch = mutationEpochRef.current;
    setCreating(true);
    setError(undefined);
    try {
      const next = await service.reconcileOrphanedSection(record.sectionId);
      if (!next) throw new Error('The section is no longer available.');
      if (
        !mountedRef.current ||
        currentSectionId.current !== requestedSectionId ||
        mutationEpochRef.current !== requestedEpoch ||
        !mutationsReadyRef.current
      ) {
        return;
      }
    } catch (error) {
      if (
        !mountedRef.current ||
        currentSectionId.current !== requestedSectionId ||
        mutationEpochRef.current !== requestedEpoch ||
        !mutationsReadyRef.current
      ) {
        return;
      }
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (
        mountedRef.current &&
        currentSectionId.current === requestedSectionId &&
        mutationEpochRef.current === requestedEpoch &&
        mutationsReadyRef.current
      ) {
        setCreating(false);
      }
    }
  }, [identity.sectionId, mutationsReady, record, service]);

  return (
    <section
      className={styles.sectionShell}
      data-section-id={identity.sectionId}
      data-tag-journal-section
    >
      <div className={styles.generatedDivider} />
      <div className={styles.sectionHeadingRow}>
        <button
          type="button"
          className={styles.sectionHeading}
          aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}
        >
          <span className={styles.disclosure}>{expanded ? '▾' : '▸'}</span>
          <span className={styles.tagDot} style={{ color: tagColor }} />
          <span>#{tagName || 'Untitled tag'}</span>
        </button>
        {showJournalLink ? (
          <WorkbenchLink
            className={styles.sectionJournalLink}
            to={`/tag/${encodeURIComponent(tag.id)}/journal?date=${encodeURIComponent(dateKey)}`}
          >
            Open Journal →
          </WorkbenchLink>
        ) : null}
      </div>

      {expanded ? (
        <div className={styles.sectionBody}>
          {isActive && record && contentRenderable ? (
            <SectionEditor
              key={record.contentDocId}
              contentDocId={record.contentDocId}
              focusBlockId={focusBlockId}
            />
          ) : availability === 'workspace-loading' ? (
            <div className={styles.sectionLoading}>
              Loading workspace storage…
            </div>
          ) : availability === 'record-loading' ? (
            <div className={styles.sectionLoading}>
              Loading journal section status…
            </div>
          ) : availability === 'record-error' ? (
            <div className={styles.sectionError}>
              This journal section status could not be verified. Changes are
              disabled until the registry recovers.
            </div>
          ) : isActive && record ? (
            validationTimedOutSectionId === identity.sectionId ? (
              <div className={styles.sectionError}>
                <div>
                  This section is waiting for its verified content document.
                </div>
                <Button
                  variant="plain"
                  disabled={creating || !mutationsReady}
                  onClick={() => void ensureSection()}
                >
                  Retry safe recovery
                </Button>
              </div>
            ) : (
              <div className={styles.sectionLoading}>Verifying section…</div>
            )
          ) : record?.state === 'orphaned' ? (
            <div className={styles.sectionError}>
              <div>This section needs recovery before it can be edited.</div>
              <Button
                variant="plain"
                disabled={creating || !mutationsReady}
                onClick={() => void recoverSection()}
              >
                Attempt safe recovery
              </Button>
            </div>
          ) : (
            <Button
              variant="plain"
              disabled={creating || !mutationsReady}
              onClick={() => void ensureSection()}
            >
              {record
                ? 'Restore this section'
                : 'Start writing in this section'}
            </Button>
          )}
          {error ? <div className={styles.sectionError}>{error}</div> : null}
        </div>
      ) : null}
    </section>
  );
};
