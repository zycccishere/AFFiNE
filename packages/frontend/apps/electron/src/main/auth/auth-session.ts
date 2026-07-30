import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  AuthSessionError,
  AuthTokenBroker,
  type AuthTokenPair,
  type AuthTokenResponse,
  classifyAuthError,
  isAuthTokenPair,
} from '@affine/auth';
import { app, safeStorage } from 'electron';

import { logger } from '../logger';
import { authFetch } from './transport';

const FILEPATH = path.join(app.getPath('userData'), 'auth-sessions.json');
const LOCAL_FILEPATH = path.join(
  app.getPath('userData'),
  'auth-sessions.local-v1.json'
);
const LOCAL_KEY_FILEPATH = path.join(
  app.getPath('userData'),
  'auth-session-local-key'
);
const INSTALLATION_FILEPATH = path.join(
  app.getPath('userData'),
  'installation-id'
);
const brokers = new Map<string, AuthTokenBroker>();
const memoryStore = new Map<string, AuthTokenPair>();
let installationId: Promise<string> | undefined;
const AUTH_REQUEST_TIMEOUT = 10_000;
const LOCAL_AUTH_RECORD_PREFIX = 'local-v1:';
const LOCAL_AUTH_TOMBSTONE = 'local-cleared-v1';
const LOCAL_AUTH_KEY_FIELD = '__affine_local_auth_key_v1__';
const LOCAL_AUTH_IV_BYTES = 12;
const LOCAL_AUTH_TAG_BYTES = 16;
const STARTUP_AUTH_STORE_MAX_BYTES = 2 * 1024 * 1024;
const STARTUP_AUTH_STORE_TIMEOUT = 2000;
let signatureIndependentStorageEnabled =
  process.platform === 'darwin' &&
  ['1', 'true'].includes(
    process.env.AFFINE_LOCAL_AUTH_STORAGE?.trim().toLowerCase() ?? ''
  );

// This flag is consumed by the main process only. Do not copy it into renderer
// or utility-process environments.
delete process.env.AFFINE_LOCAL_AUTH_STORAGE;

function secureStorageAvailable() {
  return (
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' ||
      safeStorage.getSelectedStorageBackend() !== 'basic_text')
  );
}

export function normalizeEndpoint(endpoint: string) {
  return new URL(endpoint).origin;
}

async function readBoundedAuthStore(
  filePath: string,
  description: string
): Promise<Record<string, string>> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const read = async () => {
    const stats = await fs.stat(filePath);
    if (stats.size > STARTUP_AUTH_STORE_MAX_BYTES) {
      throw new Error(`${description} exceeds the size limit.`);
    }
    const raw = await fs.readFile(filePath, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > STARTUP_AUTH_STORE_MAX_BYTES) {
      throw new Error(`${description} exceeds the size limit.`);
    }
    const value: unknown = JSON.parse(raw);
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.values(value).some(item => typeof item !== 'string')
    ) {
      throw new Error(`Invalid ${description}.`);
    }
    return value as Record<string, string>;
  };

  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`${description} read timed out.`)),
          STARTUP_AUTH_STORE_TIMEOUT
        );
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function createEncryptedSessionStore(filePath: string, description: string) {
  const temporaryFilePath = `${filePath}.tmp`;
  let mutation = Promise.resolve();

  async function readFile(): Promise<Record<string, string>> {
    try {
      return await readBoundedAuthStore(filePath, description);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      logger.error(`failed to read ${description}`, error);
      throw error;
    }
  }

  type TransactionResult<T> = { result: T; changed: boolean };

  async function transact<T>(
    transaction: (
      store: Record<string, string>
    ) => TransactionResult<T> | Promise<TransactionResult<T>>
  ) {
    const operation = mutation.then(async () => {
      const store = await readFile();
      const { result, changed } = await transaction(store);
      if (!changed) return result;
      await fs.writeFile(temporaryFilePath, JSON.stringify(store), {
        mode: 0o600,
      });
      const temporaryFile = await fs.open(temporaryFilePath, 'r');
      try {
        await temporaryFile.sync();
      } finally {
        await temporaryFile.close();
      }
      await fs.rename(temporaryFilePath, filePath);
      // File data is synced before the atomic rename. Syncing the containing
      // directory closes the remaining power-loss window on platforms that
      // support directory fsync. The rename is already committed if a platform
      // rejects opening directories, so this final durability step is best
      // effort rather than turning a successful commit into an error.
      try {
        const directory = await fs.open(path.dirname(filePath), 'r');
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      } catch (error) {
        logger.error(`failed to sync ${description} directory`, error);
      }
      return result;
    });
    mutation = operation.then(
      () => undefined,
      () => undefined
    );
    return await operation;
  }

  async function read() {
    return await transact(store => ({ result: store, changed: false }));
  }

  async function mutate(
    mutator: (store: Record<string, string>) => void | Promise<void>
  ) {
    return await transact(async store => {
      await mutator(store);
      return { result: undefined, changed: true };
    });
  }

  return { read, mutate, transact };
}

