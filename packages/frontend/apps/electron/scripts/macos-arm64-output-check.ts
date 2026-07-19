import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { FuseV1Options, getCurrentFuseWire } from '@electron/fuses';

import { validateLiveBuild } from './build-provenance.ts';
import { assertCookieEncryptionFuseState } from './cookie-encryption-policy.ts';
import {
  assertCriticalBundlesEqual,
  validatePackagedApp,
} from './package-output-validation.ts';

const electronRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.join(electronRoot, '..', '..', '..', '..');
const buildType = (process.env.BUILD_TYPE || 'canary').trim().toLowerCase();
const productName = buildType === 'stable' ? 'AFFiNE' : `AFFiNE-${buildType}`;
const defaultAppPath = path.join(
  electronRoot,
  'out',
  buildType,
  `${productName}-darwin-arm64`,
  `${productName}.app`
);

const {
  values: {
    app: appArgument,
    'reference-app': referenceAppArgument,
    'expected-build-id': expectedBuildId,
  },
} = parseArgs({
  options: {
    app: { type: 'string' },
    'reference-app': { type: 'string' },
    'expected-build-id': { type: 'string' },
  },
  strict: true,
});

const targetAppPath = path.resolve(appArgument ?? defaultAppPath);
const liveManifest = validateLiveBuild({ electronRoot, repoRoot });
if (expectedBuildId && liveManifest.buildId !== expectedBuildId) {
  throw new Error(
    `Expected build ID mismatch: expected ${expectedBuildId}, got ${liveManifest.buildId}`
  );
}

const target = validatePackagedApp(targetAppPath, liveManifest);
const fuseWire = await getCurrentFuseWire(targetAppPath);
assertCookieEncryptionFuseState(
  fuseWire[FuseV1Options.EnableCookieEncryption],
  'darwin'
);
if (referenceAppArgument) {
  const reference = validatePackagedApp(
    path.resolve(referenceAppArgument),
    liveManifest
  );
  assertCriticalBundlesEqual(target, reference);
}

console.log(`Output check passed (${liveManifest.buildId}): ${targetAppPath}`);
