import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { shouldIncludeRendererFile } from './packaging-file-policy.ts';

export const BUILD_PROVENANCE_SCHEMA_VERSION = 2;
export const PRODUCER_RECEIPT_SCHEMA_VERSION = 1;
export const BUILD_PROVENANCE_PATH = 'resources/build-provenance.json';
export const ELECTRON_PRODUCER_RECEIPT_PATH =
  'dist/build-producer-electron.json';
export const RENDERER_PRODUCER_RECEIPT_NAME = 'build-producer-renderer.json';
export const RENDERER_ARTIFACT_ROOT = 'resources/web-static';
export const BUILD_LOCK_PATH = '.build-provenance.lock';
export const BUILD_LOCK_TOKEN_ENV = 'AFFINE_BUILD_LOCK_TOKEN';

const REQUIRED_RUNTIME_ARTIFACTS = [
  'dist/main.js',
  'dist/preload.js',
  'dist/helper.js',
] as const;

export interface FileFingerprint {
  bytes: number;
  sha256: string;
}

export interface FingerprintedFile extends FileFingerprint {
  path: string;
}

export interface TreeFingerprint extends FileFingerprint {
  fileCount: number;
}

export interface RuntimeFingerprint extends TreeFingerprint {
  files: FingerprintedFile[];
}

export interface SourceIdentity {
  revision: string;
  fingerprint: string;
  buildContext: {
    buildType: string;
    releaseVersion: string;
  };
}

export interface ProducerReceipt {
  schemaVersion: typeof PRODUCER_RECEIPT_SCHEMA_VERSION;
  kind: 'electron' | 'renderer';
  generatedAt: string;
  source: SourceIdentity;
  artifact: RuntimeFingerprint | TreeFingerprint;
}

export interface BuildProvenance {
  schemaVersion: typeof BUILD_PROVENANCE_SCHEMA_VERSION;
  buildId: string;
  generatedAt: string;
  source: SourceIdentity;
  artifacts: {
    runtime: RuntimeFingerprint;
    renderer: TreeFingerprint & { root: string };
  };
}

const sha256 = (value: Buffer | string) =>
  createHash('sha256').update(value).digest('hex');

const toPosixPath = (value: string) => value.split(path.sep).join('/');

const comparePaths = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

export const fingerprintFile = (filePath: string): FileFingerprint => {
  const contents = fs.readFileSync(filePath);
  return {
    bytes: contents.byteLength,
    sha256: sha256(contents),
  };
};

const listFiles = (
  root: string,
  include: (relativePath: string) => boolean,
  current = root
): string[] => {
  const files: string[] = [];
  const entries = fs
    .readdirSync(current, { withFileTypes: true })
    .sort((left, right) => comparePaths(left.name, right.name));

  for (const entry of entries) {
    const absolutePath = path.join(current, entry.name);
    const relativePath = toPosixPath(path.relative(root, absolutePath));
    if (entry.isDirectory()) {
      files.push(...listFiles(root, include, absolutePath));
      continue;
    }
    if (!entry.isFile()) {
      throw new Error(
        `Build provenance does not support non-file artifact: ${absolutePath}`
      );
    }
    if (include(relativePath)) {
      files.push(relativePath);
    }
  }

  return files;
};

/**
 * Creates one deterministic digest from a sorted set of path/content digests.
 * The length-delimited path prevents ambiguous concatenations.
 */
export const fingerprintFileSet = (
  files: readonly FingerprintedFile[]
): TreeFingerprint => {
  const sortedFiles = [...files].sort((left, right) =>
    comparePaths(left.path, right.path)
  );
  const hash = createHash('sha256');
  let bytes = 0;

  for (const file of sortedFiles) {
    const normalizedPath = file.path.replaceAll('\\', '/');
    bytes += file.bytes;
    hash.update(
      `${Buffer.byteLength(normalizedPath, 'utf8')}:${normalizedPath}:${file.bytes}:${file.sha256}\n`
    );
  }

  return {
    bytes,
    fileCount: sortedFiles.length,
    sha256: hash.digest('hex'),
  };
};