// Keep the upstream file exclusively in safeStorage's format. Older AFFiNE
// builds read this file directly and delete records they cannot decrypt.
const safeSessionStore = createEncryptedSessionStore(
  FILEPATH,
  'auth session store'
);
// The signature-independent authority deliberately lives in a different file
// so an older build can neither interpret nor delete it. Local mode also avoids
// writing a safeStorage compatibility mirror: on ad-hoc macOS builds even a
// detached safeStorage call can synchronously block the Electron main thread on
// a Keychain authorization prompt after every new signature.
// Running an older build and this build against the same userData directory is
// intentionally unsupported: an old explicit sign-out cannot be distinguished
// from an old reader merely deleting a now-unreadable safeStorage mirror. The
// final desktop installation must replace, rather than alternate with, old apps.
const localSessionStore = createEncryptedSessionStore(
  LOCAL_FILEPATH,
  'local auth recovery store'
);

function encryptWithSafeStorage(pair: AuthTokenPair) {
  return safeStorage.encryptString(JSON.stringify(pair)).toString('base64');
}

function decryptWithSafeStorage(value: string): AuthTokenPair | null {
  try {
    const pair: unknown = JSON.parse(
      safeStorage.decryptString(Buffer.from(value, 'base64'))
    );
    if (!isAuthTokenPair(pair)) throw new Error('Invalid auth token pair.');
    return pair;
  } catch (error) {
    logger.error('failed to decrypt auth session', error);
    return null;
  }
}

type LocalAuthStorageErrorKind =
  | 'invalid-record'
  | 'key-invalid'
  | 'key-missing'
  | 'key-unavailable';

class LocalAuthStorageError extends Error {
  constructor(
    readonly kind: LocalAuthStorageErrorKind,
    message: string,
    readonly originalError?: unknown
  ) {
    super(message);
  }
}

function parseLocalKey(value: Buffer | string) {
  const encoded = value.toString().trim();
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new LocalAuthStorageError('key-invalid', 'Invalid local auth key.');
  }
  return key;
}

async function readLegacyLocalKey() {
  try {
    return parseLocalKey(await fs.readFile(LOCAL_KEY_FILEPATH));
  } catch (error) {
    if (error instanceof LocalAuthStorageError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new LocalAuthStorageError(
        'key-missing',
        'Local auth key is missing.',
        error
      );
    }
    throw new LocalAuthStorageError(
      'key-unavailable',
      'Local auth key is unavailable.',
      error
    );
  }
}

async function resolveLocalKey(store: Record<string, string>) {
  const embedded = store[LOCAL_AUTH_KEY_FIELD];
  if (embedded !== undefined) {
    return { key: parseLocalKey(embedded), migrated: false };
  }

  // Builds before the atomic-store format kept this key in a sibling file.
  // Import it into the same atomic JSON transaction as the records. Keeping
  // key and ciphertext in one rename removes every cross-file crash window;
  // both files had the same owner-only trust boundary already.
  const key = await readLegacyLocalKey();
  store[LOCAL_AUTH_KEY_FIELD] = key.toString('base64');
  return { key, migrated: true };
}

function encryptWithKey(pair: AuthTokenPair, key: Buffer) {
  const iv = randomBytes(LOCAL_AUTH_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(pair), 'utf8'),
    cipher.final(),
  ]);
  return `${LOCAL_AUTH_RECORD_PREFIX}${Buffer.concat([
    iv,
    cipher.getAuthTag(),
    encrypted,
  ]).toString('base64')}`;
}

