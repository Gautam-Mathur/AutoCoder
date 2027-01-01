/**
 * @fileoverview Tool registry, parameter schema validator, and sandboxed executor for Ruflo agents.
 * Exposes VFS file operations (`read_file`, `write_file`, `apply_diff`, `delete_file`, `list_files`),
 * project build/lint/test runners (`check_syntax`, `npm_install`, `typecheck`, `build_project`, `run_tests`),
 * and SSD memory inspection tools (`memory_list`, `memory_read`, `memory_search`, `memory_grep`, `memory_query`).
 */
import {
  readVirtualFile,
  writeVirtualFile,
  listVirtualFiles,
  applyDiff,
  deleteVirtualFile,
  flushVfsToDisk,
} from './vfs';
import { runLinter } from './linter';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import {
  isControlPlaneArtifact,
  normalizeProjectPath,
} from './workspace-policy';
import {
  grepMemoryRecords,
  listMemoryRecords,
  loadProjectMemoryIndex,
  queryMemoryRecords,
  readMemoryRecord,
  searchMemoryRecords,
  syncProjectMemoryFromAuthoritative,
  type MemoryAuthorityLevel,
  type MemoryNamespace,
} from './memory-storage';
import { createContentHash } from './contracts/fingerprints';
import { AGENT_DEFS } from './agents';
import { prisma } from '../../db';

/** Promisified `child_process.execFile` used to run project binaries without shell interpolation. */
const execFileAsync = promisify(execFile);

/** Strict allowlist regex for npm package names and optional version/tag specifiers. */
const SAFE_NPM_PACKAGE_SPEC_REGEX =
  /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[a-z0-9-._~^>=<|-]+)?$/i;

/**
 * Validates that an npm package specifier contains no shell metacharacters, leading flags,
 * or oversized strings before passing it to `npm install`.
 */
