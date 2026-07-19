import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createPackageWithOptions } from '@electron/asar';
import { afterEach, describe, expect, test } from 'vitest';

import {
  acquireBuildLock,
  BUILD_LOCK_PATH,
  BUILD_PROVENANCE_PATH,
  ELECTRON_PRODUCER_RECEIPT_PATH,
  fingerprintDirectory,
  fingerprintFileSet,
  getSourceIdentity,
  parseBuildProvenance,
  recordProducerReceipt,
  RENDERER_ARTIFACT_ROOT,
  RENDERER_PRODUCER_RECEIPT_NAME,
  sealBuildProvenance,
  validateLiveBuild,
  validateProducerReceipts,
} from '../../scripts/build-provenance.ts';
import {
  assertCriticalBundlesEqual,
  validatePackagedApp,
} from '../../scripts/package-output-validation.ts';
import {
  shouldIgnorePackagedPath,
  shouldIncludeRendererFile,
} from '../../scripts/packaging-file-policy.ts';

const temporaryDirectories: string[] = [];
const buildProvenanceScript = fileURLToPath(
  new URL('../../scripts/build-provenance.ts', import.meta.url)
);

const createTemporaryDirectory = () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'affine-build-'));
  temporaryDirectories.push(directory);
  return directory;
};

const runGit = (repoRoot: string, args: string[]) =>
  execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });

const createFixture = () => {
  const repoRoot = createTemporaryDirectory();
  const electronRoot = path.join(repoRoot, 'electron');
  const rendererRoot = path.join(electronRoot, RENDERER_ARTIFACT_ROOT);
  fs.mkdirSync(path.join(electronRoot, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(rendererRoot, 'js'), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, '.gitignore'),
    [
      'electron/dist/',
      'electron/resources/web-static/',
      'electron/resources/build-provenance.json',
      'electron/.build-provenance.lock',
      '',
    ].join('\n')
  );
  fs.writeFileSync(path.join(repoRoot, 'source.txt'), 'source-v1');
  fs.writeFileSync(
    path.join(repoRoot, '.yarnrc.yml'),
    'nodeLinker: node-modules\nnmMode: hardlinks-local\n'
  );
  runGit(repoRoot, ['init']);
  runGit(repoRoot, ['config', 'user.email', 'fixture@example.com']);
  runGit(repoRoot, ['config', 'user.name', 'Fixture']);
  runGit(repoRoot, ['add', '.gitignore', '.yarnrc.yml', 'source.txt']);
  runGit(repoRoot, ['commit', '-m', 'fixture']);

  fs.writeFileSync(path.join(electronRoot, 'dist', 'main.js'), 'main-v1');
  fs.writeFileSync(path.join(electronRoot, 'dist', 'preload.js'), 'preload-v1');
  fs.writeFileSync(path.join(electronRoot, 'dist', 'helper.js'), 'helper-v1');
  fs.writeFileSync(
    path.join(electronRoot, 'dist', 'affine.fixture.node'),
    'native-v1'
  );
  fs.writeFileSync(path.join(rendererRoot, 'index.html'), '<main>v1</main>');
  fs.writeFileSync(path.join(rendererRoot, 'js', 'app.js'), 'renderer-v1');
  fs.writeFileSync(path.join(rendererRoot, 'js', 'app.js.map'), 'map-v1');
  fs.writeFileSync(path.join(rendererRoot, '.DS_Store'), 'junk');

  return { electronRoot, rendererRoot, repoRoot };
};

const recordAndSeal = (fixture: ReturnType<typeof createFixture>) => {
  recordProducerReceipt('renderer', {
    ...fixture,
    rendererRoot: fixture.rendererRoot,
  });
  recordProducerReceipt('electron', fixture);
  return sealBuildProvenance({
    ...fixture,
    generatedAt: '2026-07-18T00:00:00.000Z',
  });
};

const copyFile = (source: string, target: string) => {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
};