function decryptWithKey(value: string, key: Buffer): AuthTokenPair {
  try {
    const encoded = value.slice(LOCAL_AUTH_RECORD_PREFIX.length);
    const payload = Buffer.from(encoded, 'base64');
    if (payload.toString('base64') !== encoded) {
      throw new Error('Invalid local auth record encoding.');
    }
    if (payload.length <= LOCAL_AUTH_IV_BYTES + LOCAL_AUTH_TAG_BYTES) {
      throw new Error('Invalid local auth record.');
    }
    const iv = payload.subarray(0, LOCAL_AUTH_IV_BYTES);
    const tag = payload.subarray(
      LOCAL_AUTH_IV_BYTES,
      LOCAL_AUTH_IV_BYTES + LOCAL_AUTH_TAG_BYTES
    );
    const encrypted = payload.subarray(
      LOCAL_AUTH_IV_BYTES + LOCAL_AUTH_TAG_BYTES
    );
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const pair: unknown = JSON.parse(
      Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
        'utf8'
      )
    );
    if (!isAuthTokenPair(pair)) throw new Error('Invalid auth token pair.');
    return pair;
  } catch (error) {
    if (
      error instanceof LocalAuthStorageError &&
      error.kind.startsWith('key-')
    ) {
      logger.error('local auth recovery key is unavailable', error);
      throw error;
    }
    const storageError = new LocalAuthStorageError(
      'invalid-record',
      'Invalid local auth recovery record.',
      error
    );
    logger.error('failed to decrypt signature-independent auth session', error);
    throw storageError;
  }
}

function persistentStorageAvailable() {
  return signatureIndependentStorageEnabled || secureStorageAvailable();
}

function hasConflictingActiveLocalRecord(
  store: Record<string, string>,
  endpoint: string
) {
  return Object.entries(store).some(
    ([recordEndpoint, value]) =>
      recordEndpoint !== endpoint &&
      recordEndpoint !== LOCAL_AUTH_KEY_FIELD &&
      value.startsWith(LOCAL_AUTH_RECORD_PREFIX)
  );
}

async function saveLocalRecovery(endpoint: string, pair: AuthTokenPair) {
  await localSessionStore.transact(async store => {
    let key: Buffer;
    try {
      ({ key } = await resolveLocalKey(store));
    } catch (error) {
      if (
        !(error instanceof LocalAuthStorageError) ||
        (error.kind !== 'key-missing' && error.kind !== 'key-invalid') ||
        hasConflictingActiveLocalRecord(store, endpoint)
      ) {
        throw error;
      }
      key = randomBytes(32);
      store[LOCAL_AUTH_KEY_FIELD] = key.toString('base64');
    }

    store[endpoint] = encryptWithKey(pair, key);
    return { result: undefined, changed: true };
  });
}

async function saveSafeStorageMirror(endpoint: string, pair: AuthTokenPair) {
  if (!secureStorageAvailable()) return;
  const encrypted = encryptWithSafeStorage(pair);
  await safeSessionStore.mutate(store => {
    store[endpoint] = encrypted;
  });
}

function runSafeStoreOperationBestEffort(
  description: string,
  operation: () => Promise<void>
) {
  // The authoritative commit has already completed before this is scheduled.
  // Attaching the rejection handler here prevents a detached filesystem
  // cleanup failure from becoming unhandled.
  void Promise.resolve()
    .then(operation)
    .catch(error => {
      logger.error(description, error);
    });
}

function clearSafeStorageMirrorBestEffort(endpoint: string) {
  runSafeStoreOperationBestEffort(
    'failed to clear safeStorage auth session mirror',
    () =>
      safeSessionStore.mutate(store => {
        delete store[endpoint];
      })
  );
}

async function writeLocalTombstone(endpoint: string) {
  await localSessionStore.mutate(store => {
    store[endpoint] = LOCAL_AUTH_TOMBSTONE;
  });
}

async function removeLocalRecord(endpoint: string) {
  await localSessionStore.mutate(store => {
    delete store[endpoint];
  });
}

