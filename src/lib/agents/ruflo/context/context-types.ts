export interface ContextSourceRef {
  kind: 'CONTRACT' | 'ARTIFACT' | 'VFS_FILE' | 'DECISION' | 'MEETING_MESSAGE';
  id: string;
  version?: number;
  contentHash?: string;
}
