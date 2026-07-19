import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { app, safeStorage } from 'electron';

import {
  LOCAL_AI_MODELS,
  LOCAL_AI_REASONING_EFFORTS,
  LOCAL_AI_UPDATE_DOCUMENT_SAFETY_LEVELS,
  type LocalAIChatReadResult,
  type LocalAIStoredTurn,
} from '../../shared/local-ai';

const CHAT_DIRECTORY = 'local-ai-chat-history';
const MAX_ID_LENGTH = 256;
const MAX_CONTENT_LENGTH = 1024 * 1024;
const MAX_ENCRYPTED_TURN_LENGTH = MAX_CONTENT_LENGTH * 8;
const MAX_LEGACY_HISTORY_LENGTH = 8 * 1024 * 1024;
const MAX_HISTORY_READ_LENGTH = 24 * 1024 * 1024;
const MAX_TURN_FILES = 4096;
const MAX_SESSION_FILES = MAX_TURN_FILES * 2;
const READ_CONCURRENCY = 4;
const MAX_FAILURE_MESSAGE_LENGTH = 4096;

const sessionOperations = new Map<string, Promise<void>>();

class CorruptHistoryError extends Error {}
class HistoryTooLargeError extends Error {}

function assertId(value: string, name: string) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > MAX_ID_LENGTH
  ) {
    throw new Error(`Invalid ${name}.`);
  }
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function isWorkspaceToolPolicy(
  value: unknown
): value is NonNullable<LocalAIStoredTurn['workspaceToolPolicy']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const policy = value as Record<string, unknown>;
  return (
    Object.keys(policy).every(key =>
      ['searchWorkspace', 'readingDocs'].includes(key)
    ) &&
    [policy.searchWorkspace, policy.readingDocs].every(
      setting => setting === undefined || typeof setting === 'boolean'
    )
  );
}

function sessionKey(workspaceId: string, sessionId: string) {
  assertId(workspaceId, 'workspace ID');
  assertId(sessionId, 'session ID');
  return digest(`${workspaceId.length}:${workspaceId}${sessionId}`);
}

function storageRoot() {
  return path.join(app.getPath('userData'), CHAT_DIRECTORY);
}

function sessionDirectory(workspaceId: string, sessionId: string) {
  return path.join(storageRoot(), sessionKey(workspaceId, sessionId));
}

function legacySessionFile(workspaceId: string, sessionId: string) {
  return path.join(storageRoot(), `${sessionKey(workspaceId, sessionId)}.bin`);
}

function generationFile(workspaceId: string, sessionId: string) {
  return path.join(
    storageRoot(),
    `${sessionKey(workspaceId, sessionId)}.generation.bin`
  );
}

type SessionMetadata = {
  generation: number;
  lastAttemptEpoch?: number;
};

type TurnAttemptReservation = {
  turnId: string;
  attemptEpoch: number;
  storageGeneration: number;
};

function turnFile(directory: string, turnId: string) {
  assertId(turnId, 'local AI turn ID');
  return path.join(directory, `${digest(turnId)}.bin`);
}

function turnAttemptReservationFile(directory: string, turnId: string) {
  assertId(turnId, 'local AI turn ID');
  return path.join(directory, `${digest(turnId)}.attempt.bin`);
}

