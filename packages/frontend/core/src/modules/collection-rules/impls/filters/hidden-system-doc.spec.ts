import { Framework } from '@toeverything/infra';
import { firstValueFrom, of } from 'rxjs';
import { describe, expect, test } from 'vitest';

import {
  advanceHiddenSystemDocFilterState,
  HiddenSystemDocFilterProvider,
} from './hidden-system-doc';

const createProvider = (propertiesReady = true) => {
  const docsService = {
    propertiesReady$: of(propertiesReady),
    // eslint-disable-next-line rxjs/finnish -- mirrors the production Observable API
    allDocIds$: () =>
      of(['ordinary', 'boolean-hidden', 'legacy-hidden', 'system-type-only']),
    // eslint-disable-next-line rxjs/finnish -- mirrors the production Observable API
    propertyValues$: (key: string) => {
      if (key === 'hidden') {
        return of(
          new Map<string, string | undefined>([
            ['boolean-hidden', true as unknown as string],
            ['legacy-hidden', 'true'],
          ])
        );
      }
      if (key === 'systemType') {
        return of(
          new Map<string, string | undefined>([
            ['system-type-only', 'tag-journal-section'],
          ])
        );
      }
      return of(new Map<string, string | undefined>());
    },
  };
  const framework = new Framework();
  framework.service(
    HiddenSystemDocFilterProvider,
    () => new HiddenSystemDocFilterProvider(docsService as never)
  );
  return framework.provider().get(HiddenSystemDocFilterProvider);
};

describe('HiddenSystemDocFilterProvider', () => {
  test('fails closed while document properties are not loaded', async () => {
    const provider = createProvider(false);

    await expect(
      firstValueFrom(
        provider.filter$({
          type: 'system',
          key: 'hidden-system-doc',
          method: 'is',
          value: 'false',
        })
      )
    ).resolves.toEqual(new Set());
  });

  test('keeps ordinary docs even when they have no property row', async () => {
    const provider = createProvider();

    await expect(
      firstValueFrom(
        provider.filter$({
          type: 'system',
          key: 'hidden-system-doc',
          method: 'is',
          value: 'false',
        })
      )
    ).resolves.toEqual(new Set(['ordinary']));
  });

  test('selects both ORM boolean and legacy string hidden values', async () => {
    const provider = createProvider();

    await expect(
      firstValueFrom(
        provider.filter$({
          type: 'system',
          key: 'hidden-system-doc',
          method: 'is',
          value: 'true',
        })
      )
    ).resolves.toEqual(
      new Set(['boolean-hidden', 'legacy-hidden', 'system-type-only'])
    );
  });

  test('hides documents identified only by systemType', async () => {
    const provider = createProvider();

    await expect(
      firstValueFrom(
        provider.filter$({
          type: 'system',
          key: 'hidden-system-doc',
          method: 'is',
          value: 'false',
        })
      )
    ).resolves.not.toContain('system-type-only');
  });

  test('keeps the last trusted partition through a readiness pulse', () => {
    let state = {
      hydrated: false,
      match: new Set<string>(),
    };
    const hiddenValues = new Map<string, unknown>([['hidden', true]]);
    const systemTypeValues = new Map<string, unknown>();

    state = advanceHiddenSystemDocFilterState(state, {
      propertiesReady: false,
      docIds: ['ordinary', 'hidden'],
      hiddenValues,
      systemTypeValues,
      includeHidden: false,
    });
    expect(state.match).toEqual(new Set());

    state = advanceHiddenSystemDocFilterState(state, {
      propertiesReady: true,
      docIds: ['ordinary', 'removed', 'hidden'],
      hiddenValues,
      systemTypeValues,
      includeHidden: false,
    });
    expect(state.match).toEqual(new Set(['ordinary', 'removed']));

    state = advanceHiddenSystemDocFilterState(state, {
      propertiesReady: false,
      docIds: ['ordinary', 'hidden', 'new-while-loading'],
      hiddenValues,
      systemTypeValues,
      includeHidden: false,
    });
    expect(state.match).toEqual(new Set(['ordinary']));

    state = advanceHiddenSystemDocFilterState(state, {
      propertiesReady: true,
      docIds: ['ordinary', 'hidden', 'new-while-loading'],
      hiddenValues,
      systemTypeValues,
      includeHidden: false,
    });
    expect(state.match).toEqual(new Set(['ordinary', 'new-while-loading']));
  });
});
