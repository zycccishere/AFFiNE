import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { extractFile, listPackage, statFile } from '@electron/asar';

import {
  BUILD_PROVENANCE_PATH,
  type BuildProvenance,
  type FingerprintedFile,
  fingerprintFileSet,
  parseBuildProvenance,
  type RuntimeFingerprint,
} from './build-provenance.ts';

const assertEqual = <T>(actual: T, expected: T, label: string) => {
  if (actual !== expected) {
    throw new Error(
      `${label} mismatch: expected ${String(expected)}, got ${String(actual)}`
    );
  }
};

const archivePathFor = (appPath: string) => {
  const archivePath = path.join(appPath, 'Contents', 'Resources', 'app.asar');
  if (!fs.existsSync(archivePath)) {
    throw new Error(`Missing packaged application archive: ${archivePath}`);
  }
  return archivePath;
};

const parsePackagedManifest = (archivePath: string): BuildProvenance => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      extractFile(archivePath, BUILD_PROVENANCE_PATH).toString('utf8')
    );
  } catch (error) {
    throw new Error(
      `Unable to read packaged build provenance from ${archivePath}`,
      { cause: error }
    );
  }
  return parseBuildProvenance(parsed);
};

const fingerprintArchiveFile = (
  archivePath: string,
  packagedPath: string
): FingerprintedFile => {
  // statFile also verifies that this is a regular ASAR entry. extractFile
  // follows an `unpacked` entry into app.asar.unpacked, so native mutation is
  // measured rather than trusting only the header metadata.
  const entry = statFile(archivePath, packagedPath, false);
  if ('files' in entry || 'link' in entry) {
    throw new Error(`Expected packaged file: ${packagedPath}`);
  }
  const contents = extractFile(archivePath, packagedPath, false);
  return {
    path: packagedPath,
    bytes: contents.byteLength,
    sha256: createHash('sha256').update(contents).digest('hex'),
  };
};

const fingerprintPackagedRuntime = (
  archivePath: string,
  expected: RuntimeFingerprint
): RuntimeFingerprint => {
  const files = expected.files.map(file =>
    fingerprintArchiveFile(archivePath, file.path)
  );
  return { files, ...fingerprintFileSet(files) };
};

const fingerprintPackagedTree = (archivePath: string, root: string) => {
  const prefix = `/${root}/`;
  const files: FingerprintedFile[] = [];

  for (const packagedPath of listPackage(archivePath, { isPack: false })) {
    if (!packagedPath.startsWith(prefix)) continue;
    const relativePath = packagedPath.slice(prefix.length);
    const entry = statFile(archivePath, packagedPath.slice(1), false);
    if ('files' in entry || 'link' in entry) continue;
    const file = fingerprintArchiveFile(archivePath, packagedPath.slice(1));
    files.push({ ...file, path: relativePath });
  }

  return fingerprintFileSet(files);
};

const fingerprintCriticalEntry = (
  contentsRoot: string,
  relativePath: string
): FingerprintedFile[] => {
  const absolutePath = path.join(contentsRoot, relativePath);
  const stat = fs.lstatSync(absolutePath);
  if (stat.isDirectory()) {
    return fs
      .readdirSync(absolutePath)
      .sort()
      .flatMap(entry =>
        fingerprintCriticalEntry(
          contentsRoot,
          path.posix.join(relativePath.replaceAll('\\', '/'), entry)
        )
      );
  }

  const contents = stat.isSymbolicLink()
    ? Buffer.from(`symlink:${fs.readlinkSync(absolutePath)}`, 'utf8')
    : fs.readFileSync(absolutePath);
  const metadata = Buffer.from(
    `${stat.isSymbolicLink() ? 'link' : 'file'}:${stat.mode & 0o777}:`,
    'utf8'
  );
  return [
    {
      path: relativePath.replaceAll('\\', '/'),
      bytes: contents.byteLength,
      sha256: createHash('sha256')
        .update(metadata)
        .update(contents)
        .digest('hex'),
    },
  ];
};

/**
 * Compares the complete installed Contents tree, not merely app.asar. This
 * includes Info.plist, PkgInfo, the main executable/fuses, Resources (including
 * app.asar.unpacked), Frameworks/helper executables, _CodeSignature, file
 * modes, and symlink targets.
 */
export const fingerprintCriticalMacBundle = (appPath: string) => {
  const contentsRoot = path.join(appPath, 'Contents');
  const required = [
    'Info.plist',
    'PkgInfo',
    'MacOS',
    'Resources',
    'Frameworks',
  ];
  for (const relativePath of required) {
    if (!fs.existsSync(path.join(contentsRoot, relativePath))) {
      throw new Error(`Missing critical app bundle entry: ${relativePath}`);
    }
  }
  return fingerprintFileSet(fingerprintCriticalEntry(contentsRoot, '.'));
};

export interface ValidatedPackagedApp {
  appPath: string;
  archivePath: string;
  manifest: BuildProvenance;
  criticalBundle: ReturnType<typeof fingerprintCriticalMacBundle>;
}

export const validatePackagedApp = (
  appPath: string,
  expectedManifest?: BuildProvenance
): ValidatedPackagedApp => {
  const archivePath = archivePathFor(appPath);
  const packagedFiles = new Set(
    listPackage(archivePath, { isPack: false }).map(file =>
      file.replace(/^\//, '')
    )
  );
  for (const moduleName of ['electron-updater', 'yjs']) {
    const manifestPath = `node_modules/${moduleName}/package.json`;
    if (!packagedFiles.has(manifestPath)) {
      throw new Error(`Missing packaged runtime dependency: ${moduleName}`);
    }
  }

  const manifest = parsePackagedManifest(archivePath);
  if (
    expectedManifest &&
    JSON.stringify(manifest) !== JSON.stringify(expectedManifest)
  ) {
    throw new Error('Packaged build provenance differs from expected manifest');
  }

  const packagedRuntime = fingerprintPackagedRuntime(
    archivePath,
    manifest.artifacts.runtime
  );
  if (
    JSON.stringify(packagedRuntime) !==
    JSON.stringify(manifest.artifacts.runtime)
  ) {
    throw new Error('Packaged runtime files do not match build provenance');
  }

  const packagedRenderer = fingerprintPackagedTree(
    archivePath,
    manifest.artifacts.renderer.root
  );
  assertEqual(
    JSON.stringify(packagedRenderer),
    JSON.stringify({
      bytes: manifest.artifacts.renderer.bytes,
      fileCount: manifest.artifacts.renderer.fileCount,
      sha256: manifest.artifacts.renderer.sha256,
    }),
    'Packaged renderer fingerprint'
  );

  return {
    appPath,
    archivePath,
    manifest,
    criticalBundle: fingerprintCriticalMacBundle(appPath),
  };
};

export const assertCriticalBundlesEqual = (
  target: ValidatedPackagedApp,
  reference: ValidatedPackagedApp
) => {
  assertEqual(
    JSON.stringify(target.criticalBundle),
    JSON.stringify(reference.criticalBundle),
    'Installed/reference critical app bundle'
  );
};
