import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ openPath: vi.fn() }));

vi.mock('electron', () => ({
  shell: { openPath: mocks.openPath },
}));

import {
  localFileHandlers,
  localFileTestUtils,
  resolveOpenableLocalFile,
} from '../../src/main/local-file/handlers';

let directory = '';

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'affine-local-file-'));
  mocks.openPath.mockReset().mockResolvedValue('');
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('local file opening', () => {
  test('opens an existing regular file through the operating system', async () => {
    const filepath = path.join(directory, '中文 report.md');
    fs.writeFileSync(filepath, '# report');

    await expect(
      localFileHandlers.openPath({} as never, filepath)
    ).resolves.toBe(true);
    expect(mocks.openPath).toHaveBeenCalledWith(fs.realpathSync(filepath));

    const fileUrl = pathToFileURL(filepath).toString();
    await expect(resolveOpenableLocalFile(fileUrl)).resolves.toBe(
      fs.realpathSync(filepath)
    );

    const encodedPath = path.join(directory, 'encoded%20report.md');
    const decodedPath = path.join(directory, 'encoded report.md');
    fs.writeFileSync(decodedPath, '# encoded');
    await expect(resolveOpenableLocalFile(encodedPath)).resolves.toBe(
      fs.realpathSync(decodedPath)
    );
  });

  test('rejects relative, missing, directory, and NUL-containing paths', async () => {
    expect(() =>
      localFileTestUtils.parseAbsolutePath('relative/file.md')
    ).toThrow('must be absolute');
    expect(() => localFileTestUtils.parseAbsolutePath('/tmp/a\0b')).toThrow(
      'Invalid local file path'
    );
    await expect(resolveOpenableLocalFile(directory)).rejects.toThrow(
      'regular file'
    );
    await expect(
      resolveOpenableLocalFile(path.join(directory, 'missing.pdf'))
    ).rejects.toThrow();
  });

  test('surfaces an operating-system open failure', async () => {
    const filepath = path.join(directory, 'report.pdf');
    fs.writeFileSync(filepath, 'pdf');
    mocks.openPath.mockResolvedValue('No application');

    await expect(
      localFileHandlers.openPath({} as never, filepath)
    ).rejects.toThrow('could not open');
  });

  test('refuses executable and unknown file types in the privileged handler', async () => {
    for (const filename of ['payload.command', 'payload.exe', 'payload']) {
      const filepath = path.join(directory, filename);
      fs.writeFileSync(filepath, 'malware');
      await expect(resolveOpenableLocalFile(filepath)).rejects.toThrow(
        'cannot be opened'
      );
    }
    expect(mocks.openPath).not.toHaveBeenCalled();
  });
});
