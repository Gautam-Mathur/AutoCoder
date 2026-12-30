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
import {
  archiveMeetingRoom,
  createMeetingThread,
  getOrCreateMeetingRoom,
  getRelevantMeetingContext,
  joinMeetingRoom,
  leaveMeetingRoom,
  postMeetingMessage,
  proposeDecisionRecord,
  updateDecisionStatus,
} from './meeting-room/room-service';
import { isMeetingRoomEnabled } from './meeting-room/config';

const execFileAsync = promisify(execFile);

const SAFE_NPM_PACKAGE_SPEC_REGEX =
  /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[a-z0-9-._~^>=<|-]+)?$/i;

export function isValidNpmPackageSpec(spec: string): boolean {
  if (!spec || typeof spec !== 'string') return false;
  const trimmed = spec.trim();
  if (!trimmed || trimmed.length > 214) return false;
  if (/[;&|`$<>\\!\n\r]/.test(trimmed) || trimmed.startsWith('-')) return false;
  return SAFE_NPM_PACKAGE_SPEC_REGEX.test(trimmed);
}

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

  const realRoot = fs.realpathSync(projectsRoot);
  const realProject = fs.realpathSync(projectDir);
  if (realProject !== realRoot && !realProject.startsWith(realRoot + path.sep)) {
    throw new Error('Security Exception: Project directory resolves outside workspace root.');
  }
  return realProject;
}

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

export interface ToolParameter {
  type: 'string' | 'number' | 'integer' | 'boolean';
  description: string;
  required: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, ToolParameter>;
  execute: (args: Record<string, any>, contextOrConversationId: string | ToolExecutionContext) => Promise<any>;
}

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
    name: 'meeting_room_get_context',
    description:
      'Retrieves selective, relevant technical context (decisions, open threads, and messages filtered by file) from the active Meeting Room.',
    parameters: {
      file_path: {
        type: 'string',
        description: 'Optional relative file path to scope relevant discussions.',
        required: false,
      },
      thread_id: {
        type: 'string',
        description: 'Optional specific thread ID to focus retrieval on.',
        required: false,
      },
    },
    execute: async (args, contextOrConversationId) => {
      if (!isMeetingRoomEnabled()) {
        return { enabled: false, context: '' };
      }
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;
      const isExecutionStage = ctx.stageName === 'Coder' || ctx.stageName === 'Debugger';
      const contextText = await getRelevantMeetingContext({
        conversationId: ctx.conversationId,
        targetFiles: args.file_path ? [args.file_path] : [],
        threadId: args.thread_id || null,
        mode: isExecutionStage ? 'EXECUTION' : 'COLLABORATION',
      });
      return { enabled: true, context: contextText || 'No Meeting Room context yet.' };
    },
  },

  {
    name: 'meeting_room_get_messages',
    description: 'Reads recent engineering discussion messages from the project Meeting Room.',
    parameters: {
      thread_id: {
        type: 'string',
        description: 'Optional thread ID filter.',
        required: false,
      },
      limit: {
        type: 'integer',
        description: 'Max messages to return (default 15, max 50).',
        required: false,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;
      const room = await prisma.meetingRoom.findFirst({
        where: { conversationId: ctx.conversationId },
        orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
      });
      if (!room) return { roomFound: false, messages: [] };
      const isExecutionStage = ctx.stageName === 'Coder' || ctx.stageName === 'Debugger';
      const take = Math.min(Math.max(args.limit || 15, 1), 50);
      const msgs = await prisma.meetingMessage.findMany({
        where: {
          roomId: room.id,
          ...(args.thread_id ? { threadId: args.thread_id } : {}),
          ...(isExecutionStage ? { messageType: 'STATUS_UPDATE' } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take,
      });
      return {
        roomFound: true,
        roomId: room.id,
        status: room.status,
        messages: msgs.reverse(),
      };
    },
  },

  {
    name: 'meeting_room_send_message',
    description:
      'Posts a technical discussion message, code snippet, challenge, or question in the active Meeting Room using trusted runtime agent identity.',
    parameters: {
      content: {
        type: 'string',
        description: 'Technical discussion content (Markdown supported).',
        required: true,
      },
      message_type: {
        type: 'string',
        description: 'One of: DISCUSSION, CHALLENGE, REVIEW_REQUEST, ASSISTANCE_REQUEST, CODE_SHARE.',
        required: false,
      },
      topic: {
        type: 'string',
        description: 'Optional topic title if starting a dedicated thread.',
        required: false,
      },
      referenced_file: {
        type: 'string',
        description: 'Optional relative repository file path referenced in the message.',
        required: false,
      },
      code_snippet: {
        type: 'string',
        description: 'Optional proposed code snippet or diagnostic excerpt (never auto-modifies source files).',
        required: false,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;
      const authorName = ctx.stageName!;
      const room = await getOrCreateMeetingRoom({
        conversationId: ctx.conversationId,
        pipelineRunId: ctx.pipelineRunId || null,
        stageName: authorName,
      });
      await joinMeetingRoom({ roomId: room.id, agentName: authorName });

      let threadId: string | undefined;
      if (args.topic && args.topic.trim()) {
        const thread = await createMeetingThread({
          roomId: room.id,
          topic: args.topic.trim(),
          title: args.topic.trim(),
          createdBy: authorName,
        });
        threadId = thread.id;
      }

      const msg = await postMeetingMessage({
        roomId: room.id,
        threadId,
        authorName,
        authorType: 'AGENT',
        messageType: (args.message_type as any) || 'DISCUSSION',
        content: args.content,
        codeSnippet: args.code_snippet || null,
        referencedFiles: args.referenced_file ? [args.referenced_file] : [],
      });
      return { success: true, roomId: room.id, messageId: msg.id };
    },
  },

  {
    name: 'meeting_room_reply',
    description: 'Replies to an existing message inside the active Meeting Room thread.',
    parameters: {
      parent_message_id: {
        type: 'string',
        description: 'The ID of the parent MeetingMessage to reply to.',
        required: true,
      },
      content: {
        type: 'string',
        description: 'Reply message content.',
        required: true,
      },
      referenced_file: {
        type: 'string',
        description: 'Optional referenced file path.',
        required: false,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;
      const authorName = ctx.stageName!;
      const parent = await prisma.meetingMessage.findUnique({
        where: { id: args.parent_message_id },
      });
      if (!parent) throw new Error(`Parent message "${args.parent_message_id}" not found.`);
      const msg = await postMeetingMessage({
        roomId: parent.roomId,
        threadId: parent.threadId,
        parentId: parent.id,
        authorName,
        authorType: 'AGENT',
        messageType: 'DISCUSSION',
        content: args.content,
        referencedFiles: args.referenced_file ? [args.referenced_file] : [],
      });
      return { success: true, messageId: msg.id, threadId: msg.threadId };
    },
  },

  {
    name: 'meeting_room_mention_agent',
    description: 'Requests technical assistance or code review from another registered AutoCoder agent in the active Meeting Room.',
    parameters: {
      target_agent: {
        type: 'string',
        description: 'Registered agent name (e.g. Architect, System, Designer, Coder, Debugger, Security, Reviewer).',
        required: true,
      },
      request: {
        type: 'string',
        description: 'Specific question, assistance request, or review request.',
        required: true,
      },
      referenced_file: {
        type: 'string',
        description: 'Optional file path requiring coordination.',
        required: false,
      },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;
      const authorName = ctx.stageName!;
      if (!AGENT_DEFS[args.target_agent]) {
        throw new Error(`Unknown agent "${args.target_agent}".`);
      }
      const room = await getOrCreateMeetingRoom({
        conversationId: ctx.conversationId,
        pipelineRunId: ctx.pipelineRunId || null,
        stageName: authorName,
      });
      const msg = await postMeetingMessage({
        roomId: room.id,
        authorName,
        authorType: 'AGENT',
        messageType: 'ASSISTANCE_REQUEST',
        content: `@${args.target_agent} ${args.request}`,
        mentions: [args.target_agent],
        referencedFiles: args.referenced_file ? [args.referenced_file] : [],
        isImportant: true,
      });
      return { success: true, roomId: room.id, messageId: msg.id, mentioned: args.target_agent };
    },
  },

  {
    name: 'meeting_room_propose_decision',
    description:
      'Proposes a structured technical Decision Record in the Meeting Room (status: PROPOSED). Does not grant permissions or bypass verification gates.',
    parameters: {
      title: { type: 'string', description: 'Short decision title.', required: true },
      context: { type: 'string', description: 'Technical context.', required: true },
      problem: { type: 'string', description: 'Problem statement.', required: true },
      decision: { type: 'string', description: 'Proposed technical decision.', required: true },
      associated_file: { type: 'string', description: 'Optional associated file path.', required: false },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;
      const authorName = ctx.stageName!;
      const room = await getOrCreateMeetingRoom({
        conversationId: ctx.conversationId,
        pipelineRunId: ctx.pipelineRunId || null,
        stageName: authorName,
      });
      const rec = await proposeDecisionRecord({
        roomId: room.id,
        title: args.title,
        context: args.context,
        problem: args.problem,
        decision: args.decision,
        associatedFiles: args.associated_file ? [args.associated_file] : [],
        status: 'PROPOSED',
        proposedBy: authorName,
      });
      return { success: true, decisionId: rec.id, status: rec.status };
    },
  },

  {
    name: 'meeting_room_record_decision',
    description:
      'Updates an existing Decision Record status (UNDER_DISCUSSION, ACCEPTED, REJECTED, DEFERRED). Never authorizes bypassing pipeline gates.',
    parameters: {
      decision_id: { type: 'string', description: 'Existing decision ID.', required: true },
      status: {
        type: 'string',
        description: 'One of: UNDER_DISCUSSION, ACCEPTED, REJECTED, DEFERRED.',
        required: true,
      },
      evidence: { type: 'string', description: 'Supporting technical evidence.', required: false },
    },
    execute: async (args, contextOrConversationId) => {
      const ctx = typeof contextOrConversationId === 'string'
        ? ({ conversationId: contextOrConversationId, pipelineRunId: '' } as ToolExecutionContext)
        : contextOrConversationId;
      const allowed = new Set(['UNDER_DISCUSSION', 'ACCEPTED', 'REJECTED', 'DEFERRED']);
      if (!allowed.has(args.status)) {
        throw new Error(`Invalid decision status "${args.status}".`);
      }
      const updated = await updateDecisionStatus({
        decisionId: args.decision_id,
        status: args.status as any,
        actor: ctx.stageName!,
        supportingEvidence: args.evidence,
      });
      return { success: true, decisionId: updated.id, status: updated.status };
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

export const MEMORY_READ_TOOLS = [
  'memory_search',
  'memory_grep',
  'memory_query',
  'memory_read',
  'memory_list',
] as const;
const MEMORY_READ_TOOL_SET = new Set<string>(MEMORY_READ_TOOLS);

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

export function toolsToProviderFormat(
  tools: ToolDefinition[],
  provider: string = 'ollama'
): object[] {
  if (provider === 'anthropic') {
    return tools.map(toolToAnthropicFormat);
  }
  return tools.map(toolToOllamaFormat);
}
