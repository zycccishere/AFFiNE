export function mergeRemoteAndLocalTagJournalDocs<T extends { docId: string }>(
  remote: { docs: T[]; failed: boolean },
  localDocs: T[],
  isActiveTagJournalDoc: (docId: string) => boolean
) {
  if (remote.failed || remote.docs.length === 0) {
    return { docs: localDocs, useLocalLabel: true };
  }
  const remoteIds = new Set(remote.docs.map(doc => doc.docId));
  return {
    docs: [
      ...remote.docs,
      ...localDocs.filter(
        doc => !remoteIds.has(doc.docId) && isActiveTagJournalDoc(doc.docId)
      ),
    ],
    useLocalLabel: false,
  };
}
