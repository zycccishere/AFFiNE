import path from 'node:path';

import { beforeEach, expect, test, vi } from 'vitest';

const sessionFile = path.join('/test-user-data', 'auth-sessions.json');
const temporarySessionFile = `${sessionFile}.tmp`;
const localSessionFile = path.join(
  '/test-user-data',
  'auth-sessions.local-v1.json'
);
const temporaryLocalSessionFile = `${localSessionFile}.tmp`;
const localKeyFile = path.join('/test-user-data', 'auth-session-local-key');
const localKeyRotationFile = path.join(
  '/test-user-data',
  'auth-session-local-key-rotation-v1.json'
);
const localKeyField = '__affine_local_auth_key_v1__';

const runtime = vi.hoisted(() => ({
  encryptionAvailable: true,
  backend: 'unknown',
  failWrite: false,
  readErrors: new Map<string, NodeJS.ErrnoException>(),
  writeErrors: new Map<string, Error>(),
  deferredReads: new Map<string, Promise<void>>(),
  deferredWrites: new Map<string, Promise<void>>(),
  renameErrors: new Map<string, Error>(),
  files: new Map<string, string>(),
  fetch: vi.fn(),
  fromPartition: vi.fn(),
  isEncryptionAvailable: vi.fn(() => true),
  sync: vi.fn(),
  rename: vi.fn(),
  loggerError: vi.fn(),
  safeEncrypt: vi.fn((value: string) => Buffer.from(value)),
  safeDecrypt: vi.fn((value: Buffer) => value.toString()),
}));

vi.mock('node:fs/promises', () => ({
  default: {
    readFile: vi.fn(async (file: string) => {
      const readError = runtime.readErrors.get(file);
      if (readError) throw readError;
      await runtime.deferredReads.get(file);
      const value = runtime.files.get(file);
      if (value === undefined) {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      }
      return value;
    }),
    stat: vi.fn(async (file: string) => {
      const value = runtime.files.get(file);
      if (value === undefined) {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      }
      return { size: Buffer.byteLength(value, 'utf8') };
    }),
    writeFile: vi.fn(async (file: string, value: string) => {
      if (runtime.failWrite) throw new Error('disk unavailable');
      const writeError = runtime.writeErrors.get(file);
      if (writeError) throw writeError;
      await runtime.deferredWrites.get(file);
      runtime.files.set(file, value);
    }),
    open: vi.fn(async (file: string) => ({
      close: vi.fn(async () => {}),
      sync: vi.fn(async () => runtime.sync(file)),
    })),
    rename: vi.fn(async (source: string, target: string) => {
      const renameError = runtime.renameErrors.get(target);
      if (renameError) throw renameError;
      runtime.rename(source, target);
      const value = runtime.files.get(source);
      if (value !== undefined) runtime.files.set(target, value);
      runtime.files.delete(source);
    }),
    rm: vi.fn(async (file: string) => {
      runtime.files.delete(file);
    }),
  },
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/test-user-data' },
  session: {
    fromPartition: (...args: unknown[]) => {
      runtime.fromPartition(...args);
      return { fetch: runtime.fetch };
    },
  },
  safeStorage: {
    isEncryptionAvailable: runtime.isEncryptionAvailable,
    getSelectedStorageBackend: () => runtime.backend,
    encryptString: runtime.safeEncrypt,
    decryptString: runtime.safeDecrypt,
  },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { error: runtime.loggerError },
}));

import {
  authSessionTestUtils,
  clearAuthSession,
  executeAuthSessionRequest,
  getValidAccessToken,
  getValidAccessTokenForSocket,
  initializeAuthSessions,
  isManagedAuthEndpoint,
  normalizeEndpoint,
  registerManagedAuthEndpoint,
  registerPersistedManagedAuthEndpoints,
  revokeAuthSession,
  setAuthSession,
} from '../../src/main/auth/auth-session';

beforeEach(() => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(false);
  runtime.files.clear();
  runtime.encryptionAvailable = true;
  runtime.backend = 'unknown';
  runtime.failWrite = false;
  runtime.readErrors.clear();
  runtime.writeErrors.clear();
  runtime.deferredReads.clear();
  runtime.deferredWrites.clear();
  runtime.renameErrors.clear();
  runtime.fetch.mockReset();
  runtime.fromPartition.mockClear();
  runtime.isEncryptionAvailable.mockClear();
  runtime.isEncryptionAvailable.mockImplementation(
    () => runtime.encryptionAvailable
  );
  runtime.rename.mockClear();
  runtime.loggerError.mockClear();
  runtime.sync.mockReset();
  runtime.safeEncrypt.mockClear();
  runtime.safeDecrypt.mockClear();
});

test('startup registration makes the first absolute server request eligible for persisted auth', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://startup-managed.example';
  await setAuthSession(endpoint, tokenResponse('startup-access', 's', 900));

  // A new main process starts with no broker map even though its encrypted
  // session is already durable on disk.
  authSessionTestUtils.reset();
  expect(isManagedAuthEndpoint(`${endpoint}/api/auth/session`)).toBe(false);

  registerManagedAuthEndpoint(endpoint);

  expect(isManagedAuthEndpoint(`${endpoint}/api/auth/session`)).toBe(true);
  await expect(getValidAccessToken(endpoint)).resolves.toBe('startup-access');
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
});

test('startup discovers persisted custom server origins before their first request', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://custom-startup.example/base/path';
  await setAuthSession(endpoint, tokenResponse('custom-access', 'c', 900));

  authSessionTestUtils.reset();
  expect(
    isManagedAuthEndpoint('https://custom-startup.example/api/auth/session')
  ).toBe(false);

  await expect(registerPersistedManagedAuthEndpoints()).resolves.toBe(1);
  expect(
    isManagedAuthEndpoint('https://custom-startup.example/api/auth/session')
  ).toBe(true);
  await expect(getValidAccessToken(endpoint)).resolves.toBe('custom-access');
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
});

test('startup discovery follows safeStorage authority when local mode is disabled', async () => {
  const endpoint = 'https://safe-authority.example';
  await setAuthSession(endpoint, tokenResponse('safe-access', 's', 900));
  runtime.files.set(
    localSessionFile,
    JSON.stringify({ [endpoint]: 'invalid-local-record' })
  );

  authSessionTestUtils.reset();
  await expect(registerPersistedManagedAuthEndpoints()).resolves.toBe(1);
  expect(isManagedAuthEndpoint(`${endpoint}/api/auth/session`)).toBe(true);
  await expect(getValidAccessToken(endpoint)).resolves.toBe('safe-access');
});

test('startup discovery keeps invalid local authority fail-closed in local mode', async () => {
  const endpoint = 'https://invalid-local-authority.example';
  runtime.files.set(
    localSessionFile,
    JSON.stringify({ [endpoint]: 'invalid-local-record' })
  );
  runtime.files.set(
    sessionFile,
    JSON.stringify({
      [endpoint]: Buffer.from('legacy-safe').toString('base64'),
    })
  );
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);

  await expect(registerPersistedManagedAuthEndpoints()).resolves.toBe(0);
  expect(isManagedAuthEndpoint(`${endpoint}/api/auth/session`)).toBe(false);
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
});

