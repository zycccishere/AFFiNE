export function isHiddenSystemDocProperties(properties: {
  hidden?: unknown;
  systemType?: unknown;
}) {
  return (
    properties.hidden === true ||
    properties.hidden === 'true' ||
    (typeof properties.systemType === 'string' && properties.systemType !== '')
  );
}