async function migrateInlineLocalRecord(endpoint: string, encrypted: string) {
  // Versions that predate the split store wrote local-v1 into
  // auth-sessions.json. Import its legacy key and ciphertext in one transaction
  // so cleaning the compatibility store can never lose the recovery record.
  const pair = await localSessionStore.transact(async store => {
    const current = store[endpoint];
    if (current === LOCAL_AUTH_TOMBSTONE) {
      return { result: null, changed: false };
    }
    if (
      current !== undefined &&
      !current.startsWith(LOCAL_AUTH_RECORD_PREFIX)
    ) {
      throw new LocalAuthStorageError(
        'invalid-record',
        'Invalid local auth recovery record.'
      );
    }

    const { key, migrated } = await resolveLocalKey(store);
    const authoritative = current ?? encrypted;
    const recovered = decryptWithKey(authoritative, key);
    if (current === undefined) store[endpoint] = encrypted;
    return {
      result: recovered,
      changed: migrated || current === undefined,
    };
  });

  if (!pair) return null;
  // Keep the legacy filesystem record inert. Local authority now wins before
  // this compatibility store is read, and avoiding detached cleanup means a
  // stalled filesystem operation can never monopolize the safe-store queue or
  // block unrelated auth endpoints.
  return pair;
}

async function clearPersistedSession(endpoint: string) {
  // This tombstone is the only clear commit point. It intentionally survives
  // restarts and is replaced only by an explicit save. Once it is committed,
  // any stale or undeletable safeStorage mirror is ignored.
  await writeLocalTombstone(endpoint);
  // Local mode must never enter safeStorage after committing its own
  // authority. Besides being redundant, safeStorage can block the macOS main
  // thread while Keychain evaluates a freshly ad-hoc-signed executable.
  if (!signatureIndependentStorageEnabled) {
    clearSafeStorageMirrorBestEffort(endpoint);
  }
}

type LocalRecord =
  | { kind: 'missing' }
  | {
      kind: 'active';
      encrypted: string;
      pair?: AuthTokenPair;
      error?: LocalAuthStorageError;
    }
  | { kind: 'tombstone' }
  | { kind: 'invalid'; value: string };

async function readLocalRecord(endpoint: string): Promise<LocalRecord> {
  return await localSessionStore.transact(async store => {
    if (!Object.hasOwn(store, endpoint)) {
      return { result: { kind: 'missing' } as LocalRecord, changed: false };
    }
    const value = store[endpoint];
    if (value === LOCAL_AUTH_TOMBSTONE) {
      return { result: { kind: 'tombstone' } as LocalRecord, changed: false };
    }
    if (!value.startsWith(LOCAL_AUTH_RECORD_PREFIX)) {
      return {
        result: { kind: 'invalid', value } as LocalRecord,
        changed: false,
      };
    }

    try {
      const { key, migrated } = await resolveLocalKey(store);
      let pair: AuthTokenPair;
      try {
        pair = decryptWithKey(value, key);
      } catch (error) {
        if (!(error instanceof LocalAuthStorageError)) throw error;
        return {
          result: {
            kind: 'active',
            encrypted: value,
            error,
          } as LocalRecord,
          // Do not publish migrated key metadata until it has actually
          // authenticated the legacy ciphertext.
          changed: false,
        };
      }
      return {
        result: { kind: 'active', encrypted: value, pair } as LocalRecord,
        changed: migrated,
      };
    } catch (error) {
      if (!(error instanceof LocalAuthStorageError)) throw error;
      return {
        result: {
          kind: 'active',
          encrypted: value,
          error,
        } as LocalRecord,
        changed: false,
      };
    }
  });
}

function decryptLocalRecord(record: Extract<LocalRecord, { kind: 'active' }>) {
  if (record.error) throw record.error;
  if (!record.pair) {
    throw new LocalAuthStorageError(
      'key-unavailable',
      'Local auth key is unavailable.'
    );
  }
  return record.pair;
}

type RecoverableLocalEndpointFailure =
  | 'establishable'
  | 'replaceable'
  | 'clear-only'
  | null;

