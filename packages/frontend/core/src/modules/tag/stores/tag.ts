import type { DocsPropertiesMeta } from '@blocksuite/affine/store';
import {
  generateFractionalIndexingKeyBetween,
  LiveData,
  Store,
  yjsGetPath,
  yjsObserveDeep,
  yjsObservePath,
} from '@toeverything/infra';
import { nanoid } from 'nanoid';
import { map, switchMap } from 'rxjs';
import { Array as YArray } from 'yjs';

import type { WorkspaceService } from '../../workspace';

export type Tag = {
  value: string;
  id: string;
  color: string;
  createDate?: number | Date | undefined;
  updateDate?: number | Date | undefined;
  parentId?: string | undefined;
  index?: string | undefined;
};

function hasOrderIndex(tag: Tag): tag is Tag & { index: string } {
  return typeof tag.index === 'string' && tag.index.length > 0;
}

export function sortTagOptions<T extends Tag>(tags: readonly T[]): T[] {
  return tags
    .map((tag, position) => ({ tag, position }))
    .sort((a, b) => {
      if (hasOrderIndex(a.tag)) {
        if (!hasOrderIndex(b.tag)) return -1;
        // Fractional indexes are ordered by raw code points. Locale collation
        // can put lower-case characters before upper-case ones and corrupt the
        // generated order.
        const indexOrder =
          a.tag.index === b.tag.index ? 0 : a.tag.index < b.tag.index ? -1 : 1;
        const idOrder =
          a.tag.id === b.tag.id ? 0 : a.tag.id < b.tag.id ? -1 : 1;
        return indexOrder || idOrder;
      }
      if (hasOrderIndex(b.tag)) return 1;
      return a.position - b.position;
    })
    .map(({ tag }) => tag);
}

export class TagStore extends Store {
  get properties() {
    return this.workspaceService.workspace.docCollection.meta.properties;
  }

  tagOptions$ = LiveData.from(
    yjsGetPath(
      this.workspaceService.workspace.rootYDoc.getMap('meta'),
      'properties.tags.options'
    ).pipe(
      switchMap(yjsObserveDeep),
      map(tagOptions => {
        if (tagOptions instanceof YArray) {
          return tagOptions.toJSON();
        } else {
          return [];
        }
      })
    ),
    []
  );

  subscribe(cb: () => void) {
    const disposable =
      this.workspaceService.workspace.docCollection.slots.docListUpdated.subscribe(
        cb
      );
    return disposable.unsubscribe.bind(disposable);
  }

  constructor(private readonly workspaceService: WorkspaceService) {
    super();
  }

  watchTagIds() {
    return this.tagOptions$
      .map(tags => sortTagOptions(tags).map(tag => tag.id))
      .asObservable();
  }

  createNewTag(value: string, color: string) {
    const newId = nanoid();
    const options = this.mutableTagOptions();
    const ordered = sortTagOptions(options);
    const index =
      options.length > 0 && options.every(hasOrderIndex)
        ? generateFractionalIndexingKeyBetween(
            ordered.at(-1)?.index ?? null,
            null
          )
        : undefined;
    options.push({
      id: newId,
      value,
      color,
      createDate: Date.now(),
      updateDate: Date.now(),
      ...(index ? { index } : {}),
    });
    return newId;
  }

  private mutableTagOptions() {
    const meta = this.workspaceService.workspace.rootYDoc.getMap('meta');
    if (!meta.has('properties')) {
      this.updateProperties({ tags: { options: [] } });
    } else if (!this.properties.tags) {
      this.properties.tags = { options: [] };
    }
    return this.properties.tags?.options as Tag[];
  }

  private readonly updateProperties = (properties: DocsPropertiesMeta) => {
    this.workspaceService.workspace.docCollection.meta.setProperties(
      properties
    );
  };