export const fingerprintDirectory = (
  root: string,
  include: (relativePath: string) => boolean = () => true
): TreeFingerprint => {
  if (!fs.statSync(root).isDirectory()) {
    throw new Error(`Expected artifact directory: ${root}`);
  }

  return fingerprintFileSet(
    listFiles(root, include).map(relativePath => ({
      path: relativePath,
      ...fingerprintFile(path.join(root, relativePath)),
    }))
  );
};

export const fingerprintRenderer = (rendererRoot: string) =>
  fingerprintDirectory(rendererRoot, shouldIncludeRendererFile);

export const fingerprintRuntime = (
  electronRoot: string
): RuntimeFingerprint => {
  const distRoot = path.join(electronRoot, 'dist');
  const nativeArtifacts = fs
    .readdirSync(distRoot, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.node'))
    .map(entry => `dist/${entry.name}`)
    .sort(comparePaths);
  if (nativeArtifacts.length === 0) {
    throw new Error('Missing native runtime artifact in dist/*.node');
  }

  const paths = [...REQUIRED_RUNTIME_ARTIFACTS, ...nativeArtifacts];
  const files = paths.map(relativePath => {
    const absolutePath = path.join(electronRoot, relativePath);
    if (!fs.statSync(absolutePath).isFile()) {
      throw new Error(`Missing runtime artifact: ${relativePath}`);
    }
    return { path: relativePath, ...fingerprintFile(absolutePath) };
  });

  return { files, ...fingerprintFileSet(files) };
};

const runGit = (repoRoot: string, args: string[]) => {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'buffer',
      maxBuffer: 1024 * 1024 * 256,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new Error(
      `Unable to establish source identity: git ${args.join(' ')}`,
      { cause: error }
    );
  }
};

/**
 * Git SHA alone is insufficient for local packages because this repository is
 * commonly dirty. Hash HEAD, the complete tracked diff, and every non-ignored
 * untracked file. Generated dist/resources outputs are gitignored and cannot
 * make this fingerprint self-referential.
 */
export const getSourceIdentity = (
  repoRoot: string,
  environment: NodeJS.ProcessEnv = process.env
): SourceIdentity => {
  const revision = runGit(repoRoot, ['rev-parse', 'HEAD'])
    .toString('utf8')
    .trim();
  if (!/^[a-f0-9]{40,64}$/i.test(revision)) {
    throw new Error(`Invalid git source revision: ${revision}`);
  }

  const trackedDiff = runGit(repoRoot, [
    'diff',
    '--binary',
    '--no-ext-diff',
    '--submodule=diff',
    'HEAD',
    '--',
    '.',
  ]);
  const untracked = runGit(repoRoot, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ])
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .sort(comparePaths);

  const hash = createHash('sha256');
  hash.update(`revision:${revision}\ntracked-diff:${trackedDiff.byteLength}\n`);
  hash.update(trackedDiff);
  for (const relativePath of untracked) {
    const absolutePath = path.join(repoRoot, relativePath);
    const stat = fs.lstatSync(absolutePath);
    const contents = stat.isSymbolicLink()
      ? Buffer.from(fs.readlinkSync(absolutePath), 'utf8')
      : fs.readFileSync(absolutePath);
    hash.update(
      `untracked:${Buffer.byteLength(relativePath, 'utf8')}:${relativePath}:${stat.mode & 0o777}:${contents.byteLength}:`
    );
    hash.update(contents);
    hash.update('\n');
  }

  return {
    revision,
    fingerprint: hash.digest('hex'),
    buildContext: {
      buildType: (environment.BUILD_TYPE || 'canary').trim().toLowerCase(),
      releaseVersion: (environment.RELEASE_VERSION || '').trim(),
    },
  };
};