const makeAppFixture = async (
  fixture: ReturnType<typeof createFixture>,
  appName: string
) => {
  const manifest = recordAndSeal(fixture);
  const staging = path.join(fixture.repoRoot, `${appName}-staging`);
  for (const runtime of manifest.artifacts.runtime.files) {
    copyFile(
      path.join(fixture.electronRoot, runtime.path),
      path.join(staging, runtime.path)
    );
  }
  for (const relativePath of ['index.html', 'js/app.js']) {
    copyFile(
      path.join(fixture.rendererRoot, relativePath),
      path.join(staging, RENDERER_ARTIFACT_ROOT, relativePath)
    );
  }
  copyFile(
    path.join(fixture.electronRoot, BUILD_PROVENANCE_PATH),
    path.join(staging, BUILD_PROVENANCE_PATH)
  );
  for (const moduleName of ['electron-updater', 'yjs']) {
    const packageJson = path.join(
      staging,
      'node_modules',
      moduleName,
      'package.json'
    );
    fs.mkdirSync(path.dirname(packageJson), { recursive: true });
    fs.writeFileSync(packageJson, JSON.stringify({ name: moduleName }));
  }
  fs.writeFileSync(
    path.join(staging, 'package.json'),
    JSON.stringify({ name: 'fixture', main: 'dist/main.js' })
  );

  const appPath = path.join(fixture.repoRoot, `${appName}.app`);
  const resources = path.join(appPath, 'Contents', 'Resources');
  const executable = path.join(appPath, 'Contents', 'MacOS', 'AFFiNE-fixture');
  fs.mkdirSync(resources, { recursive: true });
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(
    path.join(appPath, 'Contents', 'Info.plist'),
    '<plist>fixture</plist>'
  );
  fs.writeFileSync(path.join(appPath, 'Contents', 'PkgInfo'), 'APPL????');
  fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const frameworkExecutable = path.join(
    appPath,
    'Contents',
    'Frameworks',
    'Electron Framework.framework',
    'Versions',
    'A',
    'Electron Framework'
  );
  fs.mkdirSync(path.dirname(frameworkExecutable), { recursive: true });
  fs.writeFileSync(frameworkExecutable, 'electron-framework-v1', {
    mode: 0o755,
  });
  fs.mkdirSync(path.join(appPath, 'Contents', '_CodeSignature'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(appPath, 'Contents', '_CodeSignature', 'CodeResources'),
    'signature-v1'
  );
  await createPackageWithOptions(staging, path.join(resources, 'app.asar'), {
    unpack: '**/*.node',
  });
  return { appPath, manifest };
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('packaging file policy', () => {
  test('uses the same map, producer receipt, and junk domain as Forge', () => {
    const examples = [
      ['js/app.js', true],
      ['js/app.js.map', false],
      ['.DS_Store', false],
      [RENDERER_PRODUCER_RECEIPT_NAME, false],
      ['imgs/icon.png', true],
    ] as const;

    for (const [relativePath, included] of examples) {
      expect(shouldIncludeRendererFile(relativePath)).toBe(included);
      expect(
        shouldIgnorePackagedPath(`/resources/web-static/${relativePath}`)
      ).toBe(!included);
    }
    expect(shouldIgnorePackagedPath(`/${ELECTRON_PRODUCER_RECEIPT_PATH}`)).toBe(
      true
    );
  });
});

describe('build provenance', () => {
  test('fingerprints a tree independently of input order', () => {
    const files = [
      { path: 'b.js', bytes: 2, sha256: 'b'.repeat(64) },
      { path: 'a.js', bytes: 1, sha256: 'a'.repeat(64) },
    ];

    expect(fingerprintFileSet(files)).toEqual(
      fingerprintFileSet([...files].reverse())
    );
  });

  test('binds all runtime layers and filtered renderer to dirty source', () => {
    const fixture = createFixture();
    const manifest = recordAndSeal(fixture);

    expect(parseBuildProvenance(manifest)).toEqual(manifest);
    expect(manifest.artifacts.runtime.files.map(file => file.path)).toEqual([
      'dist/main.js',
      'dist/preload.js',
      'dist/helper.js',
      'dist/affine.fixture.node',
    ]);
    expect(manifest.artifacts.renderer.fileCount).toBe(2);
    expect(validateLiveBuild(fixture)).toEqual(manifest);

    const buildId = manifest.buildId;
    fs.writeFileSync(
      path.join(fixture.rendererRoot, 'js/app.js.map'),
      'map-v2'
    );
    expect(validateLiveBuild(fixture).buildId).toBe(buildId);

    fs.writeFileSync(
      path.join(fixture.rendererRoot, 'js/app.js'),
      'renderer-v2'
    );
    expect(() => validateLiveBuild(fixture)).toThrow(
      'Renderer files do not match build provenance'
    );
  });

  test('skip validation cannot endorse missing, stale, or mixed producers', () => {
    const fixture = createFixture();
    recordProducerReceipt('renderer', {
      ...fixture,
      rendererRoot: fixture.rendererRoot,
    });
    expect(() => validateProducerReceipts(fixture)).toThrow(
      'Unable to read producer receipt'
    );

    recordProducerReceipt('electron', fixture);
    fs.writeFileSync(
      path.join(fixture.electronRoot, 'dist', 'helper.js'),
      'mixed'
    );
    expect(() => validateProducerReceipts(fixture)).toThrow(
      'Electron outputs do not match their producer receipt'
    );

    fs.writeFileSync(
      path.join(fixture.electronRoot, 'dist', 'helper.js'),
      'helper-v1'
    );
    fs.writeFileSync(path.join(fixture.repoRoot, 'source.txt'), 'source-v2');
    expect(() => sealBuildProvenance(fixture)).toThrow(
      'source identity mismatch'
    );
  });

  test('official split-producer CLI records and seals without rebuilding', () => {
    const fixture = createFixture();
    const common = [
      '--electron-root',
      fixture.electronRoot,
      '--repo-root',
      fixture.repoRoot,
    ];
    execFileSync(process.execPath, [
      buildProvenanceScript,
      'record-renderer',
      '--root',
      fixture.rendererRoot,
      ...common,
    ]);
    execFileSync(process.execPath, [
      buildProvenanceScript,
      'record-electron',
      ...common,
    ]);
    execFileSync(process.execPath, [buildProvenanceScript, 'seal', ...common]);
    expect(validateLiveBuild(fixture).schemaVersion).toBe(2);
  });

  test('split producers retain full source identity after restoring install-only Yarn overrides', () => {
    const fixture = createFixture();
    const producerSource = getSourceIdentity(fixture.repoRoot);

    fs.writeFileSync(
      path.join(fixture.repoRoot, '.yarnrc.yml'),
      'nodeLinker: node-modules\nnmMode: classic\nenableScripts: false\n'
    );
    // The identity still binds the tracked config: provenance does not ignore
    // or normalize a potentially meaningful source modification.
    expect(getSourceIdentity(fixture.repoRoot)).not.toEqual(producerSource);

    // CI restores the tracked file only after dependency installation has
    // materialized the requested layout.
    runGit(fixture.repoRoot, [
      'restore',
      '--source=HEAD',
      '--worktree',
      '--',
      '.yarnrc.yml',
    ]);
    expect(getSourceIdentity(fixture.repoRoot)).toEqual(producerSource);

    recordProducerReceipt('renderer', {
      ...fixture,
      rendererRoot: fixture.rendererRoot,
      expectedSource: producerSource,
    });
    recordProducerReceipt('electron', {
      ...fixture,
      expectedSource: producerSource,
    });
    expect(() => sealBuildProvenance(fixture)).not.toThrow();
  });

  test('dirty local source identity and build ID are deterministic', () => {
    const fixture = createFixture();
    const clean = getSourceIdentity(fixture.repoRoot);
    fs.writeFileSync(path.join(fixture.repoRoot, 'untracked.txt'), 'local');
    const dirty = getSourceIdentity(fixture.repoRoot);
    expect(dirty.fingerprint).not.toBe(clean.fingerprint);
    expect(getSourceIdentity(fixture.repoRoot)).toEqual(dirty);

    const first = recordAndSeal(fixture);
    const second = sealBuildProvenance(fixture);
    expect(second.buildId).toBe(first.buildId);
  });

  test('fails closed when another generator owns the shared output lock', () => {
    const fixture = createFixture();
    const first = acquireBuildLock(fixture.electronRoot);
    const child = acquireBuildLock(fixture.electronRoot, {
      reuseToken: first.token,
    });
    child.release();
    expect(() => acquireBuildLock(fixture.electronRoot)).toThrow(
      'Another build/package owns'
    );
    expect(() =>
      acquireBuildLock(fixture.electronRoot, { reuseToken: 'wrong-token' })
    ).toThrow('Another build/package owns');
    first.release();
    expect(() =>
      acquireBuildLock(fixture.electronRoot).release()
    ).not.toThrow();
  });

  test('fails closed on stale locks until an operator explicitly removes them', () => {
    const fixture = createFixture();
    const lockPath = path.join(fixture.electronRoot, BUILD_LOCK_PATH);
    fs.writeFileSync(
      lockPath,
      `${JSON.stringify({
        pid: 2147483647,
        token: 'stale-owner-token',
        startedAt: '2026-07-18T00:00:00.000Z',
      })}\n`
    );

    expect(() => acquireBuildLock(fixture.electronRoot)).toThrow(
      'requires manual removal'
    );
    fs.rmSync(lockPath);
    const recovered = acquireBuildLock(fixture.electronRoot);
    recovered.release();
  });

  test('allows exactly one of two simultaneous contenders to own the lock', async () => {
    const fixture = createFixture();
    const childScript = path.join(fixture.repoRoot, 'lock-contender.mjs');
    const startPath = path.join(fixture.repoRoot, 'start');
    const releasePath = path.join(fixture.repoRoot, 'release');
    const resultsPath = path.join(fixture.repoRoot, 'results');
    fs.writeFileSync(
      childScript,
      `
        import fs from 'node:fs';
        import { acquireBuildLock } from ${JSON.stringify(
          pathToFileURL(buildProvenanceScript).href
        )};
        const [electronRoot, startPath, releasePath, resultsPath] = process.argv.slice(2);
        const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        while (!fs.existsSync(startPath)) pause();
        try {
          const lock = acquireBuildLock(electronRoot);
          fs.appendFileSync(resultsPath, 'won:' + process.pid + '\\n');
          while (!fs.existsSync(releasePath)) pause();
          lock.release();
        } catch (error) {
          fs.appendFileSync(resultsPath, 'lost:' + process.pid + ':' + error.message + '\\n');
        }
      `
    );

    const runContender = () => {
      const child = spawn(process.execPath, [
        childScript,
        fixture.electronRoot,
        startPath,
        releasePath,
        resultsPath,
      ]);
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => (stderr += chunk));
      return new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', code => {
          if (code === 0) resolve();
          else
            reject(
              new Error(`lock contender exited ${String(code)}: ${stderr}`)
            );
        });
      });
    };
    const contenders = [runContender(), runContender()];
    fs.writeFileSync(startPath, 'go');

    const deadline = Date.now() + 5000;
    while (
      (!fs.existsSync(resultsPath) ||
        fs.readFileSync(resultsPath, 'utf8').trim().split('\n').length < 2) &&
      Date.now() < deadline
    ) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const outcomes = fs.existsSync(resultsPath)
      ? fs.readFileSync(resultsPath, 'utf8').trim().split('\n')
      : [];
    fs.writeFileSync(releasePath, 'release');
    await Promise.all(contenders);

    expect(outcomes.filter(outcome => outcome.startsWith('won:'))).toHaveLength(
      1
    );
    expect(
      outcomes.filter(outcome => outcome.startsWith('lost:'))
    ).toHaveLength(1);
  });

  test('rejects manifests that redirect validation to another artifact', () => {
    const fixture = createFixture();
    const manifest = recordAndSeal(fixture);
    const redirected = structuredClone(manifest);
    redirected.artifacts.runtime.files[0].path = '../../other.js';
    expect(() => parseBuildProvenance(redirected)).toThrow(
      'Invalid or unsupported build provenance manifest'
    );
  });

  test('filtered renderer fingerprint excludes exactly packaging junk', () => {
    const fixture = createFixture();
    expect(
      fingerprintDirectory(fixture.rendererRoot, shouldIncludeRendererFile)
        .fileCount
    ).toBe(2);
  });
});