test('startup discovery times out instead of blocking renderer startup forever', async () => {
  runtime.files.set(localSessionFile, '{}');
  runtime.deferredReads.set(localSessionFile, new Promise(() => {}));
  vi.useFakeTimers();
  try {
    const discovery = registerPersistedManagedAuthEndpoints();
    await vi.advanceTimersByTimeAsync(2500);
    await expect(discovery).resolves.toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('ordinary broker load is bounded after a startup store read failure', async () => {
  const endpoint = 'https://bounded-load.example';
  runtime.files.set(localSessionFile, '{}');
  runtime.deferredReads.set(localSessionFile, new Promise(() => {}));
  registerManagedAuthEndpoint(endpoint);

  vi.useFakeTimers();
  try {
    const accessToken = getValidAccessToken(endpoint);
    const rejection = expect(accessToken).rejects.toThrow(
      'AUTH_TOKEN_STORAGE_UNAVAILABLE'
    );
    await vi.advanceTimersByTimeAsync(2500);
    await rejection;
  } finally {
    vi.useRealTimers();
  }
});

test('persists local authority without touching safeStorage', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://local-signature-independent.example';
  const pair = tokenResponse('local-access', 'l', 900);

  await expect(setAuthSession(endpoint, pair)).resolves.toEqual({
    persistent: true,
  });
  const localStore = readLocalStore();
  const localEncoded = localStore[endpoint];
  expect(runtime.files.get(sessionFile)).toBeUndefined();
  expect(localEncoded).toMatch(/^local-v1:/u);
  expect(localEncoded).not.toContain(pair.refreshToken);
  expect(localStore[localKeyField]).toMatch(/^[A-Za-z0-9+/]{43}=$/u);
  expect(runtime.files.get(localKeyFile)).toBeUndefined();
  expect(runtime.safeEncrypt).not.toHaveBeenCalled();
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
  expect(runtime.rename).toHaveBeenCalledWith(
    temporaryLocalSessionFile,
    localSessionFile
  );
});

test('recovers from local authority without recreating a safeStorage mirror', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://old-reader-deleted-mirror.example';
  const pair = tokenResponse('recovered-access', 'd', 900);

  await setAuthSession(endpoint, pair);

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(endpoint)).resolves.toBe('recovered-access');
  expect(runtime.files.get(sessionFile)).toBeUndefined();
  expect(runtime.safeEncrypt).not.toHaveBeenCalled();
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
});

test('atomically migrates an existing sibling key into the local session store', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://migrate-sibling-key.example';
  await setAuthSession(endpoint, tokenResponse('legacy-key-access', 'g', 900));
  moveAtomicKeyToLegacyFile();
  expect(readLocalStore()).not.toHaveProperty(localKeyField);

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(endpoint)).resolves.toBe(
    'legacy-key-access'
  );
  expect(readLocalStore()[localKeyField]).toBe(runtime.files.get(localKeyFile));
});

test('serializes concurrent local endpoint commits without losing either record', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const first = 'https://concurrent-first.example';
  const second = 'https://concurrent-second.example';

  await Promise.all([
    setAuthSession(first, tokenResponse('concurrent-first', 'f', 900)),
    setAuthSession(second, tokenResponse('concurrent-second', 's', 900)),
  ]);

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(first)).resolves.toBe('concurrent-first');
  await expect(getValidAccessToken(second)).resolves.toBe('concurrent-second');
  expect(readLocalStore()).toHaveProperty(localKeyField);
});

test.each([
  {
    label: 'corrupt',
    prepareLegacyStore() {
      runtime.files.set(sessionFile, '{not-json');
    },
  },
  {
    label: 'unreadable',
    prepareLegacyStore() {
      runtime.files.set(sessionFile, JSON.stringify({ sentinel: 'preserve' }));
      runtime.readErrors.set(
        sessionFile,
        Object.assign(new Error('legacy store is unreadable'), {
          code: 'EACCES',
        })
      );
    },
  },
])(
  'a validated new login bypasses a $label legacy store when local authority is missing',
  async ({ prepareLegacyStore }) => {
    authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
    const endpoint = 'https://recover-from-broken-legacy-store.example';
    prepareLegacyStore();
    const originalLegacyBytes = runtime.files.get(sessionFile);

    await expect(getValidAccessToken(endpoint)).rejects.toMatchObject({
      code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE',
    });
    await expect(
      setAuthSession(endpoint, tokenResponse('new-local-access', 'v', 900))
    ).resolves.toEqual({ persistent: true });

    expect(runtime.files.get(sessionFile)).toBe(originalLegacyBytes);
    expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toMatch(
      /^local-v1:/u
    );
    await expect(getValidAccessToken(endpoint)).resolves.toBe(
      'new-local-access'
    );
    expect(runtime.safeEncrypt).not.toHaveBeenCalled();
    expect(runtime.safeDecrypt).not.toHaveBeenCalled();
  }
);

test('uses a readable local authority instead of a different safe mirror', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://local-wins-over-safe.example';
  await setAuthSession(endpoint, tokenResponse('local-current', 'a', 900));
  runtime.files.set(
    sessionFile,
    JSON.stringify({
      [endpoint]: Buffer.from(
        JSON.stringify(tokenResponse('safe-stale', 'b', 900))
      ).toString('base64'),
    })
  );

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(endpoint)).resolves.toBe('local-current');
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
});

test('local mode ignores ordinary legacy ciphertext without entering safeStorage', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://ignore-keychain-legacy.example';
  const legacyBytes = JSON.stringify({
    [endpoint]: Buffer.from(
      JSON.stringify(tokenResponse('legacy-safe-access', 's', 900))
    ).toString('base64'),
  });
  runtime.files.set(sessionFile, legacyBytes);

  await expect(getValidAccessToken(endpoint)).resolves.toBeNull();
  expect(runtime.safeEncrypt).not.toHaveBeenCalled();
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
  expect(runtime.isEncryptionAvailable).not.toHaveBeenCalled();
  expect(runtime.files.get(sessionFile)).toBe(legacyBytes);

  await expect(
    setAuthSession(endpoint, tokenResponse('explicit-local-access', 'l', 900))
  ).resolves.toEqual({ persistent: true });
  expect(runtime.safeEncrypt).not.toHaveBeenCalled();
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
  expect(runtime.isEncryptionAvailable).not.toHaveBeenCalled();
  expect(runtime.files.get(sessionFile)).toBe(legacyBytes);
  await expect(getValidAccessToken(endpoint)).resolves.toBe(
    'explicit-local-access'
  );
});

