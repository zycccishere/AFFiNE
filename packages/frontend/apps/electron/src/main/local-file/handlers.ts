import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { shell } from 'electron';

import type { NamespaceHandlers } from '../type';

const MAX_LOCAL_FILE_PATH_LENGTH = 32 * 1024;
const SAFE_LOCAL_FILE_EXTENSIONS = new Set([
  '.avif',
  '.bib',
  '.bmp',
  '.csv',
  '.doc',
  '.docx',
  '.gif',
  '.heic',
  '.ico',
  '.jpeg',
  '.jpg',
  '.json',
  '.jsonl',
  '.log',
  '.markdown',
  '.md',
  '.mdx',
  '.odf',
  '.odp',
  '.ods',
  '.odt',
  '.pdf',
  '.png',
  '.ppt',
  '.pptx',
  '.rtf',
  '.svg',
  '.tex',
  '.tif',
  '.tiff',
  '.toml',
  '.tsv',
  '.txt',
  '.webp',
  '.xls',
  '.xlsx',
  '.xml',
  '.yaml',
  '.yml',
]);
const SAFE_EXTENSIONLESS_FILENAMES = new Set([
  'changelog',
  'license',
  'notice',
  'readme',
]);

function parseAbsolutePath(rawPath: string) {
  if (
    typeof rawPath !== 'string' ||
    !rawPath.trim() ||
    rawPath.length > MAX_LOCAL_FILE_PATH_LENGTH ||
    rawPath.includes('\0')
  ) {
    throw new Error('Invalid local file path.');
  }

  const value = rawPath.trim();
  if (value.startsWith('file:')) {
    const url = new URL(value);
    if (url.protocol !== 'file:' || url.search || url.hash) {
      throw new Error('Invalid local file URL.');
    }
    return fileURLToPath(url);
  }
  // Only accept paths native to the current platform. A Windows path synced
  // to macOS (or vice versa) remains visible in the document, but cannot be
  // opened on the wrong operating system.
  if (path.isAbsolute(value)) {
    return value;
  }
  throw new Error('Local file path must be absolute.');
}

function assertSafeLocalFileType(filepath: string) {
  const extension = path.extname(filepath).toLowerCase();
  const basename = path.basename(filepath).toLowerCase();
  if (
    !SAFE_LOCAL_FILE_EXTENSIONS.has(extension) &&
    !(extension === '' && SAFE_EXTENSIONLESS_FILENAMES.has(basename))
  ) {
    throw new Error('This local file type cannot be opened from a document.');
  }
}

async function resolveRegularFile(filepath: string) {
  const resolvedPath = await fs.realpath(filepath);
  const info = await fs.stat(resolvedPath);
  if (!info.isFile()) {
    throw new Error('Local file path must point to a regular file.');
  }
  assertSafeLocalFileType(resolvedPath);
  return resolvedPath;
}

export async function resolveOpenableLocalFile(rawPath: string) {
  const absolutePath = parseAbsolutePath(rawPath);
  try {
    // Prefer the literal path so a real filename containing `%20` still works.
    return await resolveRegularFile(absolutePath);
  } catch (error) {
    if (
      !error ||
      typeof error !== 'object' ||
      !('code' in error) ||
      error.code !== 'ENOENT' ||
      !absolutePath.includes('%')
    ) {
      throw error;
    }
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(absolutePath);
  } catch {
    throw new Error('Invalid percent-encoded local file path.');
  }
  if (decodedPath === absolutePath) {
    throw new Error('The local file does not exist.');
  }
  return resolveRegularFile(parseAbsolutePath(decodedPath));
}

export const localFileHandlers = {
  openPath: async (_event, rawPath: string) => {
    const resolvedPath = await resolveOpenableLocalFile(rawPath);
    const error = await shell.openPath(resolvedPath);
    if (error) {
      throw new Error('The operating system could not open this file.');
    }
    return true;
  },
} satisfies NamespaceHandlers;

export const localFileTestUtils = { parseAbsolutePath };