describe('packaged app validation', () => {
  test('validates real ASAR, unpacked native, and full critical bundle', async () => {
    const fixture = createFixture();
    const targetFixture = await makeAppFixture(fixture, 'target');
    const target = validatePackagedApp(
      targetFixture.appPath,
      targetFixture.manifest
    );

    const referencePath = path.join(fixture.repoRoot, 'reference.app');
    fs.cpSync(targetFixture.appPath, referencePath, { recursive: true });
    const reference = validatePackagedApp(
      referencePath,
      targetFixture.manifest
    );
    expect(() => assertCriticalBundlesEqual(target, reference)).not.toThrow();

    fs.writeFileSync(
      path.join(referencePath, 'Contents', 'Info.plist'),
      '<plist>different</plist>'
    );
    const changedReference = validatePackagedApp(
      referencePath,
      targetFixture.manifest
    );
    expect(() => assertCriticalBundlesEqual(target, changedReference)).toThrow(
      'critical app bundle'
    );

    fs.writeFileSync(
      path.join(referencePath, 'Contents', 'Info.plist'),
      '<plist>fixture</plist>'
    );
    fs.writeFileSync(
      path.join(
        referencePath,
        'Contents',
        'Frameworks',
        'Electron Framework.framework',
        'Versions',
        'A',
        'Electron Framework'
      ),
      'stale-electron-framework'
    );
    const staleFramework = validatePackagedApp(
      referencePath,
      targetFixture.manifest
    );
    expect(() => assertCriticalBundlesEqual(target, staleFramework)).toThrow(
      'critical app bundle'
    );

    const unpackedNative = path.join(
      targetFixture.appPath,
      'Contents',
      'Resources',
      'app.asar.unpacked',
      'dist',
      'affine.fixture.node'
    );
    expect(fs.existsSync(unpackedNative)).toBe(true);
    fs.writeFileSync(unpackedNative, 'tampered-native');
    expect(() =>
      validatePackagedApp(targetFixture.appPath, targetFixture.manifest)
    ).toThrow('Packaged runtime files do not match build provenance');
  });
});
