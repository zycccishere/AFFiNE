type ResponseHeaders = Record<string, string[]>;

const AFFINE_CORS_METHODS = [
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
];

const AFFINE_CORS_HEADERS = [
  'Accept',
  'Authorization',
  'Content-Type',
  'Range',
  'X-Affine-Client-Kind',
  'X-Affine-Csrf-Token',
  'X-Affine-Version',
  'X-Captcha-Challenge',
  'X-Captcha-Provider',
  'X-Captcha-Token',
  'X-Operation-Name',
  'X-Request-ID',
  'X-Requested-With',
];

function headerKeys(headers: ResponseHeaders, name: string) {
  return Object.keys(headers).filter(
    key => key.toLowerCase() === name.toLowerCase()
  );
}

function setHeader(headers: ResponseHeaders, name: string, value: string) {
  for (const existingKey of headerKeys(headers, name)) {
    delete headers[existingKey];
  }
  headers[name] = [value];
}

function mergeListHeader(
  headers: ResponseHeaders,
  name: string,
  requiredValues: string[]
) {
  const existingValues = headerKeys(headers, name).flatMap(key =>
    headers[key].flatMap(value => value.split(','))
  );
  const merged = new Map<string, string>();

  for (const value of [...existingValues, ...requiredValues]) {
    const normalized = value.trim();
    // A wildcard does not cover non-safelisted request headers when the
    // browser sends credentials. Keep an explicit allowlist instead.
    if (!normalized || normalized === '*') continue;
    merged.set(normalized.toLowerCase(), normalized);
  }

  setHeader(headers, name, [...merged.values()].join(', '));
}

/**
 * Keep the server's CORS policy while adding the headers and methods used by
 * the native renderer. This is also applied to signed blob redirects that do
 * not provide CORS headers themselves.
 */
export function allowAffineCors(
  headers: ResponseHeaders,
  origin: string = 'assets://.'
) {
  setHeader(headers, 'Access-Control-Allow-Origin', origin);
  setHeader(headers, 'Access-Control-Allow-Credentials', 'true');
  mergeListHeader(headers, 'Access-Control-Allow-Methods', AFFINE_CORS_METHODS);
  mergeListHeader(headers, 'Access-Control-Allow-Headers', AFFINE_CORS_HEADERS);
}
