import { describe, expect, test } from 'vitest';

import { allowAffineCors } from '../../src/main/cors';

function getHeader(headers: Record<string, string[]>, name: string) {
  return Object.entries(headers).find(
    ([key]) => key.toLowerCase() === name.toLowerCase()
  )?.[1][0];
}

describe('allowAffineCors', () => {
  test('allows every native GraphQL request header and method explicitly', () => {
    const headers: Record<string, string[]> = {};

    allowAffineCors(headers);

    expect(getHeader(headers, 'access-control-allow-origin')).toBe(
      'assets://.'
    );
    expect(getHeader(headers, 'access-control-allow-credentials')).toBe('true');
    expect(getHeader(headers, 'access-control-allow-methods')).toContain(
      'POST'
    );
    expect(getHeader(headers, 'access-control-allow-headers')).toContain(
      'X-Affine-Csrf-Token'
    );
    expect(getHeader(headers, 'access-control-allow-headers')).toContain(
      'X-Operation-Name'
    );
  });

  test('preserves server values and removes credential-incompatible wildcard', () => {
    const headers: Record<string, string[]> = {
      'access-control-allow-methods': ['GET, CUSTOM'],
      'ACCESS-CONTROL-ALLOW-HEADERS': ['*, X-Server-Header'],
      'Access-Control-Allow-Headers': ['X-Second-Server-Header'],
    };

    allowAffineCors(headers);

    expect(getHeader(headers, 'access-control-allow-methods')).toContain(
      'CUSTOM'
    );
    expect(getHeader(headers, 'access-control-allow-headers')).toContain(
      'X-Server-Header'
    );
    expect(getHeader(headers, 'access-control-allow-headers')).toContain(
      'X-Second-Server-Header'
    );
    expect(
      Object.keys(headers).filter(
        key => key.toLowerCase() === 'access-control-allow-headers'
      )
    ).toHaveLength(1);
    expect(getHeader(headers, 'access-control-allow-headers')).not.toMatch(
      /(^|,\s*)\*(,|$)/
    );
  });
});
