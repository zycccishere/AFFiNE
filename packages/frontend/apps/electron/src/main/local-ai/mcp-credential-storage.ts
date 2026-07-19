import path from 'node:path';

import { app, safeStorage } from 'electron';

import { PersistentJSONFileStorage } from '../shared-storage/json-file';
import { normalizeMcpEndpoint } from './mcp-client';

const CREDENTIAL_FILENAME = 'local-ai-mcp-credentials.json';
const MAX_WORKSPACE_ID_LENGTH = 256;
const MAX_TOKEN_LENGTH = 16 * 1024;

type StoredCredential = {
  version: 2;
  endpoint: string;
  token: string;
  accessMode: 'READ_WRITE';
  expiresAt: string;
};

export type McpCredentialMetadata = Pick<
  StoredCredential,
  'accessMode' | 'expiresAt'
>;

let credentialStorage: PersistentJSONFileStorage | undefined;

function storage() {
  return (credentialStorage ??= new PersistentJSONFileStorage(
    path.join(app.getPath('userData'), CREDENTIAL_FILENAME)
  ));
}

function assertSecureStorage() {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure MCP credential storage is not available.');
  }
}

function assertWorkspaceId(workspaceId: string) {
  if (
    typeof workspaceId !== 'string' ||
    !workspaceId.trim() ||
    workspaceId.length > MAX_WORKSPACE_ID_LENGTH
  ) {
    throw new Error('Invalid workspace ID.');
  }
}

export function storeMcpCredential(
  workspaceId: string,
  mcpEndpoint: string,
  token: string,
  metadata: McpCredentialMetadata
) {
  assertSecureStorage();
  assertWorkspaceId(workspaceId);
  const endpoint = normalizeMcpEndpoint(mcpEndpoint, workspaceId);
  const normalizedToken = token?.trim();
  if (!normalizedToken || normalizedToken.length > MAX_TOKEN_LENGTH) {
    throw new Error('Invalid MCP credential.');
  }
  if (
    metadata?.accessMode !== 'READ_WRITE' ||
    !Number.isFinite(Date.parse(metadata.expiresAt))
  ) {
    throw new Error('Invalid MCP credential metadata.');
  }

  const encrypted = safeStorage
    .encryptString(
      JSON.stringify({
        version: 2,
        endpoint,
        token: normalizedToken,
        accessMode: metadata.accessMode,
        expiresAt: metadata.expiresAt,
      } satisfies StoredCredential)
    )
    .toString('base64');
  storage().set(workspaceId, encrypted);
}

export function readMcpCredential(
  workspaceId: string,
  mcpEndpoint: string
): string | null {
  assertSecureStorage();
  assertWorkspaceId(workspaceId);
  const endpoint = normalizeMcpEndpoint(mcpEndpoint, workspaceId);
  const encrypted = storage().get<unknown>(workspaceId);
  if (typeof encrypted !== 'string' || !encrypted) {
    return null;
  }

  try {
    const decrypted = safeStorage.decryptString(
      Buffer.from(encrypted, 'base64')
    );
    const credential = JSON.parse(decrypted) as StoredCredential;
    if (
      credential?.version !== 2 ||
      credential?.endpoint !== endpoint ||
      credential.accessMode !== 'READ_WRITE' ||
      typeof credential.token !== 'string' ||
      !Number.isFinite(Date.parse(credential.expiresAt)) ||
      Date.parse(credential.expiresAt) <= Date.now() + 5 * 60 * 1000
    ) {
      // Legacy/read-only/expired records cannot provide the complete local
      // agent capability set. Remove them so the renderer can issue a fresh
      // read-write credential.
      storage().del(workspaceId);
      return null;
    }
    return credential.token.trim() || null;
  } catch {
    // A credential encrypted by a no-longer-available system key cannot be
    // recovered. Remove it so callers can ask the user to create a new one.
    storage().del(workspaceId);
    return null;
  }
}

export function hasMcpCredential(workspaceId: string, mcpEndpoint: string) {
  return readMcpCredential(workspaceId, mcpEndpoint) !== null;
}

export function clearMcpCredential(workspaceId: string) {
  assertSecureStorage();
  assertWorkspaceId(workspaceId);
  storage().del(workspaceId);
}

export function disposeMcpCredentialStorage() {
  credentialStorage?.dispose();
  credentialStorage = undefined;
}
