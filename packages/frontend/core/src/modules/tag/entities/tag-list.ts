import { Entity, LiveData } from '@toeverything/infra';

import type { DocsService } from '../../doc';
import { Tag } from '../entities/tag';
import {
  TagDeleteBlockedError,
  type TagDeleteFailureReason,
  type TagDeleteMiddleware,
} from '../providers/tag-delete-middleware';
import type { TagStore } from '../stores/tag';

export class TagList extends Entity {
  constructor(
    private readonly store: TagStore,
    private readonly docs: DocsService,
    private readonly deleteMiddlewares: TagDeleteMiddleware[]
  ) {
    super();
  }

  private readonly pool = new Map<string, Tag>();
  private readonly deleteFlights = new Map<
    string,
    {
      result: Promise<TagDeleteResult>;
      boolean?: Promise<boolean>;
    }
  >();

  readonly tags$ = LiveData.from(this.store.watchTagIds(), []).map(ids => {
    return ids.map(id => {
      const exists = this.pool.get(id);
      if (exists) {
        return exists;
      }
      const record = this.framework.createEntity(Tag, { id });
      this.pool.set(id, record);
      return record;
    });
  });

  createTag(value: string, color: string) {
    const newId = this.store.createNewTag(value, color);
    const newTag = this.framework.createEntity(Tag, { id: newId });
    return newTag;
  }

  reorderTag(tagId: string, targetTagId: string, at: 'before' | 'after') {
    return this.store.reorderTag(tagId, targetTagId, at);
  }

  deleteTag(tagId: string): Promise<boolean> {
    const flight = this.getOrCreateDeleteFlight(tagId);
    flight.boolean ??= flight.result.then(result => result.deleted);
    return flight.boolean;
  }

  deleteTagWithResult(tagId: string): Promise<TagDeleteResult> {
    return this.getOrCreateDeleteFlight(tagId).result;
  }

  private getOrCreateDeleteFlight(tagId: string) {
    const running = this.deleteFlights.get(tagId);
    if (running) return running;

    const flight: {
      result: Promise<TagDeleteResult>;
      boolean?: Promise<boolean>;
    } = { result: Promise.resolve({ deleted: false, reason: 'unknown' }) };
    flight.result = this.deleteTagInternal(tagId).finally(() => {
      if (this.deleteFlights.get(tagId) === flight) {
        this.deleteFlights.delete(tagId);
      }
    });
    this.deleteFlights.set(tagId, flight);
    return flight;
  }

  private async deleteTagInternal(tagId: string) {
    const started: TagDeleteMiddleware[] = [];
    try {
      for (const middleware of this.deleteMiddlewares) {
        await middleware.beforeDeleteTag(tagId);
        started.push(middleware);
      }
      for (const middleware of started) {
        middleware.assertDeleteTag?.(tagId);
      }
      this.store.deleteTag(tagId);
    } catch (error) {
      for (const middleware of started.reverse()) {
        try {
          await middleware.afterDeleteTag?.(tagId, false);
        } catch (rollbackError) {
          console.error('Failed to roll back tag deletion lifecycle', {
            tagId,
            rollbackError,
          });
        }
      }
      console.error('Failed to archive tag journal sections before deletion', {
        tagId,
        error,
      });
      return {
        deleted: false,
        reason:
          error instanceof TagDeleteBlockedError ? error.reason : 'unknown',
      } satisfies TagDeleteResult;
    }

    for (const middleware of started) {
      try {
        await middleware.afterDeleteTag?.(tagId, true);
      } catch (error) {
        console.error('Failed to finalize tag deletion lifecycle', {
          tagId,
          error,
        });
      }
    }
    return { deleted: true } satisfies TagDeleteResult;
  }

  tagsByPageId$(pageId: string) {
    return LiveData.computed(get => {
      const docRecord = get(this.docs.list.doc$(pageId));
      if (!docRecord) return [];
      const tagIds = get(docRecord.meta$).tags;

      return get(this.tags$).filter(tag => (tagIds ?? []).includes(tag.id));
    });
  }

  tagIdsByPageId$(pageId: string) {
    return this.tagsByPageId$(pageId).map(tags => tags.map(tag => tag.id));
  }

  tagByTagId$(tagId?: string) {
    return this.tags$.map(tags => tags.find(tag => tag.id === tagId));
  }

  tagMetas$ = LiveData.computed(get => {
    return get(this.tags$).map(tag => {
      return {
        id: tag.id,
        name: get(tag.value$),
        color: get(tag.color$),
        createDate: get(tag.createDate$),
        updatedDate: get(tag.updateDate$),
      };
    });
  });

  private filterFn(value: string, query?: string) {
    const trimmedQuery = query?.trim().toLowerCase() ?? '';
    const trimmedValue = value.trim().toLowerCase();
    return trimmedValue.includes(trimmedQuery);
  }

  filterTagsByName$(name: string) {
    return LiveData.computed(get => {
      return get(this.tags$).filter(tag =>
        this.filterFn(get(tag.value$), name)
      );
    });
  }
}

export type TagDeleteResult =
  | { deleted: true }
  | { deleted: false; reason: TagDeleteFailureReason };
