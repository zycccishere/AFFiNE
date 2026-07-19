import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { LocalEnvError } from '../../src/main/local-env';
import { loadLocalEnv } from '../../src/main/local-env';

let tmpDir = '';
let envFile = '';

async function writeEnv(source: string, mode = 0o600) {
  await fs.writeFile(envFile, source, { mode });
  await fs.chmod(envFile, mode);
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'affine-local-env-'));
  envFile = path.join(tmpDir, 'env.sh');
});

afterEach(async () => {
  if (tmpDir) {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
  tmpDir = '';
  envFile = '';
});

describe('local environment loader', () => {
  test('treats a missing file as optional', () => {
    const target: NodeJS.ProcessEnv = {};

    expect(loadLocalEnv(envFile, target)).toEqual({
      found: false,
      loaded: 0,
      skippedExisting: 0,
      ignored: 0,
    });
    expect(target).toEqual({});
  });

  test('loads only allowlisted values without executing shell syntax', async () => {
    const shellMarker = path.join(tmpDir, 'must-not-exist');
    await writeEnv(`
export AFFINE_CUSTOM_AI_ENABLED=true
AFFINE_CUSTOM_AI_BASE_URL='https://gateway.example/v1'
AFFINE_CUSTOM_AI_API_KEY="test-only-key"
AFFINE_CUSTOM_AI_MODEL=model-name
AFFINE_LOCAL_AUTH_STORAGE=true
PATH=/tmp/untrusted
UNRELATED=$(touch ${shellMarker})
`);
    const target: NodeJS.ProcessEnv = {};

    expect(loadLocalEnv(envFile, target)).toEqual({
      found: true,
      loaded: 5,
      skippedExisting: 0,
      ignored: 2,
    });
    expect(target).toEqual({
      AFFINE_CUSTOM_AI_ENABLED: 'true',
      AFFINE_CUSTOM_AI_BASE_URL: 'https://gateway.example/v1',
      AFFINE_CUSTOM_AI_API_KEY: 'test-only-key',
      AFFINE_CUSTOM_AI_MODEL: 'model-name',
      AFFINE_LOCAL_AUTH_STORAGE: 'true',
    });
    await expect(fs.access(shellMarker)).rejects.toThrow();
  });

  test('does not override an explicit launch environment', async () => {
    await writeEnv(`
AFFINE_CUSTOM_AI_MODEL=file-model
AFFINE_CUSTOM_AI_ENABLED=true
`);
    const target: NodeJS.ProcessEnv = {
      AFFINE_CUSTOM_AI_MODEL: 'launch-model',
    };

    expect(loadLocalEnv(envFile, target)).toEqual({
      found: true,
      loaded: 1,
      skippedExisting: 1,
      ignored: 0,
    });
    expect(target).toEqual({
      AFFINE_CUSTOM_AI_MODEL: 'launch-model',
      AFFINE_CUSTOM_AI_ENABLED: 'true',
    });
  });

  test.runIf(process.platform !== 'win32')(
    'rejects a file readable by other users',
    async () => {
      await writeEnv('AFFINE_CUSTOM_AI_MODEL=model-name\n', 0o644);

      expect(() => loadLocalEnv(envFile, {})).toThrowError(
        expect.objectContaining<Partial<LocalEnvError>>({
          code: 'insecure-permissions',
        })
      );
    }
  );

  test('rejects control characters in allowlisted values', async () => {
    await writeEnv('AFFINE_CUSTOM_AI_MODEL="model\nname"\n');

    expect(() => loadLocalEnv(envFile, {})).toThrowError(
      expect.objectContaining<Partial<LocalEnvError>>({
        code: 'invalid-content',
      })
    );
  });

  test('rejects oversized files', async () => {
    await writeEnv(`AFFINE_CUSTOM_AI_MODEL=${'x'.repeat(64 * 1024)}\n`);

    expect(() => loadLocalEnv(envFile, {})).toThrowError(
      expect.objectContaining<Partial<LocalEnvError>>({
        code: 'file-too-large',
      })
    );
  });
});
