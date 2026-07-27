export class TagJournalRegistryNotReadyError extends Error {
  constructor() {
    super('Tag Journal is still loading. Please try again.');
    this.name = 'TagJournalRegistryNotReadyError';
  }
}

export type TagJournalRegistrySyncFailureReason =
  | 'auth-session-unavailable'
  | 'offline'
  | 'permission-denied'
  | 'unknown';

export class TagJournalRegistrySyncError extends Error {
  constructor(readonly reason: TagJournalRegistrySyncFailureReason) {
    super('Tag Journal synchronization is unavailable');
    this.name = 'TagJournalRegistrySyncError';
  }
}

export class TagJournalRegistrySyncTimeoutError extends Error {
  constructor() {
    super('Tag Journal synchronization timed out');
    this.name = 'TagJournalRegistrySyncTimeoutError';
  }
}

export class TagJournalDocumentCatalogNotReadyError extends Error {
  constructor() {
    super('Document catalog is not ready');
    this.name = 'TagJournalDocumentCatalogNotReadyError';
  }
}

export class TagJournalDocumentMetadataNotReadyError extends Error {
  constructor() {
    super('Document metadata storage is not ready');
    this.name = 'TagJournalDocumentMetadataNotReadyError';
  }
}

export class TagJournalIdentityConflictError extends Error {
  constructor(readonly sectionId: string) {
    super(`Tag journal registry identity conflict: ${sectionId}`);
    this.name = 'TagJournalIdentityConflictError';
  }
}

export class TagJournalRegistryCorruptError extends Error {
  constructor(
    readonly sectionId: string,
    reason: string
  ) {
    super(`Tag journal registry record is invalid (${sectionId}): ${reason}`);
    this.name = 'TagJournalRegistryCorruptError';
  }
}

export class TagJournalDeletionInProgressError extends Error {
  constructor(readonly tagId: string) {
    super(`Tag journal owner tag is being deleted: ${tagId}`);
    this.name = 'TagJournalDeletionInProgressError';
  }
}

export class TagJournalContentConflictError extends Error {
  constructor(
    readonly contentDocId: string,
    reason: string
  ) {
    super(`Tag journal content conflict for ${contentDocId}: ${reason}`);
    this.name = 'TagJournalContentConflictError';
  }
}

export class TagJournalSyncPendingError extends Error {
  constructor(readonly contentDocId: string) {
    super(`Tag journal content is still pending sync: ${contentDocId}`);
    this.name = 'TagJournalSyncPendingError';
  }
}

export class TagJournalPermissionError extends Error {
  constructor(readonly action: string) {
    super(`Tag journal operation is not permitted: ${action}`);
    this.name = 'TagJournalPermissionError';
  }
}

export class TagJournalTagNotFoundError extends Error {
  constructor(readonly tagId: string) {
    super(`Tag journal owner tag was not found: ${tagId}`);
    this.name = 'TagJournalTagNotFoundError';
  }
}

export class TagJournalSectionArchivedError extends Error {
  constructor(readonly sectionId: string) {
    super(`Tag journal section is archived: ${sectionId}`);
    this.name = 'TagJournalSectionArchivedError';
  }
}

export class TagJournalSectionOrphanedError extends Error {
  constructor(readonly sectionId: string) {
    super(`Tag journal section is orphaned: ${sectionId}`);
    this.name = 'TagJournalSectionOrphanedError';
  }
}