test('local clear can tombstone a corrupt legacy store without entering safeStorage', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://clear-corrupt-keychain-legacy.example';
  const legacyBytes = '{corrupt-legacy-store';
  runtime.files.set(sessionFile, legacyBytes);

  await expect(
    clearAuthSession(endpoint, 'clear-corrupt-legacy')
  ).resolves.toBe(undefined);
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toBe(
    'local-cleared-v1'
  );
  expect(runtime.files.get(sessionFile)).toBe(legacyBytes);
  expect(runtime.safeEncrypt).not.toHaveBeenCalled();
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
  expect(runtime.isEncryptionAvailable).not.toHaveBeenCalled();
});

test('migrates a legacy inline record without touching native safeStorage', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://inline-local-migration.example';
  const pair = tokenResponse('migrated-access', 'i', 900);

  await setAuthSession(endpoint, pair);
  const localStore = readLocalStore();
  const localEncoded = localStore[endpoint];
  runtime.files.set(localKeyFile, localStore[localKeyField]);
  runtime.files.set(sessionFile, JSON.stringify({ [endpoint]: localEncoded }));
  runtime.files.delete(localSessionFile);

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(endpoint)).resolves.toBe('migrated-access');
  expect(
    JSON.parse(runtime.files.get(localSessionFile) ?? '{}')[endpoint]
  ).toBe(localEncoded);
  expect(JSON.parse(runtime.files.get(sessionFile) ?? '{}')).toHaveProperty(
    endpoint,
    localEncoded
  );
  expect(runtime.safeEncrypt).not.toHaveBeenCalled();
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
});

test('clear commits a local tombstone without entering safeStorage', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://clear-both-auth-stores.example';

  await setAuthSession(endpoint, tokenResponse('clear-access', 'x', 900));
  runtime.files.set(sessionFile, JSON.stringify({ [endpoint]: 'stale-safe' }));
  await clearAuthSession(endpoint, 'test-clear-both');

  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toBe(
    'local-cleared-v1'
  );
  expect(JSON.parse(runtime.files.get(sessionFile)!)).toHaveProperty(endpoint);
  expect(runtime.safeEncrypt).not.toHaveBeenCalled();
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(endpoint)).resolves.toBeNull();
});

test('does not delete safeStorage ciphertext when decryption fails', async () => {
  const safeEndpoint = 'https://unreadable-safe-session.example';
  runtime.files.set(
    sessionFile,
    JSON.stringify({ [safeEndpoint]: 'not-valid-json-ciphertext' })
  );

  await expect(getValidAccessToken(safeEndpoint)).resolves.toBeNull();
  expect(JSON.parse(runtime.files.get(sessionFile)!)[safeEndpoint]).toBe(
    'not-valid-json-ciphertext'
  );
});

test('an invalid local ciphertext is authoritative and blocks stale safe fallback', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const localEndpoint = 'https://unreadable-local-session.example';
  const localCiphertext = 'local-v1:not-valid-ciphertext';
  await setAuthSession(
    localEndpoint,
    tokenResponse('stale-safe-must-not-load', 's', 900)
  );
  runtime.files.set(
    localSessionFile,
    JSON.stringify({ [localEndpoint]: localCiphertext })
  );
  authSessionTestUtils.reset();

  await expect(getValidAccessToken(localEndpoint)).rejects.toMatchObject({
    code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE',
  });
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[localEndpoint]).toBe(
    localCiphertext
  );
});

test('a validated new login replaces one corrupt local endpoint', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://replace-corrupt-local-endpoint.example';
  const corruptCiphertext = 'local-v1:not-valid-ciphertext';
  await setAuthSession(endpoint, tokenResponse('old-safe-access', 'o', 900));
  runtime.files.set(
    localSessionFile,
    JSON.stringify({ [endpoint]: corruptCiphertext })
  );
  authSessionTestUtils.reset();

  await expect(getValidAccessToken(endpoint)).rejects.toMatchObject({
    code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE',
  });
  await expect(
    setAuthSession(endpoint, {
      ...tokenResponse('invalid-new-access', 'i', 900),
      expiresIn: 0,
    })
  ).rejects.toMatchObject({ code: 'AUTH_TOKEN_RESPONSE_INVALID' });
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toBe(
    corruptCiphertext
  );

  await expect(
    setAuthSession(endpoint, tokenResponse('replacement-access', 'r', 900))
  ).resolves.toEqual({ persistent: true });
  await expect(getValidAccessToken(endpoint)).resolves.toBe(
    'replacement-access'
  );
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toMatch(
    /^local-v1:/u
  );
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).not.toBe(
    corruptCiphertext
  );
});

test('a failed replacement commit preserves the corrupt endpoint bytes', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://failed-corrupt-endpoint-replacement.example';
  const corruptCiphertext = 'local-v1:preserve-on-replacement-failure';
  runtime.files.set(
    localSessionFile,
    JSON.stringify({ [endpoint]: corruptCiphertext })
  );
  runtime.writeErrors.set(
    temporaryLocalSessionFile,
    new Error('local recovery volume unavailable')
  );

  await expect(
    setAuthSession(endpoint, tokenResponse('not-committed', 'z', 900))
  ).rejects.toMatchObject({ code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE' });
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toBe(
    corruptCiphertext
  );
});

test('a validated new login establishes atomic key metadata when every legacy key is missing', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://replace-session-after-missing-key.example';
  await setAuthSession(endpoint, tokenResponse('old-key-access', 'k', 900));
  const legacyStore = readLocalStore();
  const oldCiphertext = legacyStore[endpoint];
  const oldKey = legacyStore[localKeyField];
  delete legacyStore[localKeyField];
  runtime.files.set(localSessionFile, JSON.stringify(legacyStore));
  runtime.files.delete(localKeyFile);
  authSessionTestUtils.reset();

  await expect(getValidAccessToken(endpoint)).rejects.toMatchObject({
    code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE',
  });
  await expect(
    setAuthSession(endpoint, tokenResponse('new-key-access', 'n', 900))
  ).resolves.toEqual({ persistent: true });
  const recoveredStore = readLocalStore();
  expect(recoveredStore[localKeyField]).not.toBe(oldKey);
  expect(recoveredStore[endpoint]).not.toBe(oldCiphertext);
  expect(runtime.files.get(localKeyFile)).toBeUndefined();
  await expect(getValidAccessToken(endpoint)).resolves.toBe('new-key-access');
});

