import {
  type DocsService,
  isHiddenSystemDocProperties,
} from '@affine/core/modules/doc';
import { Service } from '@toeverything/infra';
import { combineLatest, map, Observable, scan } from 'rxjs';

import type { FilterProvider } from '../../provider';
import type { FilterParams } from '../../types';

type HiddenSystemDocFilterState = {
  hydrated: boolean;
  match: Set<string>;
};

export function advanceHiddenSystemDocFilterState(
  previous: HiddenSystemDocFilterState,
  input: {
    propertiesReady: boolean;
    docIds: string[];
    hiddenValues: ReadonlyMap<string, unknown>;
    systemTypeValues: ReadonlyMap<string, unknown>;
    includeHidden: boolean;
  }
): HiddenSystemDocFilterState {
  if (!input.propertiesReady) {
    if (!previous.hydrated) return previous;
    const currentDocIds = new Set(input.docIds);
    return {
      hydrated: true,
      match: new Set(
        Array.from(previous.match).filter(docId => currentDocIds.has(docId))
      ),
    };
  }

  const match = new Set<string>();
  for (const docId of input.docIds) {
    const hidden = isHiddenSystemDocProperties({
      hidden: input.hiddenValues.get(docId),
      systemType: input.systemTypeValues.get(docId),
    });
    if (hidden === input.includeHidden) match.add(docId);
  }
  return { hydrated: true, match };
}

/** Keeps application-owned system documents out of ordinary document views. */
export class HiddenSystemDocFilterProvider
  extends Service
  implements FilterProvider
{
  constructor(private readonly docsService: DocsService) {
    super();
  }

  filter$(params: FilterParams): Observable<Set<string>> {
    const propertiesReady$ = new Observable<boolean>(subscriber =>
      this.docsService.propertiesReady$.subscribe(subscriber)
    );
    return combineLatest([
      propertiesReady$,
      this.docsService.allDocIds$(),
      this.docsService.propertyValues$('hidden'),
      this.docsService.propertyValues$('systemType'),
    ]).pipe(
      scan(
        (previous, [propertiesReady, docIds, hiddenValues, systemTypeValues]) =>
          advanceHiddenSystemDocFilterState(previous, {
            propertiesReady,
            docIds,
            hiddenValues,
            systemTypeValues,
            includeHidden: params.value === 'true',
          }),
        { hydrated: false, match: new Set<string>() }
      ),
      map(state => state.match)
    );
  }
}