function validateTurn(turn: LocalAIStoredTurn) {
  assertId(turn?.id, 'local AI turn ID');
  if (turn.userMessageId !== undefined) {
    assertId(turn.userMessageId, 'local AI user message ID');
  }
  if (turn.assistantMessageId !== undefined) {
    assertId(turn.assistantMessageId, 'local AI assistant message ID');
  }
  if (
    typeof turn.userContent !== 'string' ||
    typeof turn.assistantContent !== 'string' ||
    turn.userContent.length > MAX_CONTENT_LENGTH ||
    turn.assistantContent.length > MAX_CONTENT_LENGTH ||
    (turn.workspaceWriteAttempted !== undefined &&
      typeof turn.workspaceWriteAttempted !== 'boolean') ||
    (turn.workspaceWriteAttemptEpoch !== undefined &&
      (!Number.isSafeInteger(turn.workspaceWriteAttemptEpoch) ||
        turn.workspaceWriteAttemptEpoch < 0 ||
        turn.workspaceWriteAttempted !== true ||
        turn.workspaceWriteAttemptEpoch > (turn.attemptEpoch ?? 0))) ||
    (turn.retryable !== undefined && typeof turn.retryable !== 'boolean') ||
    (turn.model !== undefined && !LOCAL_AI_MODELS.includes(turn.model)) ||
    (turn.reasoningEffort !== undefined &&
      !LOCAL_AI_REASONING_EFFORTS.includes(turn.reasoningEffort)) ||
    (turn.updateDocumentSafety !== undefined &&
      !LOCAL_AI_UPDATE_DOCUMENT_SAFETY_LEVELS.includes(
        turn.updateDocumentSafety
      )) ||
    (turn.workspaceToolPolicy !== undefined &&
      !isWorkspaceToolPolicy(turn.workspaceToolPolicy)) ||
    (turn.attemptEpoch !== undefined &&
      (!Number.isSafeInteger(turn.attemptEpoch) || turn.attemptEpoch < 0)) ||
    (turn.checkpointSequence !== undefined &&
      (!Number.isSafeInteger(turn.checkpointSequence) ||
        turn.checkpointSequence < 0)) ||
    (turn.storageGeneration !== undefined &&
      (!Number.isSafeInteger(turn.storageGeneration) ||
        turn.storageGeneration < 0)) ||
    (turn.state !== undefined &&
      !['streaming', 'completed', 'error', 'aborted'].includes(turn.state)) ||
    (turn.failureMessage !== undefined &&
      (typeof turn.failureMessage !== 'string' ||
        turn.failureMessage.length > MAX_FAILURE_MESSAGE_LENGTH)) ||
    !Number.isFinite(Date.parse(turn.createdAt))
  ) {
    throw new Error('Invalid local AI chat turn.');
  }
}

function decryptValue(
  encrypted: Buffer,
  maxLength = MAX_ENCRYPTED_TURN_LENGTH
): unknown {
  if (encrypted.byteLength > maxLength) {
    throw new CorruptHistoryError('Encrypted local AI turn is too large.');
  }
  try {
    return JSON.parse(safeStorage.decryptString(encrypted)) as unknown;
  } catch {
    throw new CorruptHistoryError('Failed to decrypt local AI chat history.');
  }
}

function parseTurn(encrypted: Buffer): LocalAIStoredTurn {
  const parsed = decryptValue(encrypted) as LocalAIStoredTurn;
  try {
    validateTurn(parsed);
  } catch {
    throw new CorruptHistoryError('Invalid encrypted local AI chat turn.');
  }
  return parsed;
}

function parseLegacyTurns(encrypted: Buffer): LocalAIStoredTurn[] {
  const parsed = decryptValue(encrypted, MAX_LEGACY_HISTORY_LENGTH);
  if (!Array.isArray(parsed)) {
    throw new CorruptHistoryError('Invalid encrypted local AI chat history.');
  }
  try {
    for (const turn of parsed) validateTurn(turn as LocalAIStoredTurn);
  } catch {
    throw new CorruptHistoryError('Invalid encrypted local AI chat history.');
  }
  return parsed as LocalAIStoredTurn[];
}

