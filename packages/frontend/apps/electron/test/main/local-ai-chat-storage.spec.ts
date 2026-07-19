import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  available: true,
  userData: '',
}));

vi.mock('electron', () => {
  const xorCipher = (value: Buffer) =>
    Buffer.from(value.map(byte => byte ^ 0xa5));
  return {
    app: { getPath: () => mocks.userData },
    safeStorage: {
      isEncryptionAvailable: () => mocks.available,
      encryptString: (value: string) => xorCipher(Buffer.from(value, 'utf8')),
      decryptString: (value: Buffer) => xorCipher(value).toString('utf8'),
    },
  };
});

beforeEach(() => {
  mocks.available = true;
  mocks.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'affine-chat-test-'));
  vi.resetModules();
});

afterEach(() => {
  fs.rmSync(mocks.userData, { recursive: true, force: true });
});

describe('local AI chat storage', () => {
  test('atomically encrypts turns and updates only an exact turn ID', async () => {
    const storage = await import('../../src/main/local-ai/chat-storage');
    const first = {
      id: 'submission-1',
      userMessageId: 'submission-1',
      assistantMessageId: 'response-1',
      userContent: 'question',
      assistantContent: 'partial answer',
      workspaceWriteAttempted: true,
      createdAt: new Date().toISOString(),
    };
    await storage.storeLocalAIChatTurn('workspace-1', 'session-1', first);

    const root = path.join(mocks.userData, 'local-ai-chat-history');
    const sessionDirectory = path.join(root, fs.readdirSync(root)[0]);
    const files = fs.readdirSync(sessionDirectory);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{64}\.bin$/u);
    const filepath = path.join(sessionDirectory, files[0]);
    const ciphertext = fs.readFileSync(filepath, 'utf8');
    expect(ciphertext).not.toContain('partial answer');
    if (process.platform !== 'win32') {
      expect(fs.statSync(filepath).mode & 0o777).toBe(0o600);
    }
    expect(
      await storage.readLocalAIChatTurns('workspace-1', 'session-1')
    ).toEqual({
      status: 'ok',
      turns: [{ ...first, workspaceWriteAttemptEpoch: 0 }],
    });

    const updated = {
      ...first,
      userContent: 'unexpected replacement question',
      assistantContent: 'complete answer',
      workspaceWriteAttempted: false,
      createdAt: new Date(Date.now() + 1000).toISOString(),
    };
    await storage.storeLocalAIChatTurn('workspace-1', 'session-1', updated);
    const second = {
      ...first,
      id: 'submission-2',
      assistantContent: 'second answer',
    };
    await storage.storeLocalAIChatTurn('workspace-1', 'session-1', second);
    expect(fs.readdirSync(sessionDirectory)).toHaveLength(2);
    expect(
      await storage.readLocalAIChatTurns('workspace-1', 'session-1')
    ).toEqual({
      status: 'ok',
      turns: [
        {
          ...updated,
          userContent: first.userContent,
          workspaceWriteAttempted: true,
          workspaceWriteAttemptEpoch: 0,
          createdAt: first.createdAt,
        },
        { ...second, workspaceWriteAttemptEpoch: 0 },
      ],
    });

    await storage.clearLocalAIChatTurns('workspace-1', 'session-1');
    expect(
      await storage.readLocalAIChatTurns('workspace-1', 'session-1')
    ).toEqual({ status: 'ok', turns: [] });
  });

  test('retains more than fifty turns without silently discarding the only copy', async () => {
    const storage = await import('../../src/main/local-ai/chat-storage');
    const createdAt = new Date().toISOString();
    for (let index = 0; index < 75; index++) {
      await storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        id: `turn-${index.toString().padStart(2, '0')}`,
        userContent: `question ${index}`,
        assistantContent: `answer ${index}`,
        createdAt,
      });
    }

    const result = await storage.readLocalAIChatTurns(
      'workspace-1',
      'session-1'
    );
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.turns).toHaveLength(75);
      expect(result.turns.map(turn => turn.id)).toContain('turn-00');
      expect(result.turns.map(turn => turn.id)).toContain('turn-74');
    }
  });

  test('does not expose chat content without OS encryption', async () => {
    mocks.available = false;
    const storage = await import('../../src/main/local-ai/chat-storage');
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        id: 'turn-1',
        userContent: 'question',
        assistantContent: 'answer',
        createdAt: new Date().toISOString(),
      })
    ).rejects.toThrow('Secure local AI chat storage is not available.');
    await expect(
      storage.readLocalAIChatTurns('workspace-1', 'session-1')
    ).resolves.toEqual({
      status: 'unavailable',
      reason: 'encryption-unavailable',
    });
  });

  test('preserves corrupt ciphertext instead of overwriting it', async () => {
    const storage = await import('../../src/main/local-ai/chat-storage');
    await storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
      id: 'turn-1',
      userContent: 'question',
      assistantContent: 'answer',
      createdAt: new Date().toISOString(),
    });
    const root = path.join(mocks.userData, 'local-ai-chat-history');
    const directory = path.join(root, fs.readdirSync(root)[0]);
    const filepath = path.join(directory, fs.readdirSync(directory)[0]);
    fs.writeFileSync(filepath, 'corrupt');

    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        id: 'turn-1',
        userContent: 'new question',
        assistantContent: 'new answer',
        createdAt: new Date().toISOString(),
      })
    ).rejects.toThrow();
    expect(fs.readFileSync(filepath, 'utf8')).toBe('corrupt');
    await expect(
      storage.readLocalAIChatTurns('workspace-1', 'session-1')
    ).resolves.toEqual({ status: 'corrupt', reason: 'decrypt-failed' });
  });

  test('a clear generation rejects delayed checkpoints and permits a new generation', async () => {
    const storage = await import('../../src/main/local-ai/chat-storage');
    const oldTurn = {
      id: 'turn-1',
      userContent: 'question',
      assistantContent: 'old partial',
      attemptEpoch: 100,
      checkpointSequence: 1,
      storageGeneration: 0,
      state: 'streaming' as const,
      createdAt: new Date().toISOString(),
    };
    await expect(
      storage.allocateLocalAIAttemptEpoch(
        'workspace-1',
        'session-1',
        oldTurn.id,
        oldTurn.attemptEpoch
      )
    ).resolves.toBe(oldTurn.attemptEpoch);
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', oldTurn)
    ).resolves.toBe(true);

    await storage.clearLocalAIChatTurns('workspace-1', 'session-1');
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        ...oldTurn,
        assistantContent: 'late old flush',
        checkpointSequence: 2,
      })
    ).resolves.toBe(false);
    await expect(
      storage.readLocalAIChatTurns('workspace-1', 'session-1')
    ).resolves.toEqual({ status: 'ok', turns: [] });

    const generation = await storage.getLocalAIChatGeneration(
      'workspace-1',
      'session-1'
    );
    await expect(
      storage.allocateLocalAIAttemptEpoch(
        'workspace-1',
        'session-1',
        oldTurn.id,
        200
      )
    ).resolves.toBe(200);
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        ...oldTurn,
        assistantContent: 'new answer',
        attemptEpoch: 200,
        storageGeneration: generation,
        state: 'completed',
      })
    ).resolves.toBe(true);
  });

  test('rejects stale attempt and checkpoint writes without overwriting newer content', async () => {
    const storage = await import('../../src/main/local-ai/chat-storage');
    const base = {
      id: 'turn-1',
      userContent: 'question',
      assistantContent: 'new answer',
      attemptEpoch: 200,
      checkpointSequence: 2,
      storageGeneration: 0,
      state: 'completed' as const,
      createdAt: new Date().toISOString(),
    };
    await expect(
      storage.allocateLocalAIAttemptEpoch(
        'workspace-1',
        'session-1',
        base.id,
        base.attemptEpoch
      )
    ).resolves.toBe(base.attemptEpoch);
    await storage.storeLocalAIChatTurn('workspace-1', 'session-1', base);
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        ...base,
        assistantContent: 'late older attempt',
        attemptEpoch: 100,
        checkpointSequence: 99,
      })
    ).resolves.toBe(false);
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        ...base,
        assistantContent: 'late checkpoint',
        checkpointSequence: 1,
      })
    ).resolves.toBe(false);
    const result = await storage.readLocalAIChatTurns(
      'workspace-1',
      'session-1'
    );
    expect(result).toEqual({ status: 'ok', turns: [base] });
  });

  test('atomically allocates unique ordered attempt epochs for competing renderers', async () => {
    const storage = await import('../../src/main/local-ai/chat-storage');
    const allocated = await Promise.all([
      storage.allocateLocalAIAttemptEpoch(
        'workspace-1',
        'session-1',
        'shared-turn',
        1000
      ),
      storage.allocateLocalAIAttemptEpoch(
        'workspace-1',
        'session-1',
        'shared-turn',
        1000
      ),
    ]);

    expect(allocated).toEqual([1000, 1001]);
    await expect(
      storage.allocateLocalAIAttemptEpoch(
        'workspace-1',
        'session-1',
        'shared-turn',
        999
      )
    ).resolves.toBe(1002);

    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        id: 'shared-turn',
        userContent: 'question',
        assistantContent: 'first attempt',
        attemptEpoch: 1002,
        checkpointSequence: 1,
        storageGeneration: 0,
        workspaceWriteAttempted: true,
        createdAt: new Date().toISOString(),
      })
    ).resolves.toBe(true);
    const afterRestartStyleReservation =
      await storage.allocateLocalAIAttemptEpoch(
        'workspace-1',
        'session-1',
        'shared-turn',
        1000
      );
    expect(afterRestartStyleReservation).toBe(1003);
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        id: 'shared-turn',
        userContent: 'question',
        assistantContent: 'second attempt',
        attemptEpoch: afterRestartStyleReservation,
        checkpointSequence: 0,
        storageGeneration: 0,
        workspaceWriteAttempted: true,
        createdAt: new Date().toISOString(),
      })
    ).resolves.toBe(false);
  });

  test('a newer reservation rejects an older renderer before either renderer checkpoint exists', async () => {
    const storage = await import('../../src/main/local-ai/chat-storage');
    const createdAt = new Date().toISOString();
    const firstAttempt = await storage.allocateLocalAIAttemptEpoch(
      'workspace-1',
      'session-1',
      'shared-turn-window',
      100
    );
    const secondAttempt = await storage.allocateLocalAIAttemptEpoch(
      'workspace-1',
      'session-1',
      'shared-turn-window',
      100
    );
    expect([firstAttempt, secondAttempt]).toEqual([100, 101]);

    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        id: 'shared-turn-window',
        userContent: 'replace the page',
        assistantContent: '',
        attemptEpoch: firstAttempt,
        checkpointSequence: 0,
        storageGeneration: 0,
        workspaceWriteAttempted: true,
        createdAt,
      })
    ).resolves.toBe(false);
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        id: 'shared-turn-window',
        userContent: 'replace the page',
        assistantContent: '',
        attemptEpoch: secondAttempt,
        checkpointSequence: 0,
        storageGeneration: 0,
        workspaceWriteAttempted: true,
        createdAt,
      })
    ).resolves.toBe(true);
  });

  test('requires a reservation for ordered checkpoints while preserving unversioned legacy turns', async () => {
    const storage = await import('../../src/main/local-ai/chat-storage');
    const legacy = {
      id: 'legacy-turn-without-reservation',
      userContent: 'legacy question',
      assistantContent: 'legacy answer',
      createdAt: new Date().toISOString(),
    };
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', legacy)
    ).resolves.toBe(true);
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        ...legacy,
        assistantContent: 'unreserved ordered overwrite',
        attemptEpoch: 10,
        checkpointSequence: 1,
        storageGeneration: 0,
      })
    ).resolves.toBe(false);
    await expect(
      storage.readLocalAIChatTurns('workspace-1', 'session-1')
    ).resolves.toEqual({ status: 'ok', turns: [legacy] });
  });

  test('accepts repeated stale write guards without replacing newer content', async () => {
    const storage = await import('../../src/main/local-ai/chat-storage');
    const base = {
      id: 'turn-repeated-write',
      userContent: 'replace two occurrences',
      assistantContent: 'newer renderer checkpoint',
      attemptEpoch: 200,
      checkpointSequence: 2,
      storageGeneration: 0,
      state: 'streaming' as const,
      createdAt: new Date().toISOString(),
    };
    await expect(
      storage.allocateLocalAIAttemptEpoch(
        'workspace-1',
        'session-1',
        base.id,
        base.attemptEpoch
      )
    ).resolves.toBe(base.attemptEpoch);
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', base)
    ).resolves.toBe(true);

    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        ...base,
        assistantContent: 'older main checkpoint',
        checkpointSequence: 0,
        workspaceWriteAttempted: true,
      })
    ).resolves.toBe(true);
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        ...base,
        assistantContent: 'another older main checkpoint',
        checkpointSequence: 1,
        workspaceWriteAttempted: true,
      })
    ).resolves.toBe(true);
    await expect(
      storage.readLocalAIChatTurns('workspace-1', 'session-1')
    ).resolves.toEqual({
      status: 'ok',
      turns: [
        {
          ...base,
          workspaceWriteAttempted: true,
          workspaceWriteAttemptEpoch: 200,
        },
      ],
    });
  });

  test('atomically rejects a retry write after an earlier attempt mutated the workspace', async () => {
    const storage = await import('../../src/main/local-ai/chat-storage');
    const base = {
      id: 'turn-retry-write',
      userContent: 'replace text',
      assistantContent: 'first attempt',
      attemptEpoch: 100,
      checkpointSequence: 1,
      storageGeneration: 0,
      state: 'streaming' as const,
      model: 'gpt-5.6-luna' as const,
      reasoningEffort: 'high' as const,
      updateDocumentSafety: 'strict' as const,
      workspaceToolPolicy: {
        searchWorkspace: false,
        readingDocs: true,
      },
      createdAt: new Date().toISOString(),
    };

    await expect(
      storage.allocateLocalAIAttemptEpoch(
        'workspace-1',
        'session-1',
        base.id,
        base.attemptEpoch
      )
    ).resolves.toBe(base.attemptEpoch);
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', base)
    ).resolves.toBe(true);
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        ...base,
        checkpointSequence: 0,
        workspaceWriteAttempted: true,
      })
    ).resolves.toBe(true);
    await expect(
      storage.allocateLocalAIAttemptEpoch(
        'workspace-1',
        'session-1',
        base.id,
        200
      )
    ).resolves.toBe(200);

    // The renderer may persist newer retry output before the main process sees
    // its next tool call. The original write epoch must survive that merge.
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        ...base,
        assistantContent: 'retry output',
        attemptEpoch: 200,
        checkpointSequence: 2,
        model: 'gpt-5.6-sol',
        reasoningEffort: 'low',
        updateDocumentSafety: 'unrestricted',
        workspaceToolPolicy: {
          searchWorkspace: true,
          readingDocs: false,
        },
      })
    ).resolves.toBe(true);
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        ...base,
        assistantContent: 'stale main retry checkpoint',
        attemptEpoch: 200,
        checkpointSequence: 0,
        workspaceWriteAttempted: true,
      })
    ).resolves.toBe(false);

    await expect(
      storage.readLocalAIChatTurns('workspace-1', 'session-1')
    ).resolves.toEqual({
      status: 'ok',
      turns: [
        {
          ...base,
          assistantContent: 'retry output',
          attemptEpoch: 200,
          checkpointSequence: 2,
          workspaceWriteAttempted: true,
          workspaceWriteAttemptEpoch: 100,
        },
      ],
    });
  });

  test('rejects malformed persisted workspace tool policy', async () => {
    const storage = await import('../../src/main/local-ai/chat-storage');
    await expect(
      storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
        id: 'turn-invalid-policy',
        userContent: 'question',
        assistantContent: 'answer',
        workspaceToolPolicy: {
          searchWorkspace: 'yes',
        } as never,
        createdAt: new Date().toISOString(),
      })
    ).rejects.toThrow('Invalid local AI chat turn.');
  });

  test('reports oversized history as unavailable without deleting it', async () => {
    const storage = await import('../../src/main/local-ai/chat-storage');
    await storage.storeLocalAIChatTurn('workspace-1', 'session-1', {
      id: 'turn-1',
      userContent: 'question',
      assistantContent: 'answer',
      createdAt: new Date().toISOString(),
    });
    const root = path.join(mocks.userData, 'local-ai-chat-history');
    const directory = path.join(
      root,
      fs.readdirSync(root).find(name => !name.endsWith('.bin')) as string
    );
    const filepath = path.join(directory, fs.readdirSync(directory)[0]);
    fs.truncateSync(filepath, 8 * 1024 * 1024 + 1);

    await expect(
      storage.readLocalAIChatTurns('workspace-1', 'session-1')
    ).resolves.toEqual({ status: 'unavailable', reason: 'too-large' });
    expect(fs.statSync(filepath).size).toBe(8 * 1024 * 1024 + 1);
  });
});