test('a validated new login replaces malformed atomic key metadata for its own endpoint', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://replace-session-after-malformed-key.example';
  await setAuthSession(endpoint, tokenResponse('old-key-access', 'o', 900));
  const damagedStore = readLocalStore();
  const oldCiphertext = damagedStore[endpoint];
  const malformedKey = 'recoverable-but-not-a-valid-key';
  damagedStore[localKeyField] = malformedKey;
  runtime.files.set(localSessionFile, JSON.stringify(damagedStore));
  authSessionTestUtils.reset();

  await expect(getValidAccessToken(endpoint)).rejects.toMatchObject({
    code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE',
  });
  await expect(
    setAuthSession(endpoint, {
      ...tokenResponse('invalid-replacement', 'i', 900),
      expiresIn: 0,
    })
  ).rejects.toMatchObject({ code: 'AUTH_TOKEN_RESPONSE_INVALID' });
  expect(readLocalStore()[localKeyField]).toBe(malformedKey);
  expect(readLocalStore()[endpoint]).toBe(oldCiphertext);

  await expect(
    setAuthSession(endpoint, tokenResponse('rotated-key-access', 'r', 900))
  ).resolves.toEqual({ persistent: true });
  expect(readLocalStore()[localKeyField]).not.toBe(malformedKey);
  expect(readLocalStore()[endpoint]).not.toBe(oldCiphertext);
  await expect(getValidAccessToken(endpoint)).resolves.toBe(
    'rotated-key-access'
  );
});

test('an initialized broker rereads atomic key metadata before every save', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://no-process-key-cache.example';
  await setAuthSession(endpoint, tokenResponse('cached-old', 'o', 900));
  const externallyChanged = readLocalStore();
  externallyChanged[localKeyField] = 'externally-replaced-invalid-key';
  runtime.files.set(localSessionFile, JSON.stringify(externallyChanged));

  // Do not reset the already initialized broker. A process-level key cache
  // would encrypt this update with bytes that no longer exist on disk.
  await expect(
    setAuthSession(endpoint, tokenResponse('cache-free-new', 'n', 900))
  ).resolves.toEqual({ persistent: true });

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(endpoint)).resolves.toBe('cache-free-new');
});

test('a corrupt sibling record does not block a healthy endpoint save', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const healthy = 'https://healthy-local-endpoint.example';
  const corrupt = 'https://corrupt-local-sibling.example';
  await setAuthSession(healthy, tokenResponse('healthy-old', 'h', 900));
  await setAuthSession(corrupt, tokenResponse('corrupt-old', 'c', 900));
  const damagedStore = readLocalStore();
  damagedStore[corrupt] = 'local-v1:corrupt-sibling';
  runtime.files.set(localSessionFile, JSON.stringify(damagedStore));

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(healthy)).resolves.toBe('healthy-old');
  await expect(
    setAuthSession(healthy, tokenResponse('healthy-new', 'n', 900))
  ).resolves.toEqual({ persistent: true });

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(healthy)).resolves.toBe('healthy-new');
  expect(readLocalStore()[corrupt]).toBe('local-v1:corrupt-sibling');
});

test('metadata shaped like a local record is never treated as another endpoint', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://metadata-prefix-recovery.example';
  await setAuthSession(endpoint, tokenResponse('metadata-old', 'o', 900));
  const damagedStore = readLocalStore();
  damagedStore[localKeyField] = 'local-v1:not-an-encryption-key';
  runtime.files.set(localSessionFile, JSON.stringify(damagedStore));
  authSessionTestUtils.reset();

  await expect(getValidAccessToken(endpoint)).rejects.toMatchObject({
    code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE',
  });
  await expect(
    setAuthSession(endpoint, tokenResponse('metadata-new', 'n', 900))
  ).resolves.toEqual({ persistent: true });
  await expect(getValidAccessToken(endpoint)).resolves.toBe('metadata-new');
});

test('malformed atomic key metadata can be rebuilt when only tombstones remain', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://replace-tombstone-after-malformed-key.example';
  await setAuthSession(endpoint, tokenResponse('cleared-access', 'c', 900));
  await clearAuthSession(endpoint, 'prepare-tombstone');
  const malformedKey = 'malformed-key-with-no-active-authority';
  const damagedStore = readLocalStore();
  damagedStore[localKeyField] = malformedKey;
  runtime.files.set(localSessionFile, JSON.stringify(damagedStore));
  authSessionTestUtils.reset();

  await expect(
    setAuthSession(endpoint, tokenResponse('new-login-access', 'n', 900))
  ).resolves.toEqual({ persistent: true });
  expect(readLocalStore()[localKeyField]).not.toBe(malformedKey);
  await expect(getValidAccessToken(endpoint)).resolves.toBe('new-login-access');
});

test('atomic key replacement refuses to strand a different active endpoint', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://requested-key-rotation.example';
  const otherEndpoint = 'https://must-remain-recoverable.example';
  await setAuthSession(endpoint, tokenResponse('old-target-access', 't', 900));
  await setAuthSession(
    otherEndpoint,
    tokenResponse('other-active-access', 'a', 900)
  );
  const malformedKey = 'malformed-shared-key';
  const damagedStore = readLocalStore();
  damagedStore[localKeyField] = malformedKey;
  const originalStore = JSON.stringify(damagedStore);
  runtime.files.set(localSessionFile, originalStore);
  authSessionTestUtils.reset();

  await expect(
    setAuthSession(endpoint, tokenResponse('must-not-commit', 'x', 900))
  ).rejects.toMatchObject({ code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE' });
  expect(runtime.files.get(localSessionFile)).toBe(originalStore);
  expect(runtime.files.get(temporaryLocalSessionFile)).toBeUndefined();
});

test('a failed atomic key replacement publishes neither key nor credentials', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://failed-malformed-key-rotation.example';
  await setAuthSession(endpoint, tokenResponse('old-active-access', 'p', 900));
  const malformedKey = 'restore-this-malformed-key';
  const damagedStore = readLocalStore();
  damagedStore[localKeyField] = malformedKey;
  const originalStore = JSON.stringify(damagedStore);
  runtime.files.set(localSessionFile, originalStore);
  runtime.writeErrors.set(
    temporaryLocalSessionFile,
    new Error('local auth store commit failed')
  );
  authSessionTestUtils.reset();

  await expect(
    setAuthSession(endpoint, tokenResponse('not-committed', 'f', 900))
  ).rejects.toMatchObject({ code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE' });
  expect(runtime.files.get(localSessionFile)).toBe(originalStore);
  expect(runtime.files.get(localKeyRotationFile)).toBeUndefined();

  runtime.writeErrors.delete(temporaryLocalSessionFile);
  authSessionTestUtils.reset();
  await expect(
    setAuthSession(endpoint, tokenResponse('committed-on-retry', 'c', 900))
  ).resolves.toEqual({ persistent: true });
  await expect(getValidAccessToken(endpoint)).resolves.toBe(
    'committed-on-retry'
  );
  expect(runtime.files.get(localSessionFile)).not.toBe(originalStore);
});

test('a stale legacy rotation journal cannot roll back a newer save or resurrect a clear', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://inert-legacy-rotation-journal.example';
  await setAuthSession(endpoint, tokenResponse('journal-old', 'o', 900));
  const oldStore = readLocalStore();
  runtime.files.set(
    localKeyRotationFile,
    JSON.stringify({
      version: 1,
      endpoint,
      encodedKey: oldStore[localKeyField],
      encryptedPair: oldStore[endpoint],
    })
  );

  await setAuthSession(endpoint, tokenResponse('journal-new', 'n', 900));
  authSessionTestUtils.reset();
  await expect(getValidAccessToken(endpoint)).resolves.toBe('journal-new');

  await clearAuthSession(endpoint, 'journal-must-not-resurrect');
  authSessionTestUtils.reset();
  await expect(getValidAccessToken(endpoint)).resolves.toBeNull();
  expect(runtime.files.get(localKeyRotationFile)).toBeTruthy();
});

test('clear commits a tombstone even when broker initialization cannot decrypt the endpoint', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://clear-corrupt-local-endpoint.example';
  runtime.files.set(
    localSessionFile,
    JSON.stringify({ [endpoint]: 'local-v1:corrupt-before-clear' })
  );

  await expect(clearAuthSession(endpoint, 'clear-corrupt')).resolves.toBe(
    undefined
  );
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toBe(
    'local-cleared-v1'
  );
  await expect(getValidAccessToken(endpoint)).resolves.toBeNull();
});

