import { internalHosts } from '../../shared/internal-origin';

export function shouldInjectManagedAuth(
  requestUrl: string,
  method: string,
  isManagedEndpoint: boolean
) {
  if (!isManagedEndpoint || method.toUpperCase() === 'OPTIONS') return false;

  const url = new URL(requestUrl);
  const supportedProtocol =
    url.protocol === 'http:' ||
    url.protocol === 'https:' ||
    url.protocol === 'ws:' ||
    url.protocol === 'wss:';

  return supportedProtocol && url.pathname !== '/api/auth/session/refresh';
}

export function isManagedAuthSessionProbe(requestUrl: string, method: string) {
  try {
    const url = new URL(requestUrl);
    return (
      method.toUpperCase() === 'GET' &&
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.pathname === '/api/auth/session'
    );
  } catch {
    return false;
  }
}

export type ManagedAuthRequestSource = {
  webContentsId?: number;
  resourceType?: string;
  frame?: {
    url: string;
    parent: unknown | null;
  } | null;
};

export function isPrivilegedAssetsApiRequest(requestUrl: string) {
  try {
    const url = new URL(requestUrl);
    return (
      url.protocol === 'assets:' &&
      internalHosts.has(url.hostname) &&
      (url.pathname.startsWith('/api/') || url.pathname === '/graphql')
    );
  } catch {
    return false;
  }
}

/**
 * Native bearer injection is a privileged bridge, not a replacement for CSRF
 * protection. Only trusted top-level application frames may use it. Privileged
 * main-process requests must opt in explicitly through executeAuthSessionRequest;
 * subframes (including sandboxed srcdoc/HTML previews) and destroyed/unknown
 * renderer frames must never gain that authority.
 */
export function isTrustedManagedAuthRequester(
  source: ManagedAuthRequestSource,
  devServerBase?: string
) {
  if (
    source.resourceType === 'mainFrame' ||
    source.resourceType === 'subFrame'
  ) {
    return false;
  }
  // A renderer request can lose both frame and webContents metadata if its
  // frame disappears before onBeforeSendHeaders runs. Treating that shape as
  // a main-process request would turn frame destruction into a bearer-token
  // bypass, so the webRequest bridge always fails closed without a live frame.
  if (source.frame == null) return false;
  try {
    if (source.frame.parent !== null) return false;
    const frameUrl = new URL(source.frame.url);
    if (
      frameUrl.protocol === 'assets:' &&
      internalHosts.has(frameUrl.hostname)
    ) {
      return true;
    }
    return (
      devServerBase !== undefined &&
      frameUrl.origin === new URL(devServerBase).origin
    );
  } catch {
    return false;
  }
}