async function inspectRecoverableLocalEndpointFailure(
  endpoint: string
): Promise<RecoverableLocalEndpointFailure> {
  if (!signatureIndependentStorageEnabled) return null;
  const record = await readLocalRecord(endpoint);
  if (record.kind === 'missing' || record.kind === 'tombstone') {
    // A missing local authority may still have a legacy safeStorage record.
    // Local mode deliberately does not decrypt that record, but an explicit,
    // validated login must be able to establish the new authority even when the
    // legacy file is corrupt or unreadable.
    return 'establishable';
  }
  if (record.kind === 'invalid') return 'replaceable';
  try {
    decryptLocalRecord(record);
    return null;
  } catch (error) {
    if (!(error instanceof LocalAuthStorageError)) return null;
    // A new, already-validated login can deliberately replace its own bad
    // ciphertext or rebuild a missing/malformed key. The save path separately
    // refuses a key rotation while another endpoint remains active. Ordinary
    // key I/O failures may be transient, so only an explicit clear may discard
    // the endpoint in that case.
    return error.kind === 'invalid-record' ||
      error.kind === 'key-missing' ||
      error.kind === 'key-invalid'
      ? 'replaceable'
      : 'clear-only';
  }
}

async function validateReplacementResponse(response: AuthTokenResponse) {
  // AuthTokenBroker intentionally initializes storage before validating a set
  // response. Use an isolated in-memory broker to retain its exact validation
  // semantics before replacing an unreadable endpoint record.
  let validatedPair: AuthTokenPair | undefined;
  const validator = new AuthTokenBroker(
    {
      load: async () => null,
      save: async pair => {
        validatedPair = pair;
      },
      clear: async () => {},
    },
    {
      refresh: async () => {
        throw new Error('Unexpected replacement-response refresh.');
      },
    }
  );
  await validator.set(response);
  if (!validatedPair) {
    throw new Error('Validated auth response did not produce a token pair.');
  }
  return validatedPair;
}

async function prepareRecoverableLocalEndpoint(
  endpoint: string,
  intent: 'replace' | 'clear',
  originalError: unknown,
  response?: AuthTokenResponse
) {
  let failure: RecoverableLocalEndpointFailure;
  try {
    failure = await inspectRecoverableLocalEndpointFailure(endpoint);
  } catch {
    // Whole-store JSON/schema/read failures remain strict. Never turn them into
    // an empty store or overwrite bytes merely because one broker operation
    // failed to initialize.
    throw originalError;
  }
  const canReplace = failure === 'replaceable' || failure === 'establishable';
  const canClear =
    failure === 'replaceable' ||
    failure === 'clear-only' ||
    failure === 'establishable';
  if (!failure || (intent === 'replace' ? !canReplace : !canClear)) {
    throw originalError;
  }
  if (intent === 'replace') {
    if (!response) throw originalError;
    const pair = await validateReplacementResponse(response);
    try {
      // Publish the validated replacement atomically over only this endpoint.
      // The broker can then retry initialization without an intermediate
      // signed-out state or a crash window between tombstone and replacement.
      await saveLocalRecovery(endpoint, pair);
    } catch {
      throw originalError;
    }
  } else {
    try {
      // AuthTokenBroker gates clear/revoke behind initialize(). A tombstone lets
      // the same broker retry without weakening ordinary load behavior.
      await writeLocalTombstone(endpoint);
    } catch {
      throw originalError;
    }
  }
}