test('revoke commits a tombstone without a server call when the endpoint cannot be decrypted', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://revoke-corrupt-local-endpoint.example';
  runtime.files.set(
    localSessionFile,
    JSON.stringify({ [endpoint]: 'local-v1:corrupt-before-revoke' })
  );

  await expect(revokeAuthSession(endpoint)).resolves.toBe(undefined);
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toBe(
    'local-cleared-v1'
  );
  expect(runtime.fetch).not.toHaveBeenCalled();
});

test('an unavailable legacy key preserves an unmigrated local authority without safe fallback', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://unavailable-local-key.example';
  await setAuthSession(endpoint, tokenResponse('local-authority', 'k', 900));
  moveAtomicKeyToLegacyFile();
  const localBytes = runtime.files.get(localSessionFile);
  expect(runtime.files.get(sessionFile)).toBeUndefined();

  authSessionTestUtils.reset();
  runtime.readErrors.set(
    localKeyFile,
    Object.assign(new Error('keychain volume unavailable'), { code: 'EIO' })
  );

  await expect(getValidAccessToken(endpoint)).rejects.toMatchObject({
    code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE',
  });
  expect(runtime.files.get(localSessionFile)).toBe(localBytes);
  expect(runtime.files.get(sessionFile)).toBeUndefined();
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
});

test('loading an unmigrated active record never invents a missing legacy key', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://missing-local-key.example';
  await setAuthSession(
    endpoint,
    tokenResponse('requires-original-key', 'q', 900)
  );
  moveAtomicKeyToLegacyFile();
  runtime.files.delete(localKeyFile);
  const localBytes = runtime.files.get(localSessionFile);

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(endpoint)).rejects.toMatchObject({
    code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE',
  });
  expect(runtime.files.get(localKeyFile)).toBeUndefined();
  expect(runtime.files.get(localSessionFile)).toBe(localBytes);
});

test('an unreadable legacy inline record is never partially published locally', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://unreadable-inline-local-session.example';
  const encrypted = 'local-v1:not-valid-ciphertext';
  runtime.files.set(sessionFile, JSON.stringify({ [endpoint]: encrypted }));
  runtime.files.set(localKeyFile, Buffer.alloc(32, 7).toString('base64'));

  await expect(getValidAccessToken(endpoint)).rejects.toMatchObject({
    code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE',
  });

  expect(runtime.files.get(localSessionFile)).toBeUndefined();
  expect(JSON.parse(runtime.files.get(sessionFile)!)[endpoint]).toBe(encrypted);
});

test('a tombstone remains authoritative over an untouched stale safe record', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://clear-commit-point.example';
  await setAuthSession(endpoint, tokenResponse('must-not-resurrect', 't', 900));
  runtime.files.set(
    sessionFile,
    JSON.stringify({
      [endpoint]: Buffer.from(
        JSON.stringify(tokenResponse('stale-safe', 's', 900))
      ).toString('base64'),
    })
  );

  await expect(
    clearAuthSession(endpoint, 'fault-injected-clear')
  ).resolves.toBe(undefined);
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toBe(
    'local-cleared-v1'
  );
  expect(JSON.parse(runtime.files.get(sessionFile)!)).toHaveProperty(endpoint);
  expect(runtime.safeEncrypt).not.toHaveBeenCalled();
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(endpoint)).resolves.toBeNull();
});

test('a committed local session survives safe mirror write failure and restart', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://best-effort-safe-mirror.example';
  runtime.writeErrors.set(
    temporarySessionFile,
    new Error('safe mirror is read-only')
  );

  await expect(
    setAuthSession(endpoint, tokenResponse('local-only-access', 'm', 900))
  ).resolves.toEqual({ persistent: true });
  expect(JSON.parse(runtime.files.get(localSessionFile)!)).toHaveProperty(
    endpoint
  );
  expect(runtime.files.get(sessionFile)).toBeUndefined();

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(endpoint)).resolves.toBe(
    'local-only-access'
  );
});

test('local load, save, and clear never schedule a safeStorage mirror write', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://never-settling-safe-mirror.example';
  const mirrorWrite = deferred<void>();
  runtime.deferredWrites.set(temporarySessionFile, mirrorWrite.promise);

  await expect(
    setAuthSession(endpoint, tokenResponse('local-commit-access', 'h', 900))
  ).resolves.toEqual({ persistent: true });

  authSessionTestUtils.reset();
  await expect(getValidAccessToken(endpoint)).resolves.toBe(
    'local-commit-access'
  );
  await expect(
    clearAuthSession(endpoint, 'clear-with-hung-mirror')
  ).resolves.toBe(undefined);
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toBe(
    'local-cleared-v1'
  );
  expect(runtime.files.get(sessionFile)).toBeUndefined();
  expect(runtime.safeEncrypt).not.toHaveBeenCalled();
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();

  runtime.deferredWrites.delete(temporarySessionFile);
  mirrorWrite.resolve();
});

test('inline migration schedules no cleanup that can block another endpoint', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://never-settling-inline-migration.example';
  const nextEndpoint = 'https://after-inline-migration.example';
  await setAuthSession(
    endpoint,
    tokenResponse('migrated-local-access', 'j', 900)
  );
  const localStore = readLocalStore();
  const localCiphertext = localStore[endpoint];
  runtime.files.set(localKeyFile, localStore[localKeyField]);
  runtime.files.set(
    sessionFile,
    JSON.stringify({ [endpoint]: localCiphertext })
  );
  runtime.files.delete(localSessionFile);
  const mirrorWrite = deferred<void>();
  runtime.deferredWrites.set(temporarySessionFile, mirrorWrite.promise);
  authSessionTestUtils.reset();

  await expect(getValidAccessToken(endpoint)).resolves.toBe(
    'migrated-local-access'
  );
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toBe(
    localCiphertext
  );

  await expect(
    setAuthSession(
      nextEndpoint,
      tokenResponse('after-inline-migration', 'a', 900)
    )
  ).resolves.toEqual({ persistent: true });
  await expect(getValidAccessToken(nextEndpoint)).resolves.toBe(
    'after-inline-migration'
  );
  expect(JSON.parse(runtime.files.get(sessionFile) ?? '{}')).toHaveProperty(
    endpoint,
    localCiphertext
  );

  runtime.deferredWrites.delete(temporarySessionFile);
  mirrorWrite.resolve();
  expect(runtime.safeEncrypt).not.toHaveBeenCalled();
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
});

