/**
 * @vitest-environment happy-dom
 */
import { getStoreManager } from '@affine/core/blocksuite/manager/store';
import { type Store, Text } from '@blocksuite/affine/store';
import {
  createAutoIncrementIdGenerator,
  TestWorkspace,
} from '@blocksuite/affine/store/test';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import {
  LocalWorkspaceTextToolExecutor,
  type LocalWorkspaceToolResult,
} from './local-workspace-tools';

const extensions = getStoreManager().config.init().value.get('store');

function resultValue(result: LocalWorkspaceToolResult) {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe('local workspace text tools', () => {
  let store: Store;
  let paragraph: Text;
  let executor: LocalWorkspaceTextToolExecutor;
  let nextMatchId: number;

  beforeEach(() => {
    const workspace = new TestWorkspace({
      id: 'workspace-1',
      idGenerator: createAutoIncrementIdGenerator(),
    });
    workspace.meta.initialize();
    const doc = workspace.createDoc('doc-1');
    doc.load();
    store = doc.getStore({ extensions });
    const pageId = store.addBlock('affine:page', { title: new Text('Test') });
    const noteId = store.addBlock('affine:note', {}, pageId);
    paragraph = new Text('alpha target omega; beta target gamma');
    store.addBlock('affine:paragraph', { text: paragraph }, noteId);
    store.resetHistory();
    nextMatchId = 0;
    executor = new LocalWorkspaceTextToolExecutor(
      (workspaceId, docId) =>
        workspaceId === 'workspace-1' && docId === 'doc-1' ? store : null,
      () => 1_000,
      () => `match-${++nextMatchId}`
    );
  });

  test('returns contextual candidates and replaces only the selected match', async () => {
    const found = await executor.execute({
      workspaceId: 'workspace-1',
      toolName: 'find_text',
      args: { docId: 'doc-1', text: 'target' },
    });
    const foundValue = resultValue(found);
    const matches = foundValue.matches as Array<Record<string, unknown>>;

    expect(found.isError).not.toBe(true);
    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({
      matchId: 'match-1',
      before: 'alpha ',
      match: 'target',
      after: ' omega; beta target gamma',
    });
    expect(matches[1]).toMatchObject({
      matchId: 'match-2',
      before: 'alpha target omega; beta ',
      match: 'target',
      after: ' gamma',
    });
    expect(paragraph.toString()).toBe('alpha target omega; beta target gamma');

    const replaced = await executor.execute({
      workspaceId: 'workspace-1',
      toolName: 'replace_text',
      args: {
        docId: 'doc-1',
        matchId: 'match-2',
        expectedText: 'target',
        replacement: 'result',
      },
    });

    expect(replaced.isError).not.toBe(true);
    expect(resultValue(replaced)).toMatchObject({ changed: true });
    expect(paragraph.toString()).toBe('alpha target omega; beta result gamma');
    store.undo();
    expect(paragraph.toString()).toBe('alpha target omega; beta target gamma');
  });

  test('rejects a stale match without modifying the document', async () => {
    const found = resultValue(
      await executor.execute({
        workspaceId: 'workspace-1',
        toolName: 'find_text',
        args: { docId: 'doc-1', text: 'target' },
      })
    );
    const matchId = (found.matches as Array<Record<string, unknown>>)[0]
      .matchId as string;
    paragraph.insert('changed ', 0);
    const beforeReplace = paragraph.toString();

    const result = await executor.execute({
      workspaceId: 'workspace-1',
      toolName: 'replace_text',
      args: {
        docId: 'doc-1',
        matchId,
        expectedText: 'target',
        replacement: 'result',
      },
    });

    expect(result.isError).toBe(true);
    expect(resultValue(result)).toMatchObject({
      error: { code: 'MATCH_CONFLICT' },
    });
    expect(paragraph.toString()).toBe(beforeReplace);
  });

  test('binds match IDs to their workspace and document', async () => {
    const found = resultValue(
      await executor.execute({
        workspaceId: 'workspace-1',
        toolName: 'find_text',
        args: { docId: 'doc-1', text: 'target' },
      })
    );
    const matchId = (found.matches as Array<Record<string, unknown>>)[0]
      .matchId as string;

    const result = await executor.execute({
      workspaceId: 'workspace-2',
      toolName: 'replace_text',
      args: {
        docId: 'doc-1',
        matchId,
        expectedText: 'target',
        replacement: 'result',
      },
    });

    expect(result.isError).toBe(true);
    expect(resultValue(result)).toMatchObject({
      error: { code: 'MATCH_NOT_FOUND' },
    });
    expect(paragraph.toString()).toBe('alpha target omega; beta target gamma');
  });

  test('delegates local Tag Journal search and document reads', async () => {
    const searchTagJournal = vi.fn(async () => ({
      results: [{ docId: 'tag-doc', title: '#Work · 2026-07-18' }],
    }));
    const readDocument = vi.fn(async () => ({
      docId: 'tag-doc',
      markdown: 'private journal content',
    }));
    executor = new LocalWorkspaceTextToolExecutor(
      () => null,
      () => 1_000,
      () => 'unused',
      { searchTagJournal, readDocument }
    );

    const search = await executor.execute({
      workspaceId: 'workspace-1',
      toolName: 'search_tag_journal',
      args: { query: 'journal' },
    });
    const read = await executor.execute({
      workspaceId: 'workspace-1',
      toolName: 'read_local_document',
      args: { docId: 'tag-doc' },
    });

    expect(search.isError).not.toBe(true);
    expect(resultValue(search)).toMatchObject({
      results: [{ docId: 'tag-doc' }],
    });
    expect(resultValue(read)).toMatchObject({
      docId: 'tag-doc',
      markdown: 'private journal content',
    });
    expect(searchTagJournal).toHaveBeenCalledWith('workspace-1', 'journal');
    expect(readDocument).toHaveBeenCalledWith('workspace-1', 'tag-doc');
  });
});
