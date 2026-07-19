import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import fs from 'fs-extra';

import {
  acquireBuildLock,
  BUILD_LOCK_TOKEN_ENV,
  BUILD_PROVENANCE_PATH,
  getSourceIdentity,
  recordProducerReceipt,
  sealBuildProvenance,
} from './build-provenance.ts';

const require = createRequire(import.meta.url);
const __dirname = fileURLToPath(new URL('.', import.meta.url));

const repoRootDir = path.join(__dirname, '..', '..', '..', '..', '..');
const electronRootDir = path.join(__dirname, '..');
const publicDistDir = path.join(electronRootDir, 'resources');
const webDir = path.join(
  repoRootDir,
  'packages',
  'frontend',
  'apps',
  'electron-renderer'
);
const affineWebOutDir = path.join(webDir, 'dist');
const publicAffineOutDir = path.join(publicDistDir, `web-static`);
const releaseVersionEnv = process.env.RELEASE_VERSION || '';
const buildProvenancePath = path.join(electronRootDir, BUILD_PROVENANCE_PATH);

const runBuild = (workspace: string) => {
  const command = ['affine', workspace, 'build'];
  const result = spawnSync('yarn', command, {
    stdio: 'inherit',
    env: process.env,
    cwd: repoRootDir,
    shell: true,
  });

  if (result.error) {
    throw new Error(`Failed to start: yarn ${command.join(' ')}`, {
      cause: result.error,
    });
  }
  if (result.signal) {
    throw new Error(
      `Build terminated by ${result.signal}: yarn ${command.join(' ')}`
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `Build exited with status ${String(result.status)}: yarn ${command.join(' ')}`
    );
  }
};

console.log('build with following variables', {
  repoRootDir,
  electronRootDir,
  publicDistDir,
  affineSrcDir: webDir,
  affineSrcOutDir: affineWebOutDir,
  publicAffineOutDir,
  releaseVersionEnv,
});

// step 0: check version match
const electronPackageJson = require(`${electronRootDir}/package.json`);
if (releaseVersionEnv && electronPackageJson.version !== releaseVersionEnv) {
  throw new Error(
    `Version mismatch, expected ${releaseVersionEnv} but got ${electronPackageJson.version}`
  );
}
// copy web dist files to electron dist

const lock = acquireBuildLock(electronRootDir, {
  reuseToken: process.env[BUILD_LOCK_TOKEN_ENV],
});
try {
  // An interrupted/failed build must never leave a final receipt that can make
  // a stale or mixed artifact set look current to Electron Forge.
  await fs.remove(buildProvenancePath);

  // step 1: build both producers, or validate receipts made by the official
  // split CI producers. The skip path is intentionally unable to mint either
  // receipt; an arbitrary pre-existing dist cannot be re-endorsed here.
  if (!process.env.SKIP_WEB_BUILD) {
    const producerSource = getSourceIdentity(repoRootDir);
    await Promise.all([
      // Both bundlers can otherwise leave chunks/native binaries that no
      // longer belong to this source generation. Receipts must only ever be
      // made from clean producer output directories.
      fs.remove(path.join(electronRootDir, 'dist')),
      fs.remove(affineWebOutDir),
      fs.remove(publicAffineOutDir),
    ]);

    runBuild('@affine/electron-renderer');
    recordProducerReceipt('renderer', {
      electronRoot: electronRootDir,
      repoRoot: repoRootDir,
      rendererRoot: affineWebOutDir,
      expectedSource: producerSource,
    });

    runBuild('@affine/electron');
    recordProducerReceipt('electron', {
      electronRoot: electronRootDir,
      repoRoot: repoRootDir,
      expectedSource: producerSource,
    });

    await fs.move(affineWebOutDir, publicAffineOutDir);
  }

  // step 2: update app-updater.yml content with build type in resources folder
  if (process.env.BUILD_TYPE === 'internal') {
    const appUpdaterYml = path.join(publicDistDir, 'app-update.yml');
    const appUpdaterYmlContent = await fs.readFile(appUpdaterYml, 'utf-8');
    const newAppUpdaterYmlContent = appUpdaterYmlContent.replace(
      'AFFiNE',
      'AFFiNE-Releases'
    );
    await fs.writeFile(appUpdaterYml, newAppUpdaterYmlContent);
  }

  // A deterministic ID is used by default. Callers may still require a unique
  // build generation by supplying AFFINE_BUILD_PROVENANCE_ID.
  const provenance = sealBuildProvenance({
    electronRoot: electronRootDir,
    repoRoot: repoRootDir,
    buildId: process.env.AFFINE_BUILD_PROVENANCE_ID,
  });
  console.log(`build provenance: ${provenance.buildId}`);
} finally {
  lock.release();
}