const isFingerprint = (value: unknown): value is FileFingerprint => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<FileFingerprint>;
  return (
    typeof candidate.bytes === 'number' &&
    Number.isSafeInteger(candidate.bytes) &&
    candidate.bytes >= 0 &&
    typeof candidate.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(candidate.sha256)
  );
};

const isTreeFingerprint = (value: unknown): value is TreeFingerprint => {
  if (!isFingerprint(value)) return false;
  const candidate = value as Partial<TreeFingerprint>;
  return (
    Number.isSafeInteger(candidate.fileCount) &&
    typeof candidate.fileCount === 'number' &&
    candidate.fileCount > 0 &&
    candidate.bytes > 0
  );
};

const isFingerprintedFile = (value: unknown): value is FingerprintedFile => {
  if (!isFingerprint(value)) return false;
  return (
    typeof (value as Partial<FingerprintedFile>).path === 'string' &&
    (value as FingerprintedFile).path.length > 0
  );
};

const isRuntimeFingerprint = (value: unknown): value is RuntimeFingerprint => {
  if (!isTreeFingerprint(value)) return false;
  const candidate = value as Partial<RuntimeFingerprint>;
  if (!Array.isArray(candidate.files) || candidate.files.length < 4) {
    return false;
  }
  if (!candidate.files.every(isFingerprintedFile)) return false;
  const paths = candidate.files.map(file => file.path);
  const nativePaths = paths.slice(REQUIRED_RUNTIME_ARTIFACTS.length);
  return (
    new Set(paths).size === paths.length &&
    REQUIRED_RUNTIME_ARTIFACTS.every(
      (required, index) => paths[index] === required
    ) &&
    nativePaths.length > 0 &&
    nativePaths.every(runtimePath => /^dist\/[^/]+\.node$/.test(runtimePath)) &&
    JSON.stringify(nativePaths) ===
      JSON.stringify([...nativePaths].sort(comparePaths)) &&
    JSON.stringify(fingerprintFileSet(candidate.files)) ===
      JSON.stringify({
        bytes: candidate.bytes,
        fileCount: candidate.fileCount,
        sha256: candidate.sha256,
      })
  );
};

const isSourceIdentity = (value: unknown): value is SourceIdentity => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<SourceIdentity>;
  return (
    typeof candidate.revision === 'string' &&
    /^[a-f0-9]{40,64}$/i.test(candidate.revision) &&
    typeof candidate.fingerprint === 'string' &&
    /^[a-f0-9]{64}$/.test(candidate.fingerprint) &&
    !!candidate.buildContext &&
    typeof candidate.buildContext.buildType === 'string' &&
    candidate.buildContext.buildType.length > 0 &&
    typeof candidate.buildContext.releaseVersion === 'string'
  );
};

export const parseProducerReceipt = (value: unknown): ProducerReceipt => {
  if (!value || typeof value !== 'object') {
    throw new Error('Producer receipt must be a JSON object');
  }
  const candidate = value as Partial<ProducerReceipt>;
  const validArtifact =
    candidate.kind === 'electron'
      ? isRuntimeFingerprint(candidate.artifact)
      : candidate.kind === 'renderer'
        ? isTreeFingerprint(candidate.artifact)
        : false;
  if (
    candidate.schemaVersion !== PRODUCER_RECEIPT_SCHEMA_VERSION ||
    typeof candidate.generatedAt !== 'string' ||
    !isSourceIdentity(candidate.source) ||
    !validArtifact
  ) {
    throw new Error('Invalid or unsupported producer receipt');
  }
  return candidate as ProducerReceipt;
};