test('re-enabling local mode ignores safe ciphertext until an explicit login', async () => {
  const endpoint = 'https://mode-round-trip.example';
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  await setAuthSession(endpoint, tokenResponse('local-old', 'o', 900));

  authSessionTestUtils.setSignatureIndependentStorageEnabled(false);
  await setAuthSession(endpoint, tokenResponse('safe-new', 'n', 900));
  expect(
    JSON.parse(runtime.files.get(localSessionFile) ?? '{}')
  ).not.toHaveProperty(endpoint);

  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  await expect(getValidAccessToken(endpoint)).resolves.toBeNull();
  expect(
    JSON.parse(runtime.files.get(localSessionFile) ?? '{}')[endpoint]
  ).toBeUndefined();
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();

  await setAuthSession(endpoint, tokenResponse('local-new', 'l', 900));
  await expect(getValidAccessToken(endpoint)).resolves.toBe('local-new');
  expect(runtime.safeDecrypt).not.toHaveBeenCalled();
});

test('clearing while local mode is disabled still prevents later local resurrection', async () => {
  const endpoint = 'https://disabled-clear-round-trip.example';
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  await setAuthSession(endpoint, tokenResponse('old-local', 'd', 900));

  authSessionTestUtils.setSignatureIndependentStorageEnabled(false);
  await clearAuthSession(endpoint, 'disabled-mode-clear');
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toBe(
    'local-cleared-v1'
  );

  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  await expect(getValidAccessToken(endpoint)).resolves.toBeNull();
});

test('a failed disabled-mode save cannot expose the previous local pair again', async () => {
  const endpoint = 'https://disabled-save-failure.example';
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  await setAuthSession(endpoint, tokenResponse('previous-local', 'p', 900));

  authSessionTestUtils.setSignatureIndependentStorageEnabled(false);
  runtime.writeErrors.set(
    temporarySessionFile,
    new Error('safeStorage save failed')
  );
  await expect(
    setAuthSession(endpoint, tokenResponse('uncommitted-new', 'u', 900))
  ).rejects.toMatchObject({ code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE' });
  expect(JSON.parse(runtime.files.get(localSessionFile)!)[endpoint]).toBe(
    'local-cleared-v1'
  );

  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  await expect(getValidAccessToken(endpoint)).resolves.toBeNull();
});

test.each([
  ['https://AFFINE.PRO/path?query=1', 'https://affine.pro'],
  ['https://affine.pro:443', 'https://affine.pro'],
  ['http://localhost:80/path', 'http://localhost'],
  ['http://localhost:8080/path', 'http://localhost:8080'],
])('normalizes auth endpoint %s', (endpoint, expected) => {
  expect(normalizeEndpoint(endpoint)).toBe(expected);
});

test('loads and atomically persists one encrypted token-pair record', async () => {
  const endpoint = 'https://persistent.example';
  const pair = tokenResponse('access-persistent', 'p', 900);
  runtime.files.set(
    sessionFile,
    JSON.stringify({
      [endpoint]: Buffer.from(
        JSON.stringify({
          version: 1,
          tokenType: pair.tokenType,
          accessToken: pair.accessToken,
          accessExpiresAt: new Date(
            Date.now() + pair.expiresIn * 1000
          ).toISOString(),
          refreshToken: pair.refreshToken,
          refreshExpiresAt: pair.refreshExpiresAt,
          session: pair.session,
        })
      ).toString('base64'),
    })
  );

  expect(isManagedAuthEndpoint(endpoint)).toBe(false);
  await initializeAuthSessions();
  expect(isManagedAuthEndpoint(endpoint)).toBe(true);
  expect(await getValidAccessToken(endpoint)).toBe('access-persistent');

  await expect(setAuthSession(endpoint, pair)).resolves.toEqual({
    persistent: true,
  });
  expect(await getValidAccessToken(endpoint)).toBe('access-persistent');
  expect(runtime.rename).toHaveBeenCalledWith(
    temporarySessionFile,
    sessionFile
  );
  const file = runtime.files.get(sessionFile) ?? '';
  expect(file).not.toContain(pair.refreshToken);
});

test('keeps a session in main-process memory when safeStorage is unavailable', async () => {
  const endpoint = 'https://session-only.example';
  await setAuthSession(endpoint, tokenResponse('old-persistent', 'o', 900));
  runtime.encryptionAvailable = false;

  await expect(
    setAuthSession(endpoint, tokenResponse('session-access', 's', 900))
  ).resolves.toEqual({ persistent: false });
  expect(await getValidAccessToken(endpoint)).toBe('session-access');
  expect(runtime.files.get(sessionFile)).not.toContain(endpoint);
  runtime.encryptionAvailable = true;
});

test('rejects Linux basic_text persistence and removes an older disk session', async () => {
  const platform = vi
    .spyOn(process, 'platform', 'get')
    .mockReturnValue('linux');
  const endpoint = 'https://basic-text.example';
  await setAuthSession(endpoint, tokenResponse('old', 'o', 900));
  runtime.backend = 'basic_text';

  await expect(
    setAuthSession(endpoint, tokenResponse('memory', 'm', 900))
  ).resolves.toEqual({ persistent: false });
  expect(await getValidAccessToken(endpoint)).toBe('memory');
  expect(runtime.files.get(sessionFile)).not.toContain(endpoint);
  platform.mockRestore();
});

test('shares one refresh across concurrent main-process callers', async () => {
  const endpoint = 'https://refresh.example';
  await setAuthSession(endpoint, tokenResponse('expiring', 'a', 1));
  runtime.fetch.mockResolvedValueOnce(
    new Response(JSON.stringify(tokenResponse('fresh', 'b', 900)))
  );

  const tokens = await Promise.all(
    Array.from({ length: 50 }, () => getValidAccessToken(endpoint, 120_000))
  );

  expect(tokens.every(token => token === 'fresh')).toBe(true);
  expect(runtime.fetch).toHaveBeenCalledTimes(1);
  expect(runtime.fromPartition).toHaveBeenCalledWith('affine-auth-transport', {
    cache: false,
  });
});

test('preserves credentials for unknown refresh errors', async () => {
  const endpoint = 'https://unknown-error.example';
  await setAuthSession(endpoint, tokenResponse('still-valid', 'u', 900));
  runtime.fetch.mockImplementation(
    async () =>
      new Response(JSON.stringify({ code: 'UNKNOWN_SELF_HOSTED_ERROR' }), {
        status: 401,
      })
  );

  await expect(getValidAccessToken(endpoint, 1_000_000)).resolves.toBe(
    'still-valid'
  );
  await expect(getValidAccessToken(endpoint, 0)).resolves.toBe('still-valid');
});

test('logs safe refresh response diagnostics without credential data', async () => {
  const endpoint = 'https://diagnostic-error.example';
  const issued = tokenResponse('still-valid', 'd', 0.001);
  await setAuthSession(endpoint, issued);
  runtime.fetch.mockResolvedValue(
    new Response(JSON.stringify({ code: 'UNKNOWN_SERVER_ERROR' }), {
      status: 503,
      headers: { 'x-request-id': 'request-123', 'retry-after': '5' },
    })
  );

  await expect(getValidAccessToken(endpoint, 120_000)).rejects.toMatchObject({
    code: 'AUTH_SESSION_TEMPORARILY_UNAVAILABLE',
  });
  expect(runtime.loggerError).toHaveBeenCalledWith(
    'Auth session refresh was rejected.',
    {
      endpoint,
      status: 503,
      code: 'AUTH_SESSION_TEMPORARILY_UNAVAILABLE',
      requestId: 'request-123',
      retryAfter: '5',
    }
  );
  expect(JSON.stringify(runtime.loggerError.mock.calls)).not.toContain(
    issued.refreshToken
  );
});

test('classifies refresh transport failures as network errors', async () => {
  const endpoint = 'https://network-error.example';
  const issued = tokenResponse('expired', 'n', 0.001);
  await setAuthSession(endpoint, issued);
  runtime.fetch.mockRejectedValue(new TypeError('offline'));

  await expect(getValidAccessToken(endpoint, 120_000)).rejects.toMatchObject({
    code: 'NETWORK_ERROR',
    transient: true,
  });
  expect(runtime.loggerError).toHaveBeenCalledWith(
    'Auth session refresh request failed.',
    { endpoint, errorType: 'TypeError' }
  );
  expect(JSON.stringify(runtime.loggerError.mock.calls)).not.toContain(
    issued.refreshToken
  );
});

test('clears credentials only for an allowlisted permanent refresh error', async () => {
  const endpoint = 'https://permanent-error.example';
  await setAuthSession(endpoint, tokenResponse('expired', 'e', 1));
  runtime.fetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ code: 'AUTH_SESSION_REVOKED' }), {
      status: 401,
    })
  );

  await expect(getValidAccessToken(endpoint, 120_000)).resolves.toBeNull();
  await expect(getValidAccessToken(endpoint, 0)).resolves.toBeNull();
  expect(runtime.files.get(sessionFile)).not.toContain(endpoint);
});

