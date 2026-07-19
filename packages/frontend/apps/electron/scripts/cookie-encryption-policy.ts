const ENABLED_VALUES = new Set(['1', 'true']);

export const signatureIndependentMacStorageEnabled = (
  platform: string,
  environment: NodeJS.ProcessEnv = process.env
) =>
  platform === 'darwin' &&
  ENABLED_VALUES.has(
    environment.AFFINE_LOCAL_AUTH_STORAGE?.trim().toLowerCase() ?? ''
  );

export const cookieEncryptionEnabled = (
  platform: string,
  environment: NodeJS.ProcessEnv = process.env
) => !signatureIndependentMacStorageEnabled(platform, environment);

export const expectedCookieEncryptionFuseState = (
  platform: string,
  environment: NodeJS.ProcessEnv = process.env
) =>
  // @electron/fuses exposes raw wire states as the ASCII bytes for `0`
  // (disabled) and `1` (enabled), but does not export its FuseState enum.
  (cookieEncryptionEnabled(platform, environment) ? '1' : '0').charCodeAt(0);

export const assertCookieEncryptionFuseState = (
  actualState: number | undefined,
  platform: string,
  environment: NodeJS.ProcessEnv = process.env
) => {
  const expectedState = expectedCookieEncryptionFuseState(
    platform,
    environment
  );
  if (actualState !== expectedState) {
    throw new Error(
      `Cookie encryption fuse does not match AFFINE_LOCAL_AUTH_STORAGE=${String(signatureIndependentMacStorageEnabled(platform, environment))}`
    );
  }
};
