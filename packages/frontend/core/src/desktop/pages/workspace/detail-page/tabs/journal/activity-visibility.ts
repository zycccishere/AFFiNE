import { isHiddenSystemDocProperties } from '@affine/core/modules/doc';

export function shouldIncludeJournalActivityDoc(input: {
  trash?: boolean;
  properties: Record<string, unknown>;
}) {
  return !input.trash && !isHiddenSystemDocProperties(input.properties);
}