function storage(endpoint: string) {
  return {
    async load() {
      const localRecord = await readLocalRecord(endpoint);
      // Tombstones are honored in both modes. This makes disabling and later
      // re-enabling local recovery monotonic instead of reviving an older copy.
      if (localRecord.kind === 'tombstone') return null;

      if (!persistentStorageAvailable()) {
        return memoryStore.get(endpoint) ?? null;
      }

      if (signatureIndependentStorageEnabled) {
        if (localRecord.kind === 'invalid') {
          throw new LocalAuthStorageError(
            'invalid-record',
            'Invalid local auth recovery record.'
          );
        }
        if (localRecord.kind === 'active') {
          // Local recovery is the sole authority in this mode. Never consult a
          // safeStorage value when this endpoint already has a local record.
          return decryptLocalRecord(localRecord);
        }
      }

      const encrypted = (await safeSessionStore.read())[endpoint];
      if (!encrypted) return null;
      if (encrypted.startsWith(LOCAL_AUTH_RECORD_PREFIX)) {
        return signatureIndependentStorageEnabled
          ? await migrateInlineLocalRecord(endpoint, encrypted)
          : null;
      }
      // In signature-independent mode, ordinary safeStorage ciphertext is an
      // inert legacy record. Attempting to inspect it would synchronously enter
      // the macOS Keychain under the new ad-hoc signature and can freeze the
      // main thread. A validated explicit login establishes local authority.
      if (signatureIndependentStorageEnabled) return null;
      if (!secureStorageAvailable()) return null;
      const pair = decryptWithSafeStorage(encrypted);
      // Decryption failure is non-destructive. In particular, a record created
      // by another ad-hoc signature may become readable again in that build.
      return pair;
    },
    async save(pair: AuthTokenPair) {
      if (!persistentStorageAvailable()) {
        await clearPersistedSession(endpoint);
        memoryStore.set(endpoint, pair);
        return;
      }

      if (signatureIndependentStorageEnabled) {
        // The local copy is the sole source of truth across ad-hoc re-signing.
        // Do not mirror it through safeStorage: that synchronous native API can
        // open a Keychain prompt and freeze the main process after a rebuild.
        await saveLocalRecovery(endpoint, pair);
      } else {
        // Invalidate a previous local authority before publishing a safeStorage
        // pair. If this process crashes mid-transition, a tombstone may make the
        // session temporarily unavailable, but it can never roll back to stale
        // credentials when local mode is enabled again.
        await writeLocalTombstone(endpoint);
        await saveSafeStorageMirror(endpoint, pair);
        await removeLocalRecord(endpoint);
      }
      memoryStore.delete(endpoint);
    },
    async clear() {
      memoryStore.delete(endpoint);
      await clearPersistedSession(endpoint);
    },
  };
}

async function refresh(endpoint: string, refreshToken: string) {
  let response: Response;
  try {
    response = await authFetch(
      new URL('/api/auth/session/refresh', endpoint).toString(),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-affine-client-kind': 'native',
          'x-affine-version': BUILD_CONFIG.appVersion,
        },
        body: JSON.stringify({ refreshToken }),
        signal: AbortSignal.timeout(AUTH_REQUEST_TIMEOUT),
      }
    );
  } catch (error) {
    logger.error('Auth session refresh request failed.', {
      endpoint: normalizeEndpoint(endpoint),
      errorType: error instanceof Error ? error.name : typeof error,
    });
    throw new AuthSessionError('NETWORK_ERROR', true);
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const responseCode =
      typeof body === 'object' &&
      body &&
      'code' in body &&
      typeof body.code === 'string'
        ? body.code
        : response.status === 403
          ? 'FORBIDDEN'
          : response.status === 429
            ? 'TOO_MANY_REQUESTS'
            : 'AUTH_SESSION_TEMPORARILY_UNAVAILABLE';
    const classified = classifyAuthError({ code: responseCode });
    logger.error('Auth session refresh was rejected.', {
      endpoint: normalizeEndpoint(endpoint),
      status: response.status,
      code: classified.code,
      requestId: response.headers.get('x-request-id') ?? undefined,
      retryAfter: response.headers.get('retry-after') ?? undefined,
    });
    throw classified;
  }
  return body as AuthTokenResponse;
}

export function getAuthSessionBroker(endpoint: string) {
  const normalized = normalizeEndpoint(endpoint);
  let broker = brokers.get(normalized);
  if (!broker) {
    broker = new AuthTokenBroker(storage(normalized), {
      refresh: (token: string) => refresh(normalized, token),
    });
    brokers.set(normalized, broker);
  }
  return broker;
}

/**
 * Mark an endpoint as eligible for main-process bearer injection before the
 * renderer makes its first request. Broker construction is lazy with respect
 * to storage: the token is loaded only if a request actually needs it.
 *
 * Without this startup registration, `isManagedAuthEndpoint` cannot
 * distinguish the built-in AFFiNE server from an arbitrary third-party origin
 * until some later IPC call happens to create the broker. The initial
 * `/api/auth/session` request would therefore be sent without the persisted
 * bearer and the renderer would incorrectly enter the signed-out screen.
 */
export function registerManagedAuthEndpoint(endpoint: string) {
  const parsed = new URL(normalizeEndpoint(endpoint));
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  getAuthSessionBroker(parsed.origin);
  return true;
}