test('preserves a terminal refresh code for native realtime auth', async () => {
  const endpoint = 'https://native-terminal-error.example';
  await setAuthSession(endpoint, tokenResponse('expired', 'e', 1));
  runtime.fetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ code: 'REFRESH_TOKEN_INVALID' }), {
      status: 401,
    })
  );

  await expect(
    getValidAccessTokenForSocket(endpoint, 120_000)
  ).resolves.toEqual({ error: 'REFRESH_TOKEN_INVALID' });
  expect(runtime.files.get(sessionFile)).not.toContain(endpoint);
});

test('preserves credentials for an unstructured 401 refresh response', async () => {
  const endpoint = 'https://unstructured-unauthorized.example';
  await setAuthSession(endpoint, tokenResponse('still-valid', 'e', 900));
  runtime.fetch.mockImplementation(
    async () => new Response('<html>unauthorized</html>', { status: 401 })
  );

  await expect(getValidAccessToken(endpoint, 1_000_000)).resolves.toBe(
    'still-valid'
  );
  await expect(getValidAccessToken(endpoint, 0)).resolves.toBe('still-valid');
  expect(runtime.files.get(sessionFile)).toContain(endpoint);
});

test('preserves credentials for an unstructured server failure', async () => {
  const endpoint = 'https://unstructured-unavailable.example';
  await setAuthSession(endpoint, tokenResponse('still-valid', 's', 900));
  runtime.fetch.mockImplementation(
    async () => new Response('unavailable', { status: 503 })
  );

  await expect(getValidAccessToken(endpoint, 1_000_000)).resolves.toBe(
    'still-valid'
  );
  await expect(getValidAccessToken(endpoint, 0)).resolves.toBe('still-valid');
});

test('preserves a decrypted safe record that does not match the token-pair schema', async () => {
  const endpoint = 'https://corrupt.example';
  runtime.files.set(
    sessionFile,
    JSON.stringify({
      [endpoint]: Buffer.from(JSON.stringify({ token: 'legacy' })).toString(
        'base64'
      ),
    })
  );

  await expect(getValidAccessToken(endpoint)).resolves.toBeNull();
  expect(runtime.files.get(sessionFile)).toContain(endpoint);
});

