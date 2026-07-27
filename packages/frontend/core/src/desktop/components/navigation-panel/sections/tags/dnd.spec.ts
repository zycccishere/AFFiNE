import { describe, expect, test } from 'vitest';

import {
  isTagReorderDrop,
  tagChildrenCanDrop,
  tagChildrenDropEffect,
} from './dnd';

const drop = (
  type: string,
  from: string,
  instruction: string | null = 'reorder-above'
) =>
  ({
    source: {
      data: {
        entity: { type, id: 'source' },
        from: { at: from },
      },
    },
    treeInstruction: instruction ? { type: instruction } : null,
  }) as never;

describe('Tag navigation drag and drop', () => {
  test('accepts only reordering a tag from the root Tag list', () => {
    const valid = drop('tag', 'navigation-panel:tags:list');
    expect(isTagReorderDrop(valid)).toBe(true);
    expect(tagChildrenCanDrop(valid)).toBe(true);
    expect(tagChildrenDropEffect(valid)).toBe('move');
  });

  test.each([
    ['doc', 'navigation-panel:tags:list', 'reorder-above'],
    ['tag', 'navigation-panel:favorite:list', 'reorder-above'],
    ['tag', 'navigation-panel:tags:docs', 'reorder-below'],
    ['tag', 'navigation-panel:tags:list', 'reparent'],
    ['tag', 'navigation-panel:tags:list', null],
  ])('rejects type=%s source=%s instruction=%s', (type, from, instruction) => {
    const invalid = drop(type, from, instruction);
    expect(isTagReorderDrop(invalid)).toBe(false);
    expect(tagChildrenCanDrop(invalid)).toBe(false);
    expect(tagChildrenDropEffect(invalid)).toBeUndefined();
  });
});