type StartupAuthStoreRead = {
  ok: boolean;
  records: Record<string, string>;
};

async function readAuthStoreForStartup(
  filePath: string,
  description: string
): Promise<StartupAuthStoreRead> {
  try {
    return {
      ok: true,
      records: await readBoundedAuthStore(filePath, description),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, records: {} };
    }
    // Never log store bytes. A failed local authority also suppresses safe
    // fallback below, matching ordinary broker load's fail-closed behavior.
    logger.error(`failed to inspect ${description} during startup`, error);
    return { ok: false, records: {} };
  }
}

/**
 * Restore the exact origins that already own a persisted native session before
 * renderer startup. This covers custom/self-hosted servers as well as the
 * built-in server without treating every arbitrary URL as credential-eligible.
 * Authority precedence exactly matches storage().load: tombstones always win;
 * local-v1 records are authoritative only in signature-independent mode; and
 * an unreadable local store never revives an older safeStorage mirror.
 */
export async function registerPersistedManagedAuthEndpoints() {
  const [localRead, safeRead] = await Promise.all([
    readAuthStoreForStartup(LOCAL_FILEPATH, 'local auth recovery store'),
    readAuthStoreForStartup(FILEPATH, 'auth session store'),
  ]);
  if (!localRead.ok) return 0;
  const localRecords = localRead.records;
  const safeRecords = safeRead.ok ? safeRead.records : {};

  const normalizeStoredEndpoint = (endpoint: string) => {
    try {
      const parsed = new URL(normalizeEndpoint(endpoint));
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
        ? parsed.origin
        : undefined;
    } catch {
      return undefined;
    }
  };
  const localAuthority = new Map<string, 'active' | 'tombstone' | 'invalid'>();
  for (const [endpoint, value] of Object.entries(localRecords)) {
    if (endpoint === LOCAL_AUTH_KEY_FIELD) continue;
    const normalized = normalizeStoredEndpoint(endpoint);
    if (!normalized) continue;
    const state =
      value === LOCAL_AUTH_TOMBSTONE
        ? 'tombstone'
        : value.startsWith(LOCAL_AUTH_RECORD_PREFIX)
          ? 'active'
          : 'invalid';
    const existing = localAuthority.get(normalized);
    if (
      existing === undefined ||
      state === 'tombstone' ||
      (state === 'invalid' && existing === 'active')
    ) {
      localAuthority.set(normalized, state);
    }
  }

  const endpoints = new Set<string>();
  if (signatureIndependentStorageEnabled) {
    for (const [endpoint, state] of localAuthority) {
      if (state === 'active') endpoints.add(endpoint);
    }
  }
  for (const [endpoint, value] of Object.entries(safeRecords)) {
    const normalized = normalizeStoredEndpoint(endpoint);
    if (!normalized) continue;
    const localState = localAuthority.get(normalized);
    if (
      localState === 'tombstone' ||
      (signatureIndependentStorageEnabled && localState !== undefined) ||
      (signatureIndependentStorageEnabled &&
        !value.startsWith(LOCAL_AUTH_RECORD_PREFIX))
    ) {
      continue;
    }
    endpoints.add(normalized);
  }
  for (const endpoint of endpoints) registerManagedAuthEndpoint(endpoint);
  return endpoints.size;
}

export async function initializeAuthSessions() {
  await registerPersistedManagedAuthEndpoints();
}

export function isManagedAuthEndpoint(url: string) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    return brokers.has(parsed.origin);
  } catch {
    return false;
  }
}

export async function setAuthSession(
  endpoint: string,
  response: AuthTokenResponse
) {
  const normalized = normalizeEndpoint(endpoint);
  const broker = getAuthSessionBroker(normalized);
  try {
    await broker.set(response);
  } catch (error) {
    await prepareRecoverableLocalEndpoint(
      normalized,
      'replace',
      error,
      response
    );
    await broker.set(response);
  }
  return { persistent: persistentStorageAvailable() };
}

function resetAuthSessionTestState() {
  brokers.clear();
  memoryStore.clear();
}

export const authSessionTestUtils = {
  reset: resetAuthSessionTestState,
  setSignatureIndependentStorageEnabled(value: boolean) {
    signatureIndependentStorageEnabled = value;
    resetAuthSessionTestState();
  },
};

