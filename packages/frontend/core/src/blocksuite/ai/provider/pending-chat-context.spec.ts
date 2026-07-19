import { describe, expect, test } from 'vitest';

import {
  setPendingWorkspaceChatContext,
  takePendingWorkspaceChatContext,
} from './pending-chat-context';

describe('pending workspace chat context', () => {
  test('moves a request once within its workspace', () => {
    const request = {
      context: { markdown: 'selected text' },
      input: 'Continue with this',
      send: false,
    } as const;

    setPendingWorkspaceChatContext('move-workspace-a', request);

    expect(takePendingWorkspaceChatContext('move-workspace-b')).toBeUndefined();
    expect(takePendingWorkspaceChatContext('move-workspace-a')).toEqual(
      request
    );
    expect(takePendingWorkspaceChatContext('move-workspace-a')).toBeUndefined();
  });

  test('keeps only the latest request for a workspace', () => {
    setPendingWorkspaceChatContext('latest-workspace', {
      context: { markdown: 'old' },
      send: false,
    });
    setPendingWorkspaceChatContext('latest-workspace', {
      context: { markdown: 'new' },
      input: 'send now',
      send: true,
    });

    expect(takePendingWorkspaceChatContext('latest-workspace')).toEqual({
      context: { markdown: 'new' },
      input: 'send now',
      send: true,
    });
  });
});
