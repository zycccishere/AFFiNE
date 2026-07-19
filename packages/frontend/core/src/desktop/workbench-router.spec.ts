import { describe, expect, test } from 'vitest';

import { workbenchRoutes } from './workbench-router';

describe('desktop workbench routes', () => {
  test('registers Workspace Todos before the document catch-all route', () => {
    const todosIndex = workbenchRoutes.findIndex(
      route => route.path === '/todos'
    );
    const docIndex = workbenchRoutes.findIndex(
      route => route.path === '/:pageId'
    );

    expect(todosIndex).toBeGreaterThanOrEqual(0);
    expect(todosIndex).toBeLessThan(docIndex);
    expect(workbenchRoutes[todosIndex]?.lazy).toBeTypeOf('function');
  });

  test('registers Tag Journal before the document catch-all route', () => {
    const journalIndex = workbenchRoutes.findIndex(
      route => route.path === '/tag/:tagId/journal'
    );
    const docIndex = workbenchRoutes.findIndex(
      route => route.path === '/:pageId'
    );

    expect(journalIndex).toBeGreaterThanOrEqual(0);
    expect(journalIndex).toBeLessThan(docIndex);
    expect(workbenchRoutes[journalIndex]?.lazy).toBeTypeOf('function');
  });
});