export function getInstallationId() {
  if (installationId) return installationId;
  const pending = fs
    .readFile(INSTALLATION_FILEPATH, 'utf8')
    .then(value => {
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          value
        )
      ) {
        throw new Error('Invalid installation id');
      }
      return value;
    })
    .catch(async () => {
      const value = randomUUID();
      await fs.writeFile(INSTALLATION_FILEPATH, value, { mode: 0o600 });
      return value;
    });
  installationId = pending;
  void pending.catch(() => {
    if (installationId === pending) installationId = undefined;
  });
  return pending;
}

export async function revokeAuthSession(endpoint: string) {
  const normalized = normalizeEndpoint(endpoint);
  const broker = getAuthSessionBroker(normalized);
  const revoke = async (refreshToken: string) => {
    const response = await authFetch(
      new URL('/api/auth/session/revoke', normalized).toString(),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-affine-client-kind': 'native',
          'x-affine-version': BUILD_CONFIG.appVersion,
        },
        body: JSON.stringify({ refreshToken }),
        signal: AbortSignal.timeout(AUTH_REQUEST_TIMEOUT),
      }
    );
    if (!response.ok) throw new Error('Failed to revoke auth session');
  };
  try {
    await broker.revoke('sign-out', revoke);
  } catch (error) {
    await prepareRecoverableLocalEndpoint(normalized, 'clear', error);
    await broker.revoke('sign-out', revoke);
  }
}

export async function clearAuthSession(endpoint: string, reason: string) {
  const normalized = normalizeEndpoint(endpoint);
  const broker = getAuthSessionBroker(normalized);
  try {
    await broker.clear(reason);
  } catch (error) {
    await prepareRecoverableLocalEndpoint(normalized, 'clear', error);
    await broker.clear(reason);
  }
}

export async function getValidAccessToken(
  endpoint: string,
  minValidity = 60_000
) {
  try {
    return await getAuthSessionBroker(endpoint).getValidAccessToken(
      minValidity
    );
  } catch (error) {
    const classified = classifyAuthError(error);
    if (classified.code === 'AUTH_SESSION_EMPTY' || !classified.transient) {
      return null;
    }
    throw classified;
  }
}

/** Preserves safe auth failure codes for native realtime synchronization. */
export async function getValidAccessTokenForSocket(
  endpoint: string,
  minValidity = 60_000
): Promise<{ token: string | null } | { error: string }> {
  try {
    return {
      token:
        await getAuthSessionBroker(endpoint).getValidAccessToken(minValidity),
    };
  } catch (error) {
    const classified = classifyAuthError(error);
    return classified.code === 'AUTH_SESSION_EMPTY'
      ? { token: null }
      : { error: classified.code };
  }
}

export async function getAccessTokenForUrl(url: string, minValidity = 60_000) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    return await getValidAccessToken(parsed.origin, minValidity);
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

export async function refreshAccessTokenForUrl(url: string) {
  const parsed = new URL(url);
  if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
  if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
  return (
    await getAuthSessionBroker(parsed.origin).refresh('access-token-expired')
  ).accessToken;
}

async function authorizedRequest(
  request: Request,
  targetUrl: string,
  accessToken?: string
) {
  const cloned = request.clone();
  const headers = new Headers(cloned.headers);
  headers.delete('Authorization');
  const token = accessToken ?? (await getAccessTokenForUrl(targetUrl));
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return new Request(targetUrl, {
    body:
      cloned.method === 'GET' || cloned.method === 'HEAD'
        ? undefined
        : cloned.body,
    headers,
    method: cloned.method,
    redirect: cloned.redirect,
    signal: cloned.signal,
    duplex: 'half',
  });
}

export async function executeAuthSessionRequest(
  request: Request,
  targetUrl: string,
  execute: (request: Request) => Promise<Response>
) {
  const retry = request.clone();
  const response = await execute(await authorizedRequest(request, targetUrl));
  if (response.status !== 401) return response;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { code?: string } | null;
  if (body?.code !== 'ACCESS_TOKEN_EXPIRED') return response;
  const token = await refreshAccessTokenForUrl(targetUrl);
  return await execute(await authorizedRequest(retry, targetUrl, token));
}