test.each([
  ['invalid JSON', '{not-json'],
  ['invalid root', '[]'],
  ['invalid value schema', '{"https://bad-value.example":42}'],
])('never overwrites a session store with %s', async (_label, original) => {
  runtime.files.set(sessionFile, original);
  const endpoint = 'https://strict-file-corruption.example';

  await expect(getValidAccessToken(endpoint)).rejects.toMatchObject({
    code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE',
  });
  await expect(
    setAuthSession(endpoint, tokenResponse('must-not-overwrite', 'c', 900))
  ).rejects.toMatchObject({ code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE' });

  expect(runtime.files.get(sessionFile)).toBe(original);
});

test('never treats a non-ENOENT store read error as an empty store', async () => {
  const endpoint = 'https://store-read-io-error.example';
  const original = JSON.stringify({ sentinel: 'preserve-me' });
  runtime.files.set(sessionFile, original);
  runtime.readErrors.set(
    sessionFile,
    Object.assign(new Error('permission denied'), { code: 'EACCES' })
  );

  await expect(
    setAuthSession(endpoint, tokenResponse('must-not-write', 'e', 900))
  ).rejects.toMatchObject({ code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE' });
  expect(runtime.files.get(sessionFile)).toBe(original);
  expect(runtime.files.get(temporarySessionFile)).toBeUndefined();
});

test('never overwrites a corrupt local authority while attempting a save', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://strict-local-store.example';
  const original = '{broken-local-store';
  runtime.files.set(localSessionFile, original);

  await expect(
    setAuthSession(endpoint, tokenResponse('must-not-write', 'l', 900))
  ).rejects.toMatchObject({ code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE' });
  expect(runtime.files.get(localSessionFile)).toBe(original);
  expect(runtime.files.get(temporaryLocalSessionFile)).toBeUndefined();
});

test.each(['clear', 'revoke'] as const)(
  'a whole-store local JSON failure remains strict during %s',
  async operation => {
    authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
    const endpoint = `https://strict-local-${operation}.example`;
    const original = '{broken-local-store';
    runtime.files.set(localSessionFile, original);

    const request =
      operation === 'clear'
        ? clearAuthSession(endpoint, 'strict-store-clear')
        : revokeAuthSession(endpoint);
    await expect(request).rejects.toMatchObject({
      code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE',
    });
    expect(runtime.files.get(localSessionFile)).toBe(original);
    expect(runtime.files.get(temporaryLocalSessionFile)).toBeUndefined();
    expect(runtime.fetch).not.toHaveBeenCalled();
  }
);

test('a whole-store local read error remains strict during endpoint replacement', async () => {
  authSessionTestUtils.setSignatureIndependentStorageEnabled(true);
  const endpoint = 'https://strict-local-read-error.example';
  const original = JSON.stringify({ sentinel: 'preserve-me' });
  runtime.files.set(localSessionFile, original);
  runtime.readErrors.set(
    localSessionFile,
    Object.assign(new Error('permission denied'), { code: 'EACCES' })
  );

  await expect(
    setAuthSession(endpoint, tokenResponse('must-not-write', 'w', 900))
  ).rejects.toMatchObject({ code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE' });
  expect(runtime.files.get(localSessionFile)).toBe(original);
  expect(runtime.files.get(temporaryLocalSessionFile)).toBeUndefined();
});

test('fsyncs the temporary session before publishing its atomic rename', async () => {
  const endpoint = 'https://fsync-before-rename.example';
  await setAuthSession(endpoint, tokenResponse('synced', 'f', 900));

  const temporarySyncCall = runtime.sync.mock.invocationCallOrder.find(
    (_order, index) =>
      runtime.sync.mock.calls[index]?.[0] === temporarySessionFile
  );
  const renameCall = runtime.rename.mock.invocationCallOrder.find(
    (_order, index) => runtime.rename.mock.calls[index]?.[1] === sessionFile
  );
  expect(temporarySyncCall).toBeLessThan(renameCall!);
});

test('does not publish a rotated pair until an atomic save succeeds', async () => {
  const endpoint = 'https://save-failure.example';
  await setAuthSession(endpoint, tokenResponse('old', 'a', 1));
  runtime.fetch.mockResolvedValueOnce(
    new Response(JSON.stringify(tokenResponse('rotated', 'b', 900)))
  );
  runtime.failWrite = true;

  await expect(getValidAccessToken(endpoint, 120_000)).rejects.toMatchObject({
    code: 'AUTH_TOKEN_STORAGE_UNAVAILABLE',
  });
  runtime.failWrite = false;
  await expect(getValidAccessToken(endpoint, 120_000)).resolves.toBe('rotated');
  expect(runtime.fetch).toHaveBeenCalledTimes(1);
});

test('main replaces renderer bearer and strips it after local clear', async () => {
  const endpoint = 'https://owner.example';
  await setAuthSession(endpoint, tokenResponse('main-token', 'm', 900));
  const execute = vi.fn(async () => new Response('{}'));

  await executeAuthSessionRequest(
    new Request(`${endpoint}/graphql`, {
      headers: { Authorization: 'Bearer renderer-stale' },
    }),
    `${endpoint}/graphql`,
    execute
  );
  expect(execute.mock.calls[0]?.[0].headers.get('Authorization')).toBe(
    'Bearer main-token'
  );

  await clearAuthSession(endpoint, 'test-clear');
  await executeAuthSessionRequest(
    new Request(`${endpoint}/graphql`, {
      headers: { Authorization: 'Bearer renderer-stale' },
    }),
    `${endpoint}/graphql`,
    execute
  );
  expect(execute.mock.calls[1]?.[0].headers.get('Authorization')).toBeNull();
});

test.each([
  {
    code: 'ACCESS_TOKEN_EXPIRED',
    expectedRequests: 2,
    method: 'POST',
  },
  { code: 'FORBIDDEN', expectedRequests: 1, method: 'PUT' },
])('replays a protocol request once for $code only', async item => {
  const endpoint = `https://${item.code.toLowerCase()}.example`;
  await setAuthSession(endpoint, tokenResponse('initial', 'i', 900));
  runtime.fetch.mockResolvedValueOnce(
    new Response(JSON.stringify(tokenResponse('refreshed', 'f', 900)))
  );
  const execute = vi
    .fn<(request: Request) => Promise<Response>>()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ code: item.code }), { status: 401 })
    )
    .mockResolvedValueOnce(new Response('{}'));

  await executeAuthSessionRequest(
    new Request(`${endpoint}/api/test`, {
      method: item.method,
      body: JSON.stringify({ value: item.code }),
      duplex: 'half',
    }),
    `${endpoint}/api/test`,
    execute
  );

  expect(execute).toHaveBeenCalledTimes(item.expectedRequests);
  expect(runtime.fetch).toHaveBeenCalledTimes(
    item.code === 'ACCESS_TOKEN_EXPIRED' ? 1 : 0
  );
  for (const [request] of execute.mock.calls) {
    await expect(request.text()).resolves.toBe(
      JSON.stringify({ value: item.code })
    );
  }
});

test('clears locally before revoking without exposing refresh token over IPC', async () => {
  const endpoint = 'https://revoke.example';
  const pair = tokenResponse('revoke-access', 'r', 900);
  await setAuthSession(endpoint, pair);
  runtime.fetch.mockResolvedValueOnce(new Response('{}'));

  await revokeAuthSession(endpoint);

  expect(await getValidAccessToken(endpoint)).toBeNull();
  const request = runtime.fetch.mock.calls.at(-1)?.[1] as RequestInit;
  expect(request.body).toBe(
    JSON.stringify({ refreshToken: pair.refreshToken })
  );
  expect(runtime.fromPartition).toHaveBeenCalledWith('affine-auth-transport', {
    cache: false,
  });
});

function readLocalStore() {
  return JSON.parse(runtime.files.get(localSessionFile) ?? '{}') as Record<
    string,
    string
  >;
}

function moveAtomicKeyToLegacyFile() {
  const store = readLocalStore();
  const key = store[localKeyField];
  if (!key) throw new Error('Atomic local key metadata is missing.');
  runtime.files.set(localKeyFile, key);
  delete store[localKeyField];
  runtime.files.set(localSessionFile, JSON.stringify(store));
}

function tokenResponse(accessToken: string, seed: string, expiresIn: number) {
  return {
    tokenType: 'Bearer' as const,
    accessToken,
    expiresIn,
    refreshToken: `aff_rt_v1.${seed.repeat(24)}.${seed.repeat(43)}`,
    refreshExpiresAt: '2030-01-01T00:00:00.000Z',
    session: {
      id: '00000000-0000-4000-8000-000000000001',
      absoluteExpiresAt: '2031-01-01T00:00:00.000Z',
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}