export const parseBuildProvenance = (value: unknown): BuildProvenance => {
  if (!value || typeof value !== 'object') {
    throw new Error('Build provenance must be a JSON object');
  }

  const candidate = value as Partial<BuildProvenance>;
  const runtime = candidate.artifacts?.runtime;
  const renderer = candidate.artifacts?.renderer;
  if (
    candidate.schemaVersion !== BUILD_PROVENANCE_SCHEMA_VERSION ||
    typeof candidate.buildId !== 'string' ||
    candidate.buildId.length === 0 ||
    typeof candidate.generatedAt !== 'string' ||
    !isSourceIdentity(candidate.source) ||
    !isRuntimeFingerprint(runtime) ||
    !renderer ||
    renderer.root !== RENDERER_ARTIFACT_ROOT ||
    !isTreeFingerprint(renderer)
  ) {
    throw new Error('Invalid or unsupported build provenance manifest');
  }

  return candidate as BuildProvenance;
};

const readJson = (filePath: string, label: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`Unable to read ${label}: ${filePath}`, { cause: error });
  }
};

export const readBuildProvenance = (manifestPath: string): BuildProvenance =>
  parseBuildProvenance(readJson(manifestPath, 'build provenance'));

export const readProducerReceipt = (receiptPath: string): ProducerReceipt =>
  parseProducerReceipt(readJson(receiptPath, 'producer receipt'));

const writeJsonAtomically = (filePath: string, value: unknown) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporaryPath, filePath);
    try {
      const directory = fs.openSync(path.dirname(filePath), 'r');
      try {
        fs.fsyncSync(directory);
      } finally {
        fs.closeSync(directory);
      }
    } catch (error) {
      // Windows cannot open directories as file descriptors. The file itself
      // was fsynced before the atomic rename, which is the strongest portable
      // guarantee available there.
      if (process.platform !== 'win32') throw error;
    }
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    fs.rmSync(temporaryPath, { force: true });
  }
};

const sameJson = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);

export const assertSourceIdentity = (
  actual: SourceIdentity,
  expected: SourceIdentity,
  label: string
) => {
  if (!sameJson(actual, expected)) {
    throw new Error(
      `${label} source identity mismatch; rebuild artifacts from the current source tree`
    );
  }
};

export const recordProducerReceipt = (
  kind: ProducerReceipt['kind'],
  options: {
    electronRoot: string;
    repoRoot: string;
    rendererRoot?: string;
    generatedAt?: string;
    expectedSource?: SourceIdentity;
  }
): ProducerReceipt => {
  const rendererRoot =
    options.rendererRoot ??
    path.join(options.electronRoot, RENDERER_ARTIFACT_ROOT);
  const source = options.expectedSource ?? getSourceIdentity(options.repoRoot);
  if (options.expectedSource) {
    assertSourceIdentity(
      getSourceIdentity(options.repoRoot),
      source,
      `${kind} producer start`
    );
  }
  const artifact =
    kind === 'electron'
      ? fingerprintRuntime(options.electronRoot)
      : fingerprintRenderer(rendererRoot);
  assertSourceIdentity(
    getSourceIdentity(options.repoRoot),
    source,
    `${kind} producer snapshot`
  );
  const receipt: ProducerReceipt = {
    schemaVersion: PRODUCER_RECEIPT_SCHEMA_VERSION,
    kind,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    source,
    artifact,
  };
  const receiptPath =
    kind === 'electron'
      ? path.join(options.electronRoot, ELECTRON_PRODUCER_RECEIPT_PATH)
      : path.join(rendererRoot, RENDERER_PRODUCER_RECEIPT_NAME);
  writeJsonAtomically(receiptPath, receipt);
  return receipt;
};