export function isValidNpmPackageSpec(spec: string): boolean {
  if (!spec || typeof spec !== 'string') return false;
  const trimmed = spec.trim();
  if (!trimmed || trimmed.length > 214) return false;
  // Reject shell metacharacters and CLI flag injection (leading hyphen)
  if (/[;&|`$<>\\!\n\r]/.test(trimmed) || trimmed.startsWith('-')) return false;
  return SAFE_NPM_PACKAGE_SPEC_REGEX.test(trimmed);
}

/**
 * Execution context passed to tool handlers for authorization, scope confinement,
 * and audit attribution.
 */
export interface ToolExecutionContext {
  conversationId: string;
  pipelineRunId: string;
  stageExecutionId?: string;
  stageName?: string;
  isSetupOperation?: boolean;
  allowedMutationPaths?: string[];
  allowTierAHelperGrant?: boolean;
  activeOwnerModule?: string;
}

/**
 * Resolves and confines the physical `projects/<conversationId>` working directory,
 * validating both `conversationId` format and symlink realpath containment.
 */
function resolveConversationProjectDir(conversationId: string): string {
  if (
    typeof conversationId !== 'string' ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(conversationId)
  ) {
    throw new Error('Security Exception: Invalid conversationId.');
  }

  const projectsRoot = path.resolve(process.cwd(), 'projects');
  const projectDir = path.resolve(projectsRoot, conversationId);

  if (path.dirname(projectDir) !== projectsRoot) {
    throw new Error('Security Exception: Project directory escaped workspace root.');
  }
  if (!fs.existsSync(projectDir)) {
    throw new Error(`Project directory does not exist for conversation ${conversationId}.`);
  }

  // Verify realpath confinement so symlinks cannot escape projectsRoot
  const realRoot = fs.realpathSync(projectsRoot);
  const realProject = fs.realpathSync(projectDir);
  if (realProject !== realRoot && !realProject.startsWith(realRoot + path.sep)) {
    throw new Error('Security Exception: Project directory resolves outside workspace root.');
  }
  return realProject;
}

/**
 * Flushes the conversation's VFS to disk and executes a whitelisted project binary (`npm`, `npx`)
 * inside the confined project directory with a sanitized environment and timeout.
 */
async function runProjectBinary(
  binary: string,
  args: string[],
  conversationId: string,
  timeoutMs: number = 180000
) {
  let projectDir: string;
  try {
    projectDir = resolveConversationProjectDir(conversationId);
  } catch (err: any) {
    return {
      success: false,
      exitCode: 1,
      stdout: '',
      stderr: err.message,
    };
  }
  try {
    await flushVfsToDisk(conversationId);
  } catch (err: any) {
    return {
      success: false,
      exitCode: 1,
      stdout: '',
      stderr: `VFS synchronization failed; command not executed: ${err.message}`,
    };
  }
  const resolvedBin =
    process.platform === 'win32' && (binary === 'npm' || binary === 'npx')
      ? `${binary}.cmd`
      : binary;
  try {
    const { stdout, stderr } = await execFileAsync(resolvedBin, args, {
      cwd: projectDir,
      timeout: timeoutMs,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: process.env.HOME || process.env.USERPROFILE,
        USERPROFILE: process.env.USERPROFILE,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        NODE_ENV: 'development',
      },
    });
    return { success: true, exitCode: 0, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() };
  } catch (err: any) {
    return {
      success: false,
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: (err.stdout || '').trim(),
      stderr: (err.stderr || err.message || '').trim(),
    };
  }
}

/**
 * Schema descriptor for a single input parameter accepted by a {@link ToolDefinition}.
 */
export interface ToolParameter {
  type: 'string' | 'number' | 'integer' | 'boolean';
  description: string;
  required: boolean;
}

/**
 * Declarative definition and execution handler for an agent-callable tool.
 */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, ToolParameter>;
  execute: (args: Record<string, any>, contextOrConversationId: string | ToolExecutionContext) => Promise<any>;
}

/**
 * Master registry of all tools available to Ruflo pipeline agents.
 * Mutating tools require an active `pipelineRunId` and delegate authorization to `vfs.ts`.
 */
export const TOOL_REGISTRY: ToolDefinition[] = [
  {
    name: 'read_file',
    description:
      'Reads the complete content of a file from the project workspace. ' +
      'Use this before modifying a file to understand its current state. ' +
      'Returns null if the file does not exist yet.',
    parameters: {
      file_path: {
        type: 'string',
        description: 'The relative path of the file to read, e.g. "src/components/Button.tsx".',
        required: true,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const conversationId = typeof contextOrConversationId === 'string'
        ? contextOrConversationId
        : contextOrConversationId.conversationId;
      const content = await readVirtualFile(conversationId, args.file_path);
      if (content === null) {
        return { 
          found: false, 
          content: null, 
          message: `File "${args.file_path}" does not exist yet. Suggestion: Use list_files to see exact paths of all existing files.` 
        };
      }
      return {
        found: true,
        content,
        lineCount: content.split('\n').length,
        contentHash: createContentHash(content),
      };
    },
  },

  {
    name: 'write_file',
    description:
      'Creates or completely overwrites a file in the project workspace with the provided content. ' +
      'Use this to create new files or to make large changes to existing files. ' +
      'For small targeted fixes to existing files, prefer apply_diff instead.',
    parameters: {
      file_path: {
        type: 'string',
        description: 'The relative path where the file should be written, e.g. "src/utils/helpers.ts".',
        required: true,
      },
      content: {
        type: 'string',
        description: 'The complete source code content to write to the file.',
        required: true,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;

      if (!ctx.pipelineRunId || typeof ctx.pipelineRunId !== 'string' || !ctx.pipelineRunId.trim()) {
        throw new Error(
          `Authorization Exception: active pipelineRunId is mandatory for tool mutation. Conversation-wide fallback authorization without a pipelineRunId is strictly forbidden.`
        );
      }

      const prevContent = await readVirtualFile(ctx.conversationId, args.file_path).catch(() => null);
      await writeVirtualFile(ctx.conversationId, args.file_path, args.content, {
        pipelineRunId: ctx.pipelineRunId,
        stageExecutionId: ctx.stageExecutionId,
        stageName: ctx.stageName,
        isSetupOperation: ctx.isSetupOperation,
        allowedMutationPaths: ctx.allowedMutationPaths,
        allowTierAHelperGrant: ctx.allowTierAHelperGrant,
        activeOwnerModule: ctx.activeOwnerModule,
      });
      await prisma.workspaceFileActivity.create({
        data: {
          conversationId: ctx.conversationId,
          filePath: normalizeProjectPath(args.file_path),
          agentName: ctx.stageName || 'Coder',
          operation: prevContent === null ? 'CREATE' : 'EDIT',
          baseHash: prevContent !== null ? createContentHash(prevContent) : null,
          newHash: createContentHash(args.content),
          previousContent: prevContent,
          diffSummary: `write_file (${args.content.length} bytes) by ${ctx.stageName || 'Coder'}`,
          conflictDetected: false,
        },
      }).catch(() => {});
      return { success: true, message: `File "${args.file_path}" written successfully (${args.content.length} bytes).` };
    },
  },

  {
    name: 'apply_diff',
    description:
      'Replaces specific lines in an existing file with new content. ' +
      'Use this for small, targeted fixes — for example, fixing a bug on line 42. ' +
      'Much more efficient than rewriting the entire file. ' +
      'Line numbers are 1-indexed (first line of file = line 1).',
    parameters: {
      file_path: {
        type: 'string',
        description: 'The relative path of the file to modify.',
        required: true,
      },
      start_line: {
        type: 'integer',
        description: 'The first line number to replace (1-indexed, inclusive). Must be an integer.',
        required: true,
      },
      end_line: {
        type: 'integer',
        description: 'The last line number to replace (1-indexed, inclusive). To replace a single line, set this equal to start_line. Must be an integer.',
        required: true,
      },
      new_content: {
        type: 'string',
        description: 'The new content to place at the specified line range. This replaces all lines between start_line and end_line.',
        required: true,
      },
      expected_content_hash: {
        type: 'string',
        description: 'The contentHash returned by read_file. Prevents applying a patch to stale content.',
        required: true,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;

      if (!ctx.pipelineRunId || typeof ctx.pipelineRunId !== 'string' || !ctx.pipelineRunId.trim()) {
        throw new Error(
          `Authorization Exception: active pipelineRunId is mandatory for tool mutation. Conversation-wide fallback authorization without a pipelineRunId is strictly forbidden.`
        );
      }

      if (!args.expected_content_hash || typeof args.expected_content_hash !== 'string' || !args.expected_content_hash.trim()) {
        throw new Error('Parameter "expected_content_hash" must be a non-empty content hash string.');
      }

      const prevContent = await readVirtualFile(ctx.conversationId, args.file_path).catch(() => null);
      await applyDiff(
        ctx.conversationId,
        args.file_path,
        args.start_line,
        args.end_line,
        args.new_content,
        {
          pipelineRunId: ctx.pipelineRunId,
          stageExecutionId: ctx.stageExecutionId,
          stageName: ctx.stageName,
          isSetupOperation: ctx.isSetupOperation,
          allowedMutationPaths: ctx.allowedMutationPaths,
        },
        args.expected_content_hash
      );
      const updatedDiffContent = (await readVirtualFile(ctx.conversationId, args.file_path).catch(() => null)) || '';
      await prisma.workspaceFileActivity.create({
        data: {
          conversationId: ctx.conversationId,
          filePath: normalizeProjectPath(args.file_path),
          agentName: ctx.stageName || 'Debugger',
          operation: 'DIFF',
          baseHash: args.expected_content_hash,
          newHash: createContentHash(updatedDiffContent),
          previousContent: prevContent,
          diffSummary: `apply_diff lines ${args.start_line}-${args.end_line} by ${ctx.stageName || 'Debugger'}`,
          conflictDetected: false,
        },
      }).catch(() => {});
      return { success: true, message: `Lines ${args.start_line}-${args.end_line} of "${args.file_path}" replaced successfully.` };
    },
  },

  {
    name: 'delete_file',
    description:
      'Deletes an authorized file from the project workspace. ' +
      'Cannot be used to delete control-plane artifacts.',
    parameters: {
      file_path: {
        type: 'string',
        description: 'The relative path of the file to delete.',
        required: true,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;

      if (!ctx.pipelineRunId || typeof ctx.pipelineRunId !== 'string' || !ctx.pipelineRunId.trim()) {
        throw new Error(
          `Authorization Exception: active pipelineRunId is mandatory for tool mutation. Conversation-wide fallback authorization without a pipelineRunId is strictly forbidden.`
        );
      }

      const deleted = await deleteVirtualFile(ctx.conversationId, args.file_path, {
        pipelineRunId: ctx.pipelineRunId,
        stageExecutionId: ctx.stageExecutionId,
        stageName: ctx.stageName,
        isSetupOperation: ctx.isSetupOperation,
        allowedMutationPaths: ctx.allowedMutationPaths,
      });
      return {
        success: deleted,
        message: deleted
          ? `File "${args.file_path}" deleted successfully.`
          : `File "${args.file_path}" did not exist.`,
      };
    },
  },

  {
    name: 'list_files',
    description:
      'Returns a list of all file paths currently in the project workspace. ' +
      'Use this at the start of a task to understand what already exists before creating new files.',
    parameters: {},
    execute: async (args, contextOrConversationId) => {
      const conversationId = typeof contextOrConversationId === 'string'
        ? contextOrConversationId
        : contextOrConversationId.conversationId;
      const files = await listVirtualFiles(conversationId);
      const visibleFiles = files.filter(
        (p) => !isControlPlaneArtifact(normalizeProjectPath(p))
      );
      return {
        count: visibleFiles.length,
        files: visibleFiles,
        message: visibleFiles.length === 0
          ? 'The workspace is empty. No files have been created yet.'
          : `Found ${visibleFiles.length} project file(s) in the workspace.`,
      };
    },
  },

  {
    name: 'check_syntax',
    description:
      'Checks a file in the workspace for syntax errors and type errors using the TypeScript compiler. ' +
      'Always call this after writing or modifying a TypeScript or JavaScript file to verify it is correct. ' +
      'Returns a list of errors with their exact line numbers. ' +
      'If success is true, the file is syntactically valid.',
    parameters: {
      file_path: {
        type: 'string',
        description: 'The relative path of the file to check, e.g. "src/api/users.ts".',
        required: true,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const conversationId = typeof contextOrConversationId === 'string'
        ? contextOrConversationId
        : contextOrConversationId.conversationId;
      const result = await runLinter(conversationId, args.file_path);
      return result;
    },
  },

  {
    name: 'npm_install',
    description:
      'Runs npm install inside the project workspace directory to install dependencies specified in package.json.',
    parameters: {
      package_name: {
        type: 'string',
        description: 'Optional package name to install, e.g. "lucide-react". Omit to install all dependencies.',
        required: false,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const conversationId = typeof contextOrConversationId === 'string'
        ? contextOrConversationId
        : contextOrConversationId.conversationId;
      if (args.package_name) {
        const pkg = String(args.package_name).trim();
        if (!isValidNpmPackageSpec(pkg)) {
          throw new Error(
            `Security Exception: Invalid or unsafe npm package specifier "${pkg}".`
          );
        }
        return await runProjectBinary('npm', ['install', pkg], conversationId, 120000);
      }
      return await runProjectBinary('npm', ['install'], conversationId, 120000);
    },
  },

  {
    name: 'typecheck',
    description:
      'Runs full project TypeScript typechecking (tsc --noEmit) across all files in the workspace.',
    parameters: {},
    execute: async (_args, contextOrConversationId) => {
      const conversationId = typeof contextOrConversationId === 'string'
        ? contextOrConversationId
        : contextOrConversationId.conversationId;
      return await runProjectBinary('npx', ['tsc', '--noEmit'], conversationId, 60000);
    },
  },

  {
    name: 'build_project',
    description:
      'Runs the production build command (npm run build) for the generated project and returns success status and logs.',
    parameters: {},
    execute: async (_args, contextOrConversationId) => {
      const conversationId = typeof contextOrConversationId === 'string'
        ? contextOrConversationId
        : contextOrConversationId.conversationId;
      return await runProjectBinary('npm', ['run', 'build'], conversationId, 120000);
    },
  },

  {
    name: 'run_tests',
    description:
      'Runs test suite (npm test) for the generated project and returns test results.',
    parameters: {},
    execute: async (_args, contextOrConversationId) => {
      const conversationId = typeof contextOrConversationId === 'string'
        ? contextOrConversationId
        : contextOrConversationId.conversationId;
      return await runProjectBinary('npm', ['test'], conversationId, 60000);
    },
  },

  {
    name: 'memory_list',
    description:
      'Lists persistent SSD-backed project memory entries (accepted artifacts, workspace files, canonical requirements, committed decisions, and findings) with version and freshness status.',
    parameters: {
      namespace: {
        type: 'string',
        description: 'Optional filter: artifact | workspace | decision | continuity | knowledge | finding.',
        required: false,
      },
      include_stale: {
        type: 'string',
        description: 'Set to "true" to include stale records.',
        required: false,
      },
      limit: {
        type: 'integer',
        description: 'Maximum entries to return (1-300, default 100).',
        required: false,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;
      const idx = loadProjectMemoryIndex(ctx.conversationId);
      if (idx.entries.length === 0) {
        await syncProjectMemoryFromAuthoritative({
          conversationId: ctx.conversationId,
          pipelineRunId: ctx.pipelineRunId || undefined,
        }).catch(() => {});
      }
      const res = listMemoryRecords({
        conversationId: ctx.conversationId,
        namespace: args.namespace as MemoryNamespace | undefined,
        includeStale: args.include_stale === 'true',
        limit: args.limit,
      });
      return {
        indexRevision: res.manifest.indexRevision,
        count: res.entries.length,
        entries: res.entries.map((e) => ({
          id: e.id,
          key: e.key,
          namespace: e.namespace,
          title: e.title,
          version: e.version,
          authorityLevel: e.authorityLevel,
          sourceHash: e.sourceHash,
          stale: e.stale,
          staleReason: e.staleReason,
          tags: e.tags,
        })),
      };
    },
  },
  {
    name: 'memory_read',
    description:
      'Reads a specific persistent SSD memory record by exact key or id and checks live VFS freshness.',
    parameters: {
      key: {
        type: 'string',
        description: 'Exact memory key (e.g. "requirements.md", "canonical-requirements", "src/app.ts").',
        required: false,
      },
      id: {
        type: 'string',
        description: 'Exact memory record ID.',
        required: false,
      },
      offset_line: {
        type: 'integer',
        description: 'Optional 1-based start line for slicing long records.',
        required: false,
      },
      max_lines: {
        type: 'integer',
        description: 'Optional maximum number of lines to return.',
        required: false,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;
      if (!args.key && !args.id) {
        return { error: true, message: 'Either "key" or "id" is required for memory_read.' };
      }
      const rec = await readMemoryRecord({
        conversationId: ctx.conversationId,
        key: args.key,
        id: args.id,
      });
      if (!rec) {
        return { found: false, message: `Memory record "${args.key || args.id}" not found.` };
      }
      let content = rec.content;
      const lines = content.split('\n');
      const totalLines = lines.length;
      if (args.offset_line || args.max_lines) {
        const start = Math.max(0, (args.offset_line ?? 1) - 1);
        const end = args.max_lines ? start + Math.max(1, args.max_lines) : lines.length;
        content = lines.slice(start, end).join('\n');
      }
      return {
        found: true,
        id: rec.id,
        key: rec.key,
        namespace: rec.namespace,
        title: rec.title,
        version: rec.version,
        authorityLevel: rec.authorityLevel,
        sourceHash: rec.sourceHash,
        contentHash: rec.contentHash,
        stale: rec.stale,
        staleReason: rec.staleReason,
        totalLines,
        content,
      };
    },
  },
  {
    name: 'memory_search',
    description:
      'Performs ranked keyword search across SSD project memory (specs, decisions, requirements, findings, code) with snippet previews.',
    parameters: {
      query: {
        type: 'string',
        description: 'Search keywords or topic phrase.',
        required: true,
      },
      namespace: {
        type: 'string',
        description: 'Optional namespace filter.',
        required: false,
      },
      limit: {
        type: 'integer',
        description: 'Maximum ranked hits (1-50, default 10).',
        required: false,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;
      const idx = loadProjectMemoryIndex(ctx.conversationId);
      if (idx.entries.length === 0) {
        await syncProjectMemoryFromAuthoritative({
          conversationId: ctx.conversationId,
          pipelineRunId: ctx.pipelineRunId || undefined,
        }).catch(() => {});
      }
      const hits = await searchMemoryRecords({
        conversationId: ctx.conversationId,
        query: args.query,
        namespace: args.namespace as MemoryNamespace | undefined,
        limit: args.limit,
      });
      return {
        count: hits.length,
        hits: hits.map((h) => ({
          key: h.entry.key,
          namespace: h.entry.namespace,
          title: h.entry.title,
          authorityLevel: h.entry.authorityLevel,
          version: h.entry.version,
          sourceHash: h.entry.sourceHash,
          score: h.score,
          snippet: h.snippet,
        })),
      };
    },
  },
  {
    name: 'memory_grep',
    description:
      'Runs an exact substring/regex line-level match across persistent SSD project memory and returns matching line numbers and lines.',
    parameters: {
      pattern: {
        type: 'string',
        description: 'Pattern or regex (max 200 chars) to match line-by-line.',
        required: true,
      },
      namespace: {
        type: 'string',
        description: 'Optional namespace filter.',
        required: false,
      },
      case_sensitive: {
        type: 'string',
        description: 'Set "true" for case-sensitive matching.',
        required: false,
      },
      limit: {
        type: 'integer',
        description: 'Maximum matching lines (1-100, default 30).',
        required: false,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;
      const matches = await grepMemoryRecords({
        conversationId: ctx.conversationId,
        pattern: args.pattern,
        namespace: args.namespace as MemoryNamespace | undefined,
        caseSensitive: args.case_sensitive === 'true',
        limit: args.limit,
      });
      return { count: matches.length, matches };
    },
  },
  {
    name: 'memory_query',
    description:
      'Structured metadata query across persistent SSD memory filtered by namespace, stage, authority level, tag, or freshness.',
    parameters: {
      namespace: { type: 'string', description: 'Namespace filter.', required: false },
      stage_name: { type: 'string', description: 'Producing stage filter (e.g. Architect, System, Coder).', required: false },
      authority_level: {
        type: 'string',
        description: 'Filter: AUTHORITATIVE_REF | COMMITTED_DECISION | DERIVED_NOTE | UNTRUSTED_DISCUSSION.',
        required: false,
      },
      tag: { type: 'string', description: 'Tag filter (e.g. requirements, prisma, api).', required: false },
      include_stale: { type: 'string', description: 'Set "true" to include stale entries.', required: false },
      limit: { type: 'integer', description: 'Maximum entries (1-200, default 50).', required: false },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;
      const results = queryMemoryRecords({
        conversationId: ctx.conversationId,
        namespace: args.namespace as MemoryNamespace | undefined,
        stageName: args.stage_name,
        authorityLevel: args.authority_level as MemoryAuthorityLevel | undefined,
        tag: args.tag,
        includeStale: args.include_stale === 'true',
        limit: args.limit,
      });
      return {
        count: results.length,
        entries: results.map((e) => ({
          id: e.id,
          key: e.key,
          namespace: e.namespace,
          title: e.title,
          stageName: e.stageName,
          authorityLevel: e.authorityLevel,
          version: e.version,
          sourceHash: e.sourceHash,
          stale: e.stale,
          tags: e.tags,
        })),
      };
    },
  },
];

/**
 * Read-only SSD memory tool names automatically permitted for any active LLM stage
 * (where `AGENT_DEFS[stageName].modelTier !== null`).
 */
export const MEMORY_READ_TOOLS = [
  'memory_search',
  'memory_grep',
  'memory_query',
  'memory_read',
  'memory_list',
] as const;
/** Fast membership set for {@link MEMORY_READ_TOOLS}. */
const MEMORY_READ_TOOL_SET = new Set<string>(MEMORY_READ_TOOLS);

/**
 * Filters {@link TOOL_REGISTRY} to the subset of tool definitions matching `toolNames`.
 */
export function getToolsForAgent(toolNames: string[]): ToolDefinition[] {
  return TOOL_REGISTRY.filter((tool) => toolNames.includes(tool.name));
}

/**
 * Executes a tool by name with the given arguments.
 * Includes strong parameter validation, safe type coercion, and a standard try-catch response wrapper.
 */
export async function executeTool(
  toolName: string,
  toolArgs: Record<string, any>,
  contextOrConversationId: string | ToolExecutionContext,
  options?: Partial<ToolExecutionContext>
): Promise<any> {
  const tool = TOOL_REGISTRY.find((t) => t.name === toolName);

  if (!tool) {
    return {
      error: true,
      message: `Tool "${toolName}" is not registered. Available tools: ${TOOL_REGISTRY.map((t) => t.name).join(', ')}`,
    };
  }

  const context: ToolExecutionContext =
    typeof contextOrConversationId === 'string'
      ? {
          conversationId: contextOrConversationId,
          pipelineRunId: options?.pipelineRunId || '',
          stageExecutionId: options?.stageExecutionId,
          stageName: options?.stageName,
          isSetupOperation: options?.isSetupOperation,
          allowedMutationPaths: options?.allowedMutationPaths,
        }
      : {
          ...contextOrConversationId,
          ...options,
        };

  const validatedArgs: Record<string, any> = {};

  try {
    // Enforce stage-level tool ACL before parameter validation or execution
    if (!context.stageName) {
      throw new Error('Authorization Exception: stageName is required for tool execution.');
    }
    const agentDef = AGENT_DEFS[context.stageName];
    const isPermittedMemoryRead =
      agentDef && agentDef.modelTier !== null && MEMORY_READ_TOOL_SET.has(toolName);
    if (!agentDef || (!agentDef.tools.includes(toolName) && !isPermittedMemoryRead)) {
      throw new Error(
        `Authorization Exception: Tool "${toolName}" is not permitted for stage "${context.stageName}".`
      );
    }

    // Reject primitive or array payloads and any undeclared extra parameters
    if (
      toolArgs !== undefined &&
      toolArgs !== null &&
      (typeof toolArgs !== 'object' || Array.isArray(toolArgs))
    ) {
      throw new Error(`Invalid arguments payload for tool "${toolName}": expected an object.`);
    }

    const argsInput = toolArgs || {};
    const allowedNames = new Set(Object.keys(tool.parameters));
    for (const suppliedName of Object.keys(argsInput)) {
      if (!allowedNames.has(suppliedName)) {
        throw new Error(`Unknown parameter "${suppliedName}" for tool "${toolName}".`);
      }
    }

    for (const [paramName, paramDef] of Object.entries(tool.parameters)) {
      const value = argsInput[paramName];

      if (value === undefined || value === null) {
        if (paramDef.required) {
          throw new Error(`Missing required parameter "${paramName}".`);
        }
        continue;
      }

      if (paramDef.type === 'string') {
        if (typeof value !== 'string') {
          throw new Error(`Parameter "${paramName}" must be a string.`);
        }
        validatedArgs[paramName] = value;
      } else if (paramDef.type === 'integer') {
        const parsed = typeof value === 'number'
          ? value
          : typeof value === 'string' && /^-?\d+$/.test(value.trim())
            ? Number(value.trim())
            : Number.NaN;
        if (!Number.isSafeInteger(parsed)) {
          throw new Error(`Parameter "${paramName}" must be a safe integer.`);
        }
        validatedArgs[paramName] = parsed;
      } else if (paramDef.type === 'number') {
        const parsed = typeof value === 'number'
          ? value
          : typeof value === 'string' && value.trim() !== ''
            ? Number(value)
            : Number.NaN;
        if (!Number.isFinite(parsed)) {
          throw new Error(`Parameter "${paramName}" must be a finite number.`);
        }
        validatedArgs[paramName] = parsed;
      } else if (paramDef.type === 'boolean') {
        if (typeof value === 'boolean') {
          validatedArgs[paramName] = value;
        } else if (value === 'true' || value === 1 || value === '1') {
          validatedArgs[paramName] = true;
        } else if (value === 'false' || value === 0 || value === '0') {
          validatedArgs[paramName] = false;
        } else {
          throw new Error(`Parameter "${paramName}" must be a valid boolean, got: "${value}".`);
        }
      }
    }

    return await tool.execute(validatedArgs, context);
  } catch (err: any) {
    return {
      error: true,
      message: `Tool "${toolName}" execution error: ${err.message}`,
    };
  }
}

/**
 * Converts a {@link ToolDefinition} into OpenAI/Ollama-compatible function tool JSON schema.
 */
export function toolToOllamaFormat(tool: ToolDefinition): object {
  const properties: Record<string, any> = {};
  const required: string[] = [];

  for (const [name, param] of Object.entries(tool.parameters)) {
    properties[name] = {
      type: param.type === 'integer' ? 'integer' : param.type,
      description: param.description,
    };
    if (param.required) {
      required.push(name);
    }
  }

  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: {
        type: 'object',
        properties,
        required,
      },
    },
  };
}

/**
 * Converts a {@link ToolDefinition} into Anthropic Messages API tool schema (`input_schema`).
 */
export function toolToAnthropicFormat(tool: ToolDefinition): object {
  const properties: Record<string, any> = {};
  const required: string[] = [];

  for (const [name, param] of Object.entries(tool.parameters)) {
    properties[name] = {
      type: param.type === 'integer' ? 'integer' : param.type,
      description: param.description,
    };
    if (param.required) {
      required.push(name);
    }
  }

  return {
    name: tool.name,
    description: tool.description,
    input_schema: {
      type: 'object',
      properties,
      required,
    },
  };
}

/**
 * Serializes a list of {@link ToolDefinition} items for the target inference provider (`'anthropic'` or `'ollama'`).
 */
export function toolsToProviderFormat(
  tools: ToolDefinition[],
  provider: string = 'ollama'
): object[] {
  if (provider === 'anthropic') {
    return tools.map(toolToAnthropicFormat);
  }
  return tools.map(toolToOllamaFormat);
}
