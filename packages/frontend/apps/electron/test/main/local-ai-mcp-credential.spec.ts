import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  available: true,
  values: new Map<string, unknown>(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/test-user-data' },
  safeStorage: {
    isEncryptionAvailable: () => mocks.available,
    encryptString: (value: string) => Buffer.from(`encrypted:${value}`),
    decryptString: (value: Buffer) => {
      const text = value.toString();
      if (!text.startsWith('encrypted:')) throw new Error('invalid cipher');
      return text.slice('encrypted:'.length);
    },
  },
}));

vi.mock('../../src/main/shared-storage/json-file', () => ({
  PersistentJSONFileStorage: class {
    get(key: string) {
      return mocks.values.get(key);
    }
    set(key: string, value: unknown) {
      mocks.values.set(key, value);
    }
    del(key: string) {
      mocks.values.delete(key);
    }
    dispose() {}
  },
}));

beforeEach(() => {
  mocks.available = true;
  mocks.values.clear();
  vi.resetModules();
});

describe('local AI MCP credential storage', () => {
  test('encrypts credentials and never exposes them through has()', async () => {
    const storage =
      await import('../../src/main/local-ai/mcp-credential-storage');
    const endpoint = 'https://affine.example/api/workspaces/workspace-1/mcp';

    storage.storeMcpCredential('workspace-1', endpoint, 'mcp-secret', {
      accessMode: 'READ_WRITE',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });

    expect(mocks.values.get('workspace-1')).not.toContain('mcp-secret');
    expect(storage.hasMcpCredential('workspace-1', endpoint)).toBe(true);
    expect(storage.readMcpCredential('workspace-1', endpoint)).toBe(
      'mcp-secret'
    );
    expect(
      storage.readMcpCredential(
        'workspace-1',
        'https://attacker.example/api/workspaces/workspace-1/mcp'
      )
    ).toBeNull();

    storage.clearMcpCredential('workspace-1');
    expect(storage.hasMcpCredential('workspace-1', endpoint)).toBe(false);
  });

  test('refuses to store a token without OS encryption', async () => {
    mocks.available = false;
    const storage =
      await import('../../src/main/local-ai/mcp-credential-storage');

    expect(() =>
      storage.storeMcpCredential(
        'workspace-1',
        'https://affine.example/api/workspaces/workspace-1/mcp',
        'mcp-secret',
        {
          accessMode: 'READ_WRITE',
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        }
      )
    ).toThrow('Secure MCP credential storage is not available.');
    expect(mocks.values.size).toBe(0);
  });

  test('rejects non-loopback plaintext MCP endpoints', async () => {
    const storage =
      await import('../../src/main/local-ai/mcp-credential-storage');

    expect(() =>
      storage.storeMcpCredential(
        'workspace-1',
        'http://affine.example/api/workspaces/workspace-1/mcp',
        'mcp-secret',
        {
          accessMode: 'READ_WRITE',
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        }
      )
    ).toThrow('MCP endpoint must use HTTPS');
  });

  test('removes legacy and expired credentials so they can be reissued', async () => {
    const storage =
      await import('../../src/main/local-ai/mcp-credential-storage');
    const endpoint = 'https://affine.example/api/workspaces/workspace-1/mcp';
    const encrypt = (value: unknown) =>
      Buffer.from(`encrypted:${JSON.stringify(value)}`).toString('base64');

    mocks.values.set(
      'workspace-1',
      encrypt({ endpoint, token: 'legacy-read-only' })
    );
    expect(storage.hasMcpCredential('workspace-1', endpoint)).toBe(false);
    expect(mocks.values.has('workspace-1')).toBe(false);

    storage.storeMcpCredential('workspace-1', endpoint, 'expired', {
      accessMode: 'READ_WRITE',
      expiresAt: new Date(0).toISOString(),
    });
    expect(storage.readMcpCredential('workspace-1', endpoint)).toBeNull();
    expect(mocks.values.has('workspace-1')).toBe(false);
  });
});
