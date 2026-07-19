import fs from 'node:fs';
import { parseEnv } from 'node:util';

export const LOCAL_ENV_FILENAME = 'env.sh';

export const LOCAL_ENV_KEYS = [
  'AFFINE_CUSTOM_AI_ENABLED',
  'AFFINE_CUSTOM_AI_BASE_URL',
  'AFFINE_CUSTOM_AI_API_KEY',
  'AFFINE_CUSTOM_AI_MODEL',
  'AFFINE_CUSTOM_AI_REASONING_EFFORT',
  'AFFINE_LOCAL_AUTH_STORAGE',
] as const;

export type LocalEnvKey = (typeof LOCAL_ENV_KEYS)[number];

const LOCAL_ENV_KEY_SET = new Set<string>(LOCAL_ENV_KEYS);
const MAX_LOCAL_ENV_BYTES = 64 * 1024;

function hasControlCharacter(value: string) {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint < 0x20 || codePoint === 0x7f)) {
      return true;
    }
  }
  return false;
}

export type LocalEnvLoadResult = {
  found: boolean;
  loaded: number;
  skippedExisting: number;
  ignored: number;
};

export type LocalEnvErrorCode =
  | 'not-a-file'
  | 'wrong-owner'
  | 'insecure-permissions'
  | 'file-too-large'
  | 'invalid-content'
  | 'read-failed';

export class LocalEnvError extends Error {
  readonly code: LocalEnvErrorCode;

  constructor(code: LocalEnvErrorCode) {
    super(`Unable to load the local environment file (${code}).`);
    this.name = 'LocalEnvError';
    this.code = code;
  }
}

function assertSafeFile(stat: fs.Stats) {
  if (!stat.isFile()) {
    throw new LocalEnvError('not-a-file');
  }

  if (stat.size > MAX_LOCAL_ENV_BYTES) {
    throw new LocalEnvError('file-too-large');
  }

  if (process.platform === 'win32') {
    return;
  }

  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    throw new LocalEnvError('wrong-owner');
  }

  // Secrets must not be readable or writable by group/other users.
  if ((stat.mode & 0o077) !== 0) {
    throw new LocalEnvError('insecure-permissions');
  }
}

function readLocalEnvFile(filePath: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw new LocalEnvError('read-failed');
  }

  try {
    assertSafeFile(fs.fstatSync(fd));
    return fs.readFileSync(fd, 'utf8');
  } catch (error) {
    if (error instanceof LocalEnvError) {
      throw error;
    }
    throw new LocalEnvError('read-failed');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Load the allowlisted local settings from a dotenv-compatible `env.sh`.
 *
 * The file is parsed as data and is never sourced or executed. Existing
 * environment variables win over values in the file, which keeps explicit
 * launch-time configuration authoritative.
 */
export function loadLocalEnv(
  filePath: string,
  target: NodeJS.ProcessEnv = process.env
): LocalEnvLoadResult {
  const source = readLocalEnvFile(filePath);
  if (source === null) {
    return { found: false, loaded: 0, skippedExisting: 0, ignored: 0 };
  }

  let parsed: ReturnType<typeof parseEnv>;
  try {
    parsed = parseEnv(source);
  } catch {
    throw new LocalEnvError('invalid-content');
  }

  let loaded = 0;
  let skippedExisting = 0;
  let ignored = 0;
  const allowedEntries: [LocalEnvKey, string][] = [];

  for (const [key, value] of Object.entries(parsed)) {
    if (!LOCAL_ENV_KEY_SET.has(key)) {
      ignored++;
      continue;
    }

    if (value === undefined || hasControlCharacter(value)) {
      throw new LocalEnvError('invalid-content');
    }

    allowedEntries.push([key as LocalEnvKey, value]);
  }

  // Validate the complete file before mutating the target. A malformed value
  // therefore cannot leave a partially applied configuration behind.
  for (const [key, value] of allowedEntries) {
    if (target[key] !== undefined) {
      skippedExisting++;
      continue;
    }

    target[key] = value;
    loaded++;
  }

  return { found: true, loaded, skippedExisting, ignored };
}
