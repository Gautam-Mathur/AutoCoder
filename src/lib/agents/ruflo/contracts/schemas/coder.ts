/**
 * @fileoverview Contract schema and TypeScript manifest interfaces for the Coder stage
 * (`workspace.manifest.json`).
 *
 * Defines the JSON structure used to record materialized Virtual File System (VFS) files,
 * directories, entry points, and cryptographic file-set hashes binding Coder output to
 * upstream architecture and blueprint approvals.
 */
import { CONTRACT_VERSIONS } from '../versions';

/**
 * Metadata entry for a single project file recorded in `workspace.manifest.json`.
 */
export interface WorkspaceFile {
  path: string;
  hash: string;
  language?: string;
  role?: string;
}

/**
 * Canonical JSON manifest emitted by the Coder stage summarizing all VFS files
 * and cryptographic lineage hashes against architecture, blueprint, and authorized sets.
 */
export interface WorkspaceManifest {
  schemaVersion: string;
  projectRoot: string;
  files: WorkspaceFile[];
  directories: string[];
  entryPoints: string[];
  generatedAt: string;
  sourceStageExecutionId: string;
  architectureFileSetHash: string;
  blueprintFileSetHash: string;
  workspaceFileSetHash: string;
  authorizedFileSetHash: string;
}

/**
 * Schema metadata and integrity invariants governing `CoderOutput` (`workspace.manifest.json`).
 */
export const CODER_SCHEMA = {
  contractName: CONTRACT_VERSIONS.Coder.name,
  version: CONTRACT_VERSIONS.Coder.version,
  format: CONTRACT_VERSIONS.Coder.format,
  requiredFields: [
    'schemaVersion',
    'projectRoot',
    'files',
    'directories',
    'entryPoints',
    'generatedAt',
    'sourceStageExecutionId',
    'architectureFileSetHash',
    'blueprintFileSetHash',
    'workspaceFileSetHash',
    'authorizedFileSetHash',
  ],
  mandatoryInvariants: [
    'Workspace manifest must accurately describe actual VFS files',
    'Manifest content hashes must match actual virtual file contents',
    'No placeholder comments or incomplete implementations allowed',
  ],
} as const;