  removeTagOption = (id: string) => {
    this.workspaceService.workspace.docCollection.doc.transact(() => {
      const options = this.mutableTagOptions();
      const matches = options
        .map((option, index) => (option.id === id ? index : -1))
        .filter(index => index !== -1);
      if (matches.length > 1) {
        throw new Error(`Expected at most one tag option for ${id}`);
      }
      // A remote peer may remove the same tag while the asynchronous journal
      // lifecycle is being prepared. Treat that as a successful idempotent
      // deletion and still clear any stale page references.
      if (matches.length === 1) {
        options.splice(matches[0], 1);
      }
      // need to remove tag from all pages
      this.workspaceService.workspace.docCollection.docs.forEach(doc => {
        const tags = doc.meta?.tags ?? [];
        if (tags.includes(id)) {
          this.updatePageTags(
            doc.id,
            tags.filter(t => t !== id)
          );
        }
      });
    });
  };

  updatePageTags = (pageId: string, tags: string[]) => {
    this.workspaceService.workspace.docCollection.meta.setDocMeta(pageId, {
      tags,
    });
  };

  deleteTag(id: string) {
    this.removeTagOption(id);
  }

  watchTagInfo(id: string) {
    return this.tagOptions$.map(
      tags => tags.find(tag => tag.id === id) as Tag | undefined
    );
  }

  updateTagInfo(id: string, tagInfo: Partial<Tag>) {
    const matches = this.mutableTagOptions().filter(tag => tag.id === id);
    if (matches.length !== 1) {
      return;
    }
    const tag = matches[0];
    const updates: Partial<Tag> = {
      ...tagInfo,
      id,
      updateDate: Date.now(),
    };
    this.workspaceService.workspace.docCollection.doc.transact(() => {
      for (const [key, value] of Object.entries(updates)) {
        if (value !== undefined) {
          (tag as Record<string, unknown>)[key] = value;
        }
      }
    });
  }

  reorderTag(id: string, targetId: string, at: 'before' | 'after') {
    if (id === targetId) return false;
    const options = this.mutableTagOptions();
    const sourceMatches = options.filter(option => option.id === id);
    const targetMatches = options.filter(option => option.id === targetId);
    if (sourceMatches.length !== 1 || targetMatches.length !== 1) return false;

    const ordered = sortTagOptions(options);
    const source = sourceMatches[0];
    const withoutSource = ordered.filter(option => option !== source);
    const targetIndex = withoutSource.findIndex(
      option => option.id === targetId
    );
    if (targetIndex === -1) return false;
    const insertionIndex = at === 'before' ? targetIndex : targetIndex + 1;
    const desired = withoutSource.slice();
    desired.splice(insertionIndex, 0, source);
    if (desired.every((option, index) => option === ordered[index])) {
      return false;
    }

    try {
      const plannedIndexes = new Map<Tag, string>();
      let previousIndex: string | null = null;
      for (const option of ordered) {
        if (hasOrderIndex(option)) {
          previousIndex = option.index;
        } else {
          const index = generateFractionalIndexingKeyBetween(
            previousIndex,
            null
          );
          plannedIndexes.set(option, index);
          previousIndex = index;
        }
      }
      const indexOf = (option: Tag | undefined) =>
        option
          ? (plannedIndexes.get(option) ??
            (hasOrderIndex(option) ? option.index : undefined))
          : undefined;
      const left = desired[insertionIndex - 1];
      const right = desired[insertionIndex + 1];
      const sourceIndex = generateFractionalIndexingKeyBetween(
        indexOf(left) ?? null,
        indexOf(right) ?? null
      );
      plannedIndexes.set(source, sourceIndex);

      this.workspaceService.workspace.docCollection.doc.transact(() => {
        for (const [option, index] of plannedIndexes) {
          option.index = index;
        }
      });
      return true;
    } catch {
      return false;
    }
  }

  watchTagPageIds(id: string) {
    return yjsGetPath(
      this.workspaceService.workspace.rootYDoc.getMap('meta'),
      'pages'
    ).pipe(
      switchMap(pages => {
        return yjsObservePath(pages, '*.tags');
      }),
      map(meta => {
        if (meta instanceof YArray) {
          return meta
            .map(v => {
              const tags = v.get('tags') as YArray<string> | undefined;
              if (tags instanceof YArray) {
                for (const tagId of tags.toArray()) {
                  if (tagId === id) {
                    return v.get('id') as string;
                  }
                }
              }
              return null;
            })
            .filter(Boolean) as string[];
        } else {
          return [];
        }
      })
    );
  }
}