export const validateProducerReceipts = (options: {
  electronRoot: string;
  repoRoot: string;
}): {
  source: SourceIdentity;
  runtime: RuntimeFingerprint;
  renderer: TreeFingerprint;
} => {
  const rendererRoot = path.join(options.electronRoot, RENDERER_ARTIFACT_ROOT);
  const electronReceipt = readProducerReceipt(
    path.join(options.electronRoot, ELECTRON_PRODUCER_RECEIPT_PATH)
  );
  const rendererReceipt = readProducerReceipt(
    path.join(rendererRoot, RENDERER_PRODUCER_RECEIPT_NAME)
  );
  if (electronReceipt.kind !== 'electron') {
    throw new Error('Electron producer receipt has the wrong kind');
  }
  if (rendererReceipt.kind !== 'renderer') {
    throw new Error('Renderer producer receipt has the wrong kind');
  }

  const source = getSourceIdentity(options.repoRoot);
  assertSourceIdentity(electronReceipt.source, source, 'Electron producer');
  assertSourceIdentity(rendererReceipt.source, source, 'Renderer producer');
  const runtime = fingerprintRuntime(options.electronRoot);
  const renderer = fingerprintRenderer(rendererRoot);
  assertSourceIdentity(
    getSourceIdentity(options.repoRoot),
    source,
    'Producer validation snapshot'
  );
  if (!sameJson(electronReceipt.artifact, runtime)) {
    throw new Error('Electron outputs do not match their producer receipt');
  }
  if (!sameJson(rendererReceipt.artifact, renderer)) {
    throw new Error('Renderer outputs do not match their producer receipt');
  }
  return { source, runtime, renderer };
};

const deterministicBuildId = (
  source: SourceIdentity,
  runtime: RuntimeFingerprint,
  renderer: TreeFingerprint
) =>
  sha256(
    JSON.stringify({
      schemaVersion: BUILD_PROVENANCE_SCHEMA_VERSION,
      source,
      runtime,
      renderer,
    })
  );

export const sealBuildProvenance = (options: {
  electronRoot: string;
  repoRoot: string;
  buildId?: string;
  generatedAt?: string;
}): BuildProvenance => {
  const { source, runtime, renderer } = validateProducerReceipts(options);
  const manifest: BuildProvenance = {
    schemaVersion: BUILD_PROVENANCE_SCHEMA_VERSION,
    buildId:
      options.buildId?.trim() ||
      deterministicBuildId(source, runtime, renderer),
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    source,
    artifacts: {
      runtime,
      renderer: { root: RENDERER_ARTIFACT_ROOT, ...renderer },
    },
  };
  writeJsonAtomically(
    path.join(options.electronRoot, BUILD_PROVENANCE_PATH),
    manifest
  );
  return manifest;
};

export const validateArtifactRoot = (
  electronRoot: string,
  manifest = readBuildProvenance(path.join(electronRoot, BUILD_PROVENANCE_PATH))
) => {
  const runtime = fingerprintRuntime(electronRoot);
  const renderer = fingerprintRenderer(
    path.join(electronRoot, manifest.artifacts.renderer.root)
  );
  if (!sameJson(runtime, manifest.artifacts.runtime)) {
    throw new Error('Runtime files do not match build provenance');
  }
  if (
    !sameJson(renderer, {
      bytes: manifest.artifacts.renderer.bytes,
      fileCount: manifest.artifacts.renderer.fileCount,
      sha256: manifest.artifacts.renderer.sha256,
    })
  ) {
    throw new Error('Renderer files do not match build provenance');
  }
  return manifest;
};

export const validateLiveBuild = (options: {
  electronRoot: string;
  repoRoot: string;
}) => {
  const manifest = validateArtifactRoot(options.electronRoot);
  assertSourceIdentity(
    manifest.source,
    getSourceIdentity(options.repoRoot),
    'Build provenance'
  );
  return manifest;
};

export interface BuildLock {
  path: string;
  token: string;
  release: () => void;
}

interface BuildLockOwner {
  pid: number;
  token: string;
  startedAt: string;
}

/**
 * Publish a complete JSON file without ever exposing a partially-written lock.
 * `link` is the portable no-replace operation we need here: all contenders
 * prepare a private inode, but exactly one can link it at `filePath`.
 */
const writeJsonExclusively = (filePath: string, value: unknown) => {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(value)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.linkSync(temporaryPath, filePath);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    fs.rmSync(temporaryPath, { force: true });
  }
};