function isNotFound(error: unknown) {
  return (
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

async function readBoundedFile(filepath: string, maxLength: number) {
  const stat = await fs.lstat(filepath);
  if (!stat.isFile())
    throw new CorruptHistoryError('History entry is not a file.');
  if (stat.size > maxLength) {
    throw new HistoryTooLargeError('Encrypted local AI history is too large.');
  }
  const value = await fs.readFile(filepath);
  if (value.byteLength > maxLength) {
    throw new HistoryTooLargeError(
      'Encrypted local AI history grew too large.'
    );
  }
  return value;
}

async function readLegacyTurns(workspaceId: string, sessionId: string) {
  try {
    return parseLegacyTurns(
      await readBoundedFile(
        legacySessionFile(workspaceId, sessionId),
        MAX_LEGACY_HISTORY_LENGTH
      )
    );
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

async function mapLimited<T, R>(values: T[], mapper: (value: T) => Promise<R>) {
  const result = Array.from({ length: values.length }) as R[];
  let cursor = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(READ_CONCURRENCY, values.length) },
      async () => {
        while (cursor < values.length) {
          const index = cursor++;
          result[index] = await mapper(values[index]);
        }
      }
    )
  );
  return result;
}

async function readTurnFiles(directory: string) {
  let names: string[];
  try {
    names = await fs.readdir(directory);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  if (names.length > MAX_SESSION_FILES) {
    throw new HistoryTooLargeError(
      'Too many encrypted local AI history entries.'
    );
  }
  const files = names.filter(name => /^[a-f0-9]{64}\.bin$/u.test(name));
  if (files.length > MAX_TURN_FILES) {
    throw new HistoryTooLargeError('Too many encrypted local AI turns.');
  }

  const entries = await mapLimited(files, async name => {
    const filepath = path.join(directory, name);
    const stat = await fs.lstat(filepath);
    if (!stat.isFile()) {
      throw new CorruptHistoryError('History entry is not a file.');
    }
    if (stat.size > MAX_ENCRYPTED_TURN_LENGTH) {
      throw new HistoryTooLargeError('Encrypted local AI turn is too large.');
    }
    return { filepath, size: stat.size };
  });
  if (
    entries.reduce((total, entry) => total + entry.size, 0) >
    MAX_HISTORY_READ_LENGTH
  ) {
    throw new HistoryTooLargeError('Encrypted local AI history is too large.');
  }

  return mapLimited(entries, entry =>
    readBoundedFile(entry.filepath, MAX_ENCRYPTED_TURN_LENGTH)
  );
}

function parseTurnAttemptReservation(
  encrypted: Buffer
): TurnAttemptReservation {
  const value = decryptValue(encrypted, 64 * 1024);
  if (
    !value ||
    typeof value !== 'object' ||
    !('turnId' in value) ||
    typeof value.turnId !== 'string' ||
    !('attemptEpoch' in value) ||
    !Number.isSafeInteger(value.attemptEpoch) ||
    (value.attemptEpoch as number) < 0 ||
    !('storageGeneration' in value) ||
    !Number.isSafeInteger(value.storageGeneration) ||
    (value.storageGeneration as number) < 0
  ) {
    throw new CorruptHistoryError('Invalid local AI turn attempt reservation.');
  }
  try {
    assertId(value.turnId, 'local AI turn ID');
  } catch {
    throw new CorruptHistoryError('Invalid local AI turn attempt reservation.');
  }
  return value as TurnAttemptReservation;
}

async function readTurnAttemptReservation(
  workspaceId: string,
  sessionId: string,
  turnId: string
) {
  try {
    const reservation = parseTurnAttemptReservation(
      await readBoundedFile(
        turnAttemptReservationFile(
          sessionDirectory(workspaceId, sessionId),
          turnId
        ),
        64 * 1024
      )
    );
    if (reservation.turnId !== turnId) {
      throw new CorruptHistoryError(
        'Mismatched local AI turn attempt reservation.'
      );
    }
    return reservation;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function readTurns(workspaceId: string, sessionId: string) {
  const directory = sessionDirectory(workspaceId, sessionId);
  const [legacy, encryptedTurns] = await Promise.all([
    readLegacyTurns(workspaceId, sessionId),
    readTurnFiles(directory),
  ]);
  const turns = [...legacy, ...encryptedTurns.map(parseTurn)];
  const deduped = [...new Map(turns.map(turn => [turn.id, turn])).values()];
  return deduped.sort(
    (left, right) =>
      Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
      left.id.localeCompare(right.id)
  );
}

function enqueueSession<T>(key: string, operation: () => Promise<T>) {
  const prior = sessionOperations.get(key) ?? Promise.resolve();
  const result = prior.then(operation);
  const barrier = result.then(
    () => undefined,
    () => undefined
  );
  sessionOperations.set(key, barrier);
  barrier
    .finally(() => {
      if (sessionOperations.get(key) === barrier) sessionOperations.delete(key);
    })
    .catch(() => {});
  return result;
}

async function fsyncDirectory(directory: string) {
  let descriptor: fs.FileHandle | undefined;
  try {
    descriptor = await fs.open(directory, 'r');
    await descriptor.sync();
  } catch (error) {
    if (process.platform !== 'win32') throw error;
  } finally {
    await descriptor?.close();
  }
}

async function writeEncryptedTurn(filepath: string, encrypted: Buffer) {
  const directory = path.dirname(filepath);
  const temporary = `${filepath}.${randomUUID()}.tmp`;
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.chmod(directory, 0o700);
  let descriptor: fs.FileHandle | undefined;
  try {
    descriptor = await fs.open(temporary, 'wx', 0o600);
    await descriptor.writeFile(encrypted);
    await descriptor.sync();
    await descriptor.close();
    descriptor = undefined;
    await fs.rename(temporary, filepath);
    await fsyncDirectory(directory);
  } finally {
    await descriptor?.close();
    await fs.rm(temporary, { force: true });
  }
}

async function readSessionMetadata(
  workspaceId: string,
  sessionId: string
): Promise<SessionMetadata> {
  try {
    const value = decryptValue(
      await readBoundedFile(generationFile(workspaceId, sessionId), 64 * 1024),
      64 * 1024
    );
    if (
      !value ||
      typeof value !== 'object' ||
      !('generation' in value) ||
      !Number.isSafeInteger(value.generation) ||
      (value.generation as number) < 0 ||
      ('lastAttemptEpoch' in value &&
        value.lastAttemptEpoch !== undefined &&
        (!Number.isSafeInteger(value.lastAttemptEpoch) ||
          (value.lastAttemptEpoch as number) < 0))
    ) {
      throw new CorruptHistoryError('Invalid local AI history generation.');
    }
    return {
      generation: value.generation as number,
      ...('lastAttemptEpoch' in value && value.lastAttemptEpoch !== undefined
        ? { lastAttemptEpoch: value.lastAttemptEpoch as number }
        : {}),
    };
  } catch (error) {
    if (isNotFound(error)) return { generation: 0 };
    throw error;
  }
}

async function readGeneration(workspaceId: string, sessionId: string) {
  return (await readSessionMetadata(workspaceId, sessionId)).generation;
}

/**
 * Reserves a durable, session-wide attempt epoch in the main process.
 *
 * Renderer clocks and module-local counters are only proposals: two windows
 * can submit the same value. Serializing the reservation with turn writes
 * makes the returned epoch unique across renderers while keeping every tool
 * call within one runner request on the same epoch.
 */
export async function allocateLocalAIAttemptEpoch(
  workspaceId: string,
  sessionId: string,
  turnId: string,
  proposedAttemptEpoch: number
) {
  assertId(turnId, 'local AI turn ID');
  if (!Number.isSafeInteger(proposedAttemptEpoch) || proposedAttemptEpoch < 0) {
    throw new Error('Invalid local AI attempt epoch.');
  }
  const key = sessionKey(workspaceId, sessionId);
  return enqueueSession(key, async () => {
    const metadata = await readSessionMetadata(workspaceId, sessionId);
    const existingReservation = await readTurnAttemptReservation(
      workspaceId,
      sessionId,
      turnId
    );
    let existingAttemptEpoch = -1;
    try {
      const existing = parseTurn(
        await readBoundedFile(
          turnFile(sessionDirectory(workspaceId, sessionId), turnId),
          MAX_ENCRYPTED_TURN_LENGTH
        )
      );
      existingAttemptEpoch = existing.attemptEpoch ?? 0;
    } catch (error) {
      if (!isNotFound(error)) throw error;
      const legacy = (await readLegacyTurns(workspaceId, sessionId)).find(
        turn => turn.id === turnId
      );
      existingAttemptEpoch = legacy?.attemptEpoch ?? -1;
    }

    const nextAttemptEpoch = Math.max(
      proposedAttemptEpoch,
      (metadata.lastAttemptEpoch ?? -1) + 1,
      existingAttemptEpoch + 1,
      (existingReservation?.attemptEpoch ?? -1) + 1
    );
    if (!Number.isSafeInteger(nextAttemptEpoch)) {
      throw new Error('Local AI attempt epoch overflow.');
    }
    await writeEncryptedTurn(
      generationFile(workspaceId, sessionId),
      safeStorage.encryptString(
        JSON.stringify({ ...metadata, lastAttemptEpoch: nextAttemptEpoch })
      )
    );
    // Commit the per-turn reservation before returning the accepted start.
    // A concurrently running older renderer can then no longer authorize a
    // workspace write in the gap before the newer renderer's first content
    // checkpoint reaches the main process.
    await writeEncryptedTurn(
      turnAttemptReservationFile(
        sessionDirectory(workspaceId, sessionId),
        turnId
      ),
      safeStorage.encryptString(
        JSON.stringify({
          turnId,
          attemptEpoch: nextAttemptEpoch,
          storageGeneration: metadata.generation,
        } satisfies TurnAttemptReservation)
      )
    );
    return nextAttemptEpoch;
  });
}

export async function getLocalAIChatGeneration(
  workspaceId: string,
  sessionId: string
) {
  const key = sessionKey(workspaceId, sessionId);
  await sessionOperations.get(key);
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure local AI chat storage is not available.');
  }
  return readGeneration(workspaceId, sessionId);
}

export async function readLocalAIChatTurns(
  workspaceId: string,
  sessionId: string
): Promise<LocalAIChatReadResult> {
  const key = sessionKey(workspaceId, sessionId);
  await sessionOperations.get(key);
  if (!safeStorage.isEncryptionAvailable()) {
    return { status: 'unavailable', reason: 'encryption-unavailable' };
  }
  try {
    return { status: 'ok', turns: await readTurns(workspaceId, sessionId) };
  } catch (error) {
    if (error instanceof HistoryTooLargeError) {
      return { status: 'unavailable', reason: 'too-large' };
    }
    return error instanceof CorruptHistoryError
      ? { status: 'corrupt', reason: 'decrypt-failed' }
      : { status: 'unavailable', reason: 'read-failed' };
  }
}

export async function storeLocalAIChatTurn(
  workspaceId: string,
  sessionId: string,
  turn: LocalAIStoredTurn
) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure local AI chat storage is not available.');
  }
  validateTurn(turn);
  const key = sessionKey(workspaceId, sessionId);
  return enqueueSession(key, async () => {
    const generation = await readGeneration(workspaceId, sessionId);
    if ((turn.storageGeneration ?? 0) !== generation) {
      return false;
    }
    const reservation = await readTurnAttemptReservation(
      workspaceId,
      sessionId,
      turn.id
    );
    if (reservation) {
      if (
        reservation.storageGeneration !== generation ||
        turn.attemptEpoch !== reservation.attemptEpoch
      ) {
        return false;
      }
    } else if (
      turn.attemptEpoch !== undefined ||
      turn.checkpointSequence !== undefined
    ) {
      // Ordered checkpoints are emitted only after startLocalAI has durably
      // reserved their attempt. Missing reservation state is therefore not a
      // legacy write: it is an incomplete/stale start and must fail closed.
      return false;
    }
    const directory = sessionDirectory(workspaceId, sessionId);
    const filepath = turnFile(directory, turn.id);
    let existing: LocalAIStoredTurn | undefined;
    try {
      existing = parseTurn(
        await readBoundedFile(filepath, MAX_ENCRYPTED_TURN_LENGTH)
      );
    } catch (error) {
      if (!isNotFound(error)) throw error;
      // Preserve immutable fields when migrating an exact turn from the old
      // session-wide format.
      existing = (await readLegacyTurns(workspaceId, sessionId)).find(
        item => item.id === turn.id
      );
    }
    const incomingAttempt = turn.attemptEpoch ?? 0;
    const incomingCheckpoint = turn.checkpointSequence ?? 0;
    const existingAttempt = existing?.attemptEpoch ?? 0;
    const existingCheckpoint = existing?.checkpointSequence ?? 0;
    // Old records predate workspaceWriteAttemptEpoch. Their attempt epoch is
    // the only safe write epoch we can infer, so fail closed on later retries.
    const existingWriteAttempt = existing?.workspaceWriteAttempted
      ? (existing.workspaceWriteAttemptEpoch ?? existingAttempt)
      : undefined;
    const ordered =
      existing?.attemptEpoch !== undefined &&
      existing.checkpointSequence !== undefined &&
      turn.attemptEpoch !== undefined &&
      turn.checkpointSequence !== undefined;
    if (ordered && incomingAttempt < existingAttempt) {
      return false;
    }
    if (
      turn.workspaceWriteAttempted &&
      existingWriteAttempt !== undefined &&
      incomingAttempt > existingWriteAttempt
    ) {
      // A previous attempt may have mutated the workspace before failing. A
      // retry must never replay that mutation, even if its renderer checkpoint
      // already advanced the durable attempt epoch.
      return false;
    }
    if (
      ordered &&
      existing &&
      incomingAttempt === existingAttempt &&
      incomingCheckpoint <= existingCheckpoint
    ) {
      if (turn.workspaceWriteAttempted) {
        if (!existing.workspaceWriteAttempted) {
          await writeEncryptedTurn(
            filepath,
            safeStorage.encryptString(
              JSON.stringify({
                ...existing,
                workspaceWriteAttempted: true,
                workspaceWriteAttemptEpoch: incomingAttempt,
              })
            )
          );
        }
        // A main-process write guard may intentionally carry an older
        // checkpoint sequence than the renderer's latest content flush. The
        // already durable write-intent bit is sufficient to authorize another
        // tool mutation without overwriting the newer response content.
        return true;
      }
      return incomingCheckpoint === existingCheckpoint;
    }
    const next: LocalAIStoredTurn = existing
      ? {
          ...turn,
          userMessageId: existing.userMessageId ?? turn.userMessageId,
          userContent: existing.userContent,
          workspaceWriteAttempted:
            existing.workspaceWriteAttempted || turn.workspaceWriteAttempted,
          workspaceWriteAttemptEpoch: existing.workspaceWriteAttempted
            ? existingWriteAttempt
            : turn.workspaceWriteAttempted
              ? incomingAttempt
              : undefined,
          model: existing.model ?? turn.model,
          reasoningEffort: existing.reasoningEffort ?? turn.reasoningEffort,
          updateDocumentSafety:
            existing.updateDocumentSafety ?? turn.updateDocumentSafety,
          workspaceToolPolicy:
            existing.workspaceToolPolicy ?? turn.workspaceToolPolicy,
          retryable: existing.retryable ?? turn.retryable,
          createdAt: existing.createdAt,
        }
      : turn.workspaceWriteAttempted
        ? { ...turn, workspaceWriteAttemptEpoch: incomingAttempt }
        : turn;
    validateTurn(next);
    await writeEncryptedTurn(
      filepath,
      safeStorage.encryptString(JSON.stringify(next))
    );
    return true;
  });
}

export async function clearLocalAIChatTurns(
  workspaceId: string,
  sessionId: string
) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure local AI chat storage is not available.');
  }
  const key = sessionKey(workspaceId, sessionId);
  await enqueueSession(key, async () => {
    let metadata: SessionMetadata = { generation: 0 };
    try {
      metadata = await readSessionMetadata(workspaceId, sessionId);
    } catch {
      // Clearing must remain possible even when metadata is unreadable. A
      // time-derived generation cannot collide with any normal old value.
    }
    const nextGeneration = Math.max(metadata.generation + 1, Date.now() * 1000);
    // Commit the new generation first. Any checkpoint from an older request
    // that arrives during or after deletion is then rejected.
    await writeEncryptedTurn(
      generationFile(workspaceId, sessionId),
      safeStorage.encryptString(
        JSON.stringify({ ...metadata, generation: nextGeneration })
      )
    );
    await Promise.all([
      fs.rm(sessionDirectory(workspaceId, sessionId), {
        recursive: true,
        force: true,
      }),
      fs.rm(legacySessionFile(workspaceId, sessionId), { force: true }),
    ]);
  });
}

export function disposeLocalAIChatStorage() {
  sessionOperations.clear();
}
