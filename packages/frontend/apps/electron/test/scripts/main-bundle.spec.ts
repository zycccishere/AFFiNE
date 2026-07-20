import path from 'node:path';

import type { Message } from 'esbuild';
import { build } from 'esbuild';
import { describe, expect, test } from 'vitest';

import {
  assertNoEmptyImportMetaInElectronSource,
  config,
  electronDir,
} from '../../scripts/common.ts';

describe('Electron main-process bundle', () => {
  test('bundles delayed startup imports instead of leaving relative requires', async () => {
    const result = await build({
      ...config(),
      logLevel: 'silent',
      sourcemap: false,
      write: false,
    });
    const mainBundle = result.outputFiles?.find(
      output => path.basename(output.path) === 'main.js'
    );

    expect(mainBundle).toBeDefined();
    expect(mainBundle?.text).not.toContain('createRequire');
    expect(mainBundle?.text).not.toMatch(
      /require\d*\(["']\.\/(?:config|local-ai\/config|index)["']\)/
    );
    expect(mainBundle?.text).toContain('requestSingleInstanceLock');
    expect(() =>
      assertNoEmptyImportMetaInElectronSource(result.warnings)
    ).not.toThrow();
  });

  test('rejects import.meta warnings from Electron source only', () => {
    const warning = (file: string) =>
      ({
        id: 'empty-import-meta',
        location: { file },
      }) as Message;

    expect(() =>
      assertNoEmptyImportMetaInElectronSource([
        warning(path.join(electronDir, 'src/main/bootstrap.ts')),
      ])
    ).toThrow('Electron CommonJS source must not use import.meta');
    expect(() =>
      assertNoEmptyImportMetaInElectronSource([
        warning(path.join(electronDir, 'node_modules/example/index.js')),
      ])
    ).not.toThrow();
  });
});