const readBuildLockOwner = (lockPath: string): BuildLockOwner | undefined => {
  try {
    const value = JSON.parse(
      fs.readFileSync(lockPath, 'utf8')
    ) as Partial<BuildLockOwner>;
    if (
      !Number.isSafeInteger(value.pid) ||
      (value.pid as number) <= 0 ||
      typeof value.token !== 'string' ||
      value.token.length < 16 ||
      typeof value.startedAt !== 'string'
    ) {
      return undefined;
    }
    return value as BuildLockOwner;
  } catch {
    return undefined;
  }
};

const lockOwnerIsAlive = (owner: BuildLockOwner) => {
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

export const acquireBuildLock = (
  electronRoot: string,
  options: { reuseToken?: string } = {}
): BuildLock => {
  const lockPath = path.join(electronRoot, BUILD_LOCK_PATH);
  const token = randomUUID();
  const owner: BuildLockOwner = {
    pid: process.pid,
    token,
    startedAt: new Date().toISOString(),
  };
  const create = () => {
    writeJsonExclusively(lockPath, owner);
  };

  try {
    create();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existingOwner = readBuildLockOwner(lockPath);
    if (
      existingOwner &&
      options.reuseToken &&
      existingOwner.token === options.reuseToken &&
      lockOwnerIsAlive(existingOwner)
    ) {
      return {
        path: lockPath,
        token: existingOwner.token,
        release: () => {},
      };
    }
    if (existingOwner && lockOwnerIsAlive(existingOwner)) {
      throw new Error(`Another build/package owns ${lockPath}`);
    }
    // Never perform an rm+create takeover. It cannot be made compare-and-swap
    // with Node's portable filesystem API: a delayed contender could unlink a
    // freshly-created successor. A stale/corrupt lock is therefore an explicit
    // operator decision, while clean CI worktrees remain fully automatic.
    throw new Error(
      `Stale or corrupt build lock requires manual removal after confirming no build is running: ${lockPath}`
    );
  }

  let released = false;
  return {
    path: lockPath,
    token,
    release: () => {
      if (released) return;
      released = true;
      // Never remove a successor's lock if external cleanup/recovery replaced
      // this file before our finally handler ran.
      if (readBuildLockOwner(lockPath)?.token === token) {
        fs.rmSync(lockPath, { force: true });
      }
    },
  };
};

const isExecutedDirectly =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isExecutedDirectly) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      'electron-root': { type: 'string' },
      'repo-root': { type: 'string' },
      'build-id': { type: 'string' },
    },
    strict: true,
  });
  const command = positionals[0];
  const electronRoot = path.resolve(
    values['electron-root'] ?? fileURLToPath(new URL('..', import.meta.url))
  );
  const repoRoot = path.resolve(
    values['repo-root'] ?? path.join(electronRoot, '..', '..', '..', '..')
  );
  const mutatesReceipts =
    command === 'record-electron' ||
    command === 'record-renderer' ||
    command === 'seal';
  const lock = mutatesReceipts ? acquireBuildLock(electronRoot) : undefined;
  try {
    if (command === 'record-electron') {
      recordProducerReceipt('electron', { electronRoot, repoRoot });
    } else if (command === 'record-renderer') {
      if (!values.root) {
        throw new Error('record-renderer requires --root');
      }
      recordProducerReceipt('renderer', {
        electronRoot,
        repoRoot,
        rendererRoot: path.resolve(values.root),
      });
    } else if (command === 'seal') {
      sealBuildProvenance({
        electronRoot,
        repoRoot,
        buildId: values['build-id'],
      });
    } else if (command === 'validate') {
      validateLiveBuild({ electronRoot, repoRoot });
    } else {
      throw new Error(
        'Usage: build-provenance.ts record-electron | record-renderer --root <dir> | seal | validate'
      );
    }
  } finally {
    lock?.release();
  }
}
