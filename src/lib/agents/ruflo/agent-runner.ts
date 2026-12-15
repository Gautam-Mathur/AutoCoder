import crypto from "crypto";
import { prisma } from "../../db";
import {
  runInference,
  getLLMConfig,
  InferenceOptions,
  InferenceTurnResult,
  Message,
} from "../inference";
import { getToolsForAgent } from "./toolbox";
import { executeToolLoop, ToolCallLogEntry } from "./tool-loop";
import { writeAgentOutput } from "../sml";
import { AGENT_DEFS } from "./agents";
import { StageLedger, writeExecutiveMemoryRecord, OWNERSHIP } from "./memory";
import { calculateTokenBudget } from "./token-budgeter";
import { writeVirtualFile, readVirtualFile, readVirtualFilesBatch, listVirtualFiles } from "./vfs";
import { getStageContract } from "./contracts/registry";
import { normalizeProjectPath } from "./workspace-policy";
import { resolveModule, parseTsConfigOptions } from "./module-resolver";
import {
  getPrecompiledSystemPrompt,
  markTraceTimestamp,
  recordTraceMetrics,
  resolveAgentModelRoute,
  startExecutionTrace,
} from "./runtime";
import { buildAgentContext } from "./context";
import {
  pipelineEvents,
  writeHistoryLog,
  writeRichTelemetryLog,
  type PipelineEventCallback,
} from "./pipeline-lifecycle";
import {
  VFS_OUTPUT_MAP,
  EXPECTED_FIRST_HEADERS,
  extractMdSection,
  buildArtifactContext,
  extractDependencyInterface,
  getTargetLanguagePolicy,
  buildCoderContext,
  composeAgentUserContent,
} from "./coder-context";
import { parseBlueprintFiles, classifyBlueprintDependency } from "./blueprint-graph";
import {
  sanitizeStageOutput,
  sanitizeCoderOutputForFile,
  extractLiveStreamingCode,
} from "./code-sanitizer";
import { renderLiveIncrementalPreview } from "./contracts/incremental-patcher";
import { getRelevantMeetingContext, isMeetingRoomEnabled } from "./meeting-room";

export interface RunAgentRuntimeOptions {
  pipelineRunId?: string;
  stageExecutionId?: string;
  isSetupOperation?: boolean;
  allowedMutationPaths?: string[];
  maxToolIterations?: number;
  enableTools?: boolean;
  inferenceTurnFn?: (messages: Message[], options?: InferenceOptions) => Promise<InferenceTurnResult>;
  fileIndex?: number;
  totalFiles?: number;
  allFiles?: string[];
  /** When true, keeps candidate output buffered in memory instead of writing VFS mid-stream or before validation. */
  bufferVfsWrites?: boolean;
  /** Compact surgical patch mode: avoids reloading full upstream docs/meeting history and caps output budget. */
  incrementalPatchMode?: {
    artifactName: string;
    revisionPacket: string;
    directives: string;
    baselineContent?: string;
    upstreamHints?: string;
    batchLabel?: string;
    maxOutputTokens?: number;
  };
}

export async function runAgent(
  conversationId: string,
  agentName: string,
  userPromptText: string,
  rawOnEvent: PipelineEventCallback,
  ledger: StageLedger,
  attempt: number = 1,
  customUserContent?: string,
  signal?: AbortSignal,
  validationError?: string,
  targetFile?: string,
  persistOutput: boolean = true,
  runtimeOptions?: RunAgentRuntimeOptions
): Promise<any> {
  const agentDef = AGENT_DEFS[agentName];
  if (!agentDef) {
    throw new Error(`Unknown agent: ${agentName}`);
  }

  const canonicalTargetFile = targetFile || VFS_OUTPUT_MAP[agentName] || undefined;

  const onEvent: PipelineEventCallback = (event) => rawOnEvent(event);
  onEvent({
    type: 'AGENT_START',
    agent: agentName,
    message: canonicalTargetFile
      ? `Agent ${agentName} started targeting "${canonicalTargetFile}"${runtimeOptions?.fileIndex && runtimeOptions?.totalFiles ? ` (${runtimeOptions.fileIndex} of ${runtimeOptions.totalFiles})` : ''} (Attempt ${attempt}/3)...`
      : `Agent ${agentName} started (Attempt ${attempt}/3)...`,
    data: {
      targetFile: canonicalTargetFile,
      fileIndex: runtimeOptions?.fileIndex,
      totalFiles: runtimeOptions?.totalFiles,
      allFiles: runtimeOptions?.allFiles,
    },
  });

  const startTime = Date.now();
  const trace = startExecutionTrace({
    agentName,
    conversationId,
    targetFile: canonicalTargetFile,
    mode: 'EXECUTION',
    pipelineRunId: runtimeOptions?.pipelineRunId,
    stageName: agentName,
    modelTier: agentDef.modelTier ?? null,
  });

  const patchMode = runtimeOptions?.incrementalPatchMode;

  // Concurrent bootstrap: fetch cached LLM config, batched upstream artifacts & Meeting Room context in parallel
  const [config, upstreamContext, prefetchedMeetingContext] = await Promise.all([
    getLLMConfig(),
    patchMode || (agentName === 'Coder' && targetFile)
      ? Promise.resolve('')
      : buildArtifactContext(conversationId, agentName),
    !patchMode && isMeetingRoomEnabled()
      ? getRelevantMeetingContext({
          conversationId,
          targetFiles: canonicalTargetFile ? [canonicalTargetFile] : [],
          limitMessages: 6,
        }).catch(() => '')
      : Promise.resolve(''),
  ]);

  const tierRoutingEnabled = config.provider === 'ollama' && config.tierRoutingEnabled !== false;
  const tierModels = tierRoutingEnabled
    ? {
        '7B': config.ollamaModel7b,
        '14B': config.ollamaModel14b,
        '30B': config.ollamaModel30b,
      }
    : undefined;
  const route = resolveAgentModelRoute({
    agentName,
    provider: config.provider,
    configuredModel:
      config.provider === 'ollama'
        ? config.ollamaModel
        : config.provider === 'openai'
        ? config.openaiModel
        : config.anthropicModel,
    tierModels,
    enableTierRouting: tierRoutingEnabled,
  });
  const resolvedModelTag = route.deterministicOnly ? 'deterministic' : route.modelTag;
  recordTraceMetrics(trace.correlationId, {
    model: resolvedModelTag,
    modelTier: route.modelTier,
  });

  const permittedTools =
    agentDef.tools.length > 0 &&
    Boolean(runtimeOptions?.pipelineRunId) &&
    runtimeOptions?.enableTools !== false &&
    process.env.MOCK_INFERENCE !== 'true'
      ? getToolsForAgent(agentDef.tools)
      : [];

  const constraintsBlock = `Active System Constraints:
- Output MUST be valid structured markdown matching the exact header specifications.
- Do NOT wrap your entire response in markdown code blocks (\`\`\`markdown). Return raw text directly.`;

  let toolsGuidance = '';
  if (permittedTools.length > 0) {
    if (agentName === 'Coder' && targetFile) {
      toolsGuidance = `=== WORKSPACE TOOLS ENABLED (SCOPED TO ${targetFile}) ===
You have interactive workspace tools to verify dependencies and check syntax before finishing:
- list_files(): list existing workspace files.
- read_file({ file_path }): inspect exact exports, types, or DOM IDs in dependency files (returns contentHash required for apply_diff).
- write_file({ file_path, content }): write the complete file content to "${targetFile}".
- apply_diff({ file_path, start_line, end_line, new_content, expected_content_hash }): surgically patch "${targetFile}" after reading it.
- check_syntax({ file_path }): run TypeScript/JavaScript compiler syntax & type diagnostics on "${targetFile}".
- typecheck(): run workspace-wide tsc --noEmit if tsconfig.json exists.
- memory_search/memory_grep/memory_query/memory_read/memory_list: inspect persistent SSD project memory (accepted specs, decisions, findings).
Mutation scope is strictly restricted to "${targetFile}". If you write or patch "${targetFile}" using tools, always call check_syntax on "${targetFile}" and fix any reported errors before finishing, then return a brief summary or final code. If you do not call write_file or apply_diff, output ONLY the raw complete source code for "${targetFile}".`;
    } else if (agentName === 'Debugger') {
      toolsGuidance = `=== WORKSPACE TOOLS DIAGNOSTIC & REPAIR GUIDANCE ===
You have access to authorized workspace tools (${permittedTools.map((t) => t.name).join(', ')}).
- Use read_file({ file_path }) before apply_diff to inspect exact lines and obtain expected_content_hash (= contentHash).
- Use memory_search/memory_grep/memory_query/memory_read/memory_list to retrieve relevant specs, decisions, or project findings without reloading full docs.
- Use check_syntax, typecheck, or build_project to verify fixes against the actual workspace.
- Only describe modifications in ### Patches Applied and verification results in ### Verification that reflect real edits and actual checks.`;
    }
  }

  const systemInstructions = patchMode
    ? [
        `You are ${agentName} making DIRECT IN-PLACE TARGETED EDITS inside existing artifact "${patchMode.artifactName}".`,
        `RULES:`,
        `- Output ONLY minimal \`<<<<<<< SEARCH / ======= / >>>>>>> REPLACE\` blocks (1–4 anchor lines per hunk) targeting ONLY lines that must change or expand.`,
        `- NEVER output unchanged blocks where SEARCH and REPLACE are identical. NEVER re-echo untouched models, endpoints, files, or sections.`,
        `- To insert a new item/endpoint inside a section, match 1–2 neighboring anchor lines in SEARCH and return those lines plus the new entry in REPLACE.`,
        `- Copy anchor lines in SEARCH verbatim so edits apply cleanly in place.`,
        `- Address EVERY finding in the revision directives while keeping all [LOCKED] and untouched lines completely intact.`,
      ].join('\n')
    : getPrecompiledSystemPrompt({
        agentName,
        basePrompt: agentDef.systemPrompt,
        constraintsBlock: agentName === 'Coder' ? '' : constraintsBlock,
        toolsSignature: permittedTools.map((t) => t.name).join(','),
        toolsGuidance,
      });

  const isInProgressPlaceholder = (content: string | null | undefined): boolean =>
    !content || /^<!--\s*Stage:\s*[\s\S]*?in progress\.\.\.\s*-->$/i.test(content.trim());

  let userContent: string;
  if (patchMode) {
    userContent = [
      patchMode.revisionPacket,
      patchMode.upstreamHints ? `=== REFERENCED UPSTREAM CONSTRAINTS ===\n${patchMode.upstreamHints}` : '',
      `=== REVISION DIRECTIVES TO RESOLVE ===\n${patchMode.directives}`,
      `=== ORIGINAL REQUEST SUMMARY ===\n${userPromptText.slice(0, 800)}`,
    ]
      .filter(Boolean)
      .join('\n\n');
  } else if (agentName === 'Coder' && targetFile) {
    const blueprintText = await readVirtualFile(conversationId, 'blueprint.md');
    let targetSection = '';
    let dependencyInterfaces = '';
    const includedDepPaths = new Set<string>();

    if (blueprintText) {
      const parsedSections = parseBlueprintFiles(blueprintText);
      const normalizedTarget = normalizeProjectPath(targetFile).toLowerCase();
      const match = parsedSections.find(
        (s) => normalizeProjectPath(s.file).toLowerCase() === normalizedTarget
      );
      if (match) {
        targetSection = match.rawSection;
        const workspaceFiles = await listVirtualFiles(conversationId);
        const tsConfigContent = (await readVirtualFile(conversationId, 'tsconfig.json')) || '';
        const tsOptions = parseTsConfigOptions(tsConfigContent);
        const allKnownFiles = Array.from(
          new Set([
            ...workspaceFiles.map((f) => normalizeProjectPath(f)),
            ...parsedSections.map((s) => normalizeProjectPath(s.file)),
          ])
        );
        const moduleContext = {
          files: allKnownFiles,
          baseUrl: tsOptions.baseUrl || '.',
          paths: tsOptions.paths || {
            '@/*': ['./src/*', './*'],
            '~/*': ['./src/*', './*'],
          },
        };
        const isHtmlTarget = normalizedTarget.endsWith('.html');

        for (const dep of match.dependencies) {
          if (classifyBlueprintDependency(dep) !== 'LOCAL_FILE') continue;

          const resolvedDependency = resolveModule(targetFile, dep, moduleContext);
          if (!resolvedDependency) {
            throw new Error(
              `Coder preflight failed for "${targetFile}": local dependency "${dep}" could not be resolved from the Blueprint.`
            );
          }

          const depContent = await readVirtualFile(conversationId, resolvedDependency);
          if (isInProgressPlaceholder(depContent)) {
            // Static HTML entry templates run before their linked .css/.js assets so they can establish DOM IDs;
            // forward asset mount references in HTML must not trigger missing-dependency failures.
            if (isHtmlTarget) {
              continue;
            }
            throw new Error(
              `Coder preflight failed for "${targetFile}": required dependency "${resolvedDependency}" is not present in the VFS.`
            );
          }

          const normResolved = normalizeProjectPath(resolvedDependency);
          includedDepPaths.add(normResolved.toLowerCase());
          const iface = extractDependencyInterface(normResolved, depContent!);
          dependencyInterfaces += `${normResolved}:\n${iface}\n`;
        }

        // For static HTML CSS/JS targets, also surface the already-generated HTML host entry's DOM contract
        // even when Blueprinter declared the asset link on index.html rather than on style.css/script.js.
        if (!isHtmlTarget && /\.(?:css|scss|js|mjs)$/i.test(normalizedTarget)) {
          for (const htmlSection of parsedSections) {
            const normHtml = normalizeProjectPath(htmlSection.file);
            if (!normHtml.toLowerCase().endsWith('.html')) continue;
            if (includedDepPaths.has(normHtml.toLowerCase())) continue;
            const referencesTarget = htmlSection.dependencies.some(
              (d) => normalizeProjectPath(d).toLowerCase() === normalizedTarget
            );
            if (referencesTarget || normHtml.toLowerCase() === 'index.html') {
              const htmlContent = await readVirtualFile(conversationId, normHtml);
              if (htmlContent && !isInProgressPlaceholder(htmlContent)) {
                includedDepPaths.add(normHtml.toLowerCase());
                const htmlIface = extractDependencyInterface(normHtml, htmlContent);
                dependencyInterfaces += `${normHtml}:\n${htmlIface}\n`;
              }
            }
          }
        }
      }
    }

    if (!targetSection) {
      const archText = await readVirtualFile(conversationId, 'architecture.md');
      const techStackSummary = archText ? extractMdSection(archText, 'Tech Stack') : '';
      targetSection = `### File: ${targetFile}\n- **Purpose**: Configuration and build manifest for ${targetFile}\n- **Dependencies**: Grounded from Architecture Tech Stack: ${techStackSummary.replace(/\n+/g, ' ').trim() || 'Required project dependencies'}\n- **Exports**: None`;
    }

    let coderContext = await buildCoderContext(conversationId, targetSection, dependencyInterfaces);

    const existingFileInVfs = await readVirtualFile(conversationId, targetFile);
    let partialInflowBlock = '';
    const repairInstructionsAlreadyHaveTarget = Boolean(
      customUserContent && customUserContent.includes('(TARGET_FILE:')
    );

    if (existingFileInVfs && !isInProgressPlaceholder(existingFileInVfs) && existingFileInVfs.trim().length > 0) {
      const existingClean = sanitizeCoderOutputForFile(existingFileInVfs, targetFile);
      const isCompleteValidSource = existingClean.trim().length > 0;

      if (!isCompleteValidSource && existingFileInVfs.trim().length > 50) {
        partialInflowBlock = `\n\n=== EXISTING PARTIAL / REPAIR IMPLEMENTATION FOR "${targetFile}" ===\n` +
          `A partial implementation (${existingFileInVfs.length} bytes) was generated prior to interruption:\n` +
          `\`\`\`\n${existingFileInVfs.slice(0, 8000)}\n\`\`\`\n` +
          `CRITICAL INSTRUCTION: Inspect this existing partial code. Fix any syntax errors (e.g. unclosed functions or braces), complete any missing sections, and output or write the COMPLETE, VALID file. Do NOT start from scratch unless the partial logic is completely invalid.`;
      } else if (isCompleteValidSource && !repairInstructionsAlreadyHaveTarget) {
        const targetSnapshot = existingClean.slice(0, 24000);
        const wasTruncated = existingClean.length > targetSnapshot.length;
        coderContext +=
          `\n\n=== EXISTING TARGET FILE: ${targetFile} ===\n` +
          `${targetSnapshot}` +
          (wasTruncated ? '\n[Existing target snapshot truncated at 24,000 characters.]' : '') +
          `\n=== END EXISTING TARGET FILE ===\n`;
      }
    }

    const inflowDesc = partialInflowBlock
      ? `Blueprint + dependencies + Inflow Partial Attempt (${existingFileInVfs?.length} bytes)`
      : `Blueprint section + tech stack dependencies (${coderContext.length.toLocaleString()} chars)`;

    onEvent({
      type: 'AGENT_LOG',
      agent: 'Coder',
      message: `📥 Inflow Context for ${targetFile}: ${inflowDesc}`,
    });
    const retryPrefix =
      attempt > 1
        ? `[RETRY ${attempt}/3] Your previous implementation of ${targetFile} had errors:\n${
            validationError || 'Fix all syntax, import, and logic errors.'
          }\nPlease fix these issues and output the complete, corrected code.\n\n`
        : '';

    const langPolicy = getTargetLanguagePolicy(targetFile);
    const langPolicyBlock = `### Target Language Policy (${langPolicy.language.toUpperCase()})\n` +
      langPolicy.rules.map(r => `- ${r}`).join('\n');

    userContent =
      `${retryPrefix}TARGET FILE TO IMPLEMENT: ${targetFile}\n` +
      `Output ONLY the complete raw source code for "${targetFile}". Do NOT output markdown code fences or headers.\n\n` +
      `${langPolicyBlock}\n\n` +
      `${coderContext}${partialInflowBlock}\n\n` +
      `=== ORIGINAL USER REQUEST ===\nOriginal Request:\n"${userPromptText}"` +
      `${customUserContent ? `\n\n=== ADDITIONAL DIRECTIVES ===\n${customUserContent}` : ''}`;

    const coderBuiltContext = await buildAgentContext({
      conversationId,
      pipelineRunId: runtimeOptions?.pipelineRunId || conversationId,
      agentName,
      mode: 'EXECUTION',
      stageName: agentName,
      assignment: `Implement ${targetFile}`,
      maxInputTokens: 2000,
      targetFile,
      modelTag: resolvedModelTag,
      correlationId: trace.correlationId,
    }).catch(() => null);

    if (coderBuiltContext?.integrityReport.status === 'BLOCKED') {
      throw new Error(
        `Context Integrity Gate BLOCKED ${agentName}: ${coderBuiltContext.integrityReport.blockers.join('; ')}`
      );
    }
    if (coderBuiltContext?.userContext) {
      const committedMatch = coderBuiltContext.userContext.match(
        /(=== COMMITTED DECISIONS \(BINDING EXECUTION AUTHORITY\) ===[\s\S]*?)(?=\n\n===|\n*$)/
      );
      const ssdMatch = coderBuiltContext.userContext.match(
        /(=== PERSISTENT AGENT MEMORY \(SSD INDEX\) ===[\s\S]*?)(?=\n\n===|\n*$)/
      );
      const extraBlocks = [committedMatch?.[1], ssdMatch?.[1]].filter(Boolean).join('\n\n');
      if (extraBlocks) {
        userContent = `${userContent}\n\n${extraBlocks}`;
      }
    }
  } else {
    const { budget: earlyBudget } = calculateTokenBudget(agentName, ledger);
    const builtContext = await buildAgentContext({
      conversationId,
      pipelineRunId: runtimeOptions?.pipelineRunId || conversationId,
      agentName,
      mode: 'EXECUTION',
      stageName: agentName,
      assignment: canonicalTargetFile
        ? `Target: ${canonicalTargetFile}\nOriginal Request:\n${userPromptText}`
        : `Original Request:\n${userPromptText}`,
      maxInputTokens: Math.min(earlyBudget, 12000),
      targetFile: canonicalTargetFile,
      modelTag: resolvedModelTag,
      correlationId: trace.correlationId,
      customDirectives: customUserContent,
    }).catch(() => null);

    if (builtContext?.integrityReport.status === 'BLOCKED') {
      throw new Error(
        `Context Integrity Gate BLOCKED ${agentName}: ${builtContext.integrityReport.blockers.join('; ')}`
      );
    }

    const legacyComposed = composeAgentUserContent({
      upstreamContext,
      customUserContent,
      userPromptText,
      attempt,
      validationError,
    });

    if (builtContext && !upstreamContext.trim() && attempt === 1 && !validationError) {
      userContent = builtContext.userContext.includes('Original Request:')
        ? builtContext.userContext
        : `${builtContext.userContext}\n\nOriginal Request:\n${userPromptText}`;
    } else if (builtContext?.userContext) {
      const committedMatch = builtContext.userContext.match(
        /(=== COMMITTED DECISIONS \(BINDING EXECUTION AUTHORITY\) ===[\s\S]*?)(?=\n\n===|\n*$)/
      );
      const ssdMatch = builtContext.userContext.match(
        /(=== PERSISTENT AGENT MEMORY \(SSD INDEX\) ===[\s\S]*?)(?=\n\n===|\n*$)/
      );
      const extras = [
        committedMatch?.[1] && !legacyComposed.includes('COMMITTED DECISIONS') ? committedMatch[1] : '',
        ssdMatch?.[1] && !legacyComposed.includes('PERSISTENT AGENT MEMORY') ? ssdMatch[1] : '',
      ]
        .filter(Boolean)
        .join('\n\n');
      userContent = extras ? `${legacyComposed}\n\n${extras}` : legacyComposed;
    } else {
      userContent = legacyComposed;
    }
  }

  // Selective Meeting Room context injection (pre-fetched concurrently above)
  if (prefetchedMeetingContext && prefetchedMeetingContext.includes('\n\n')) {
    userContent = `${userContent}\n\n${prefetchedMeetingContext}`;
  }
  markTraceTimestamp(trace.correlationId, 'promptConstructionEndAt');

  let requiredArtifactNames: string[] = [];
  try {
    const contract = getStageContract(agentName);
    requiredArtifactNames = contract.inputArtifacts.map((i) => i.name);
  } catch (e) {
    requiredArtifactNames = [];
  }

  const contextTelemetry = {
    requiredArtifacts: requiredArtifactNames,
    upstreamContextIncluded: upstreamContext.trim().length > 0,
    customContextIncluded: !!customUserContent?.trim(),
    originalRequestIncluded: userContent.includes('Original Request:'),
    requiredArtifactsPresent: requiredArtifactNames.map((artifact) => ({
      artifact,
      included: userContent.includes(`=== ARTIFACT: ${artifact} ===`),
    })),
  };

  if (agentName === 'Architect' && !patchMode) {
    const missingRequiredContext = contextTelemetry.requiredArtifactsPresent
      .filter((item) => !item.included)
      .map((item) => item.artifact);

    if (missingRequiredContext.length > 0) {
      throw new Error(
        `Architect context invariant violated. Required artifacts were not included in the inference input: ${missingRequiredContext.join(', ')}`
      );
    }
  }

  const budgetInfo = calculateTokenBudget(agentName, ledger);
  const budget = patchMode
    ? Math.min(budgetInfo.budget, patchMode.maxOutputTokens ?? 2048)
    : budgetInfo.budget;
  const timeoutMs = budgetInfo.timeoutMs;

  await writeHistoryLog(
    conversationId,
    agentName,
    'Started',
    canonicalTargetFile
      ? `Agent ${agentName} started targeting "${canonicalTargetFile}"${runtimeOptions?.fileIndex && runtimeOptions?.totalFiles ? ` (${runtimeOptions.fileIndex} of ${runtimeOptions.totalFiles})` : ''} (Attempt ${attempt}/3)... Estimated tokens: ${budget}`
      : `Agent ${agentName} started (Attempt ${attempt}/3)... Estimated tokens: ${budget}`
  );

  if (canonicalTargetFile && !runtimeOptions?.bufferVfsWrites && (persistOutput || agentName === 'Coder')) {
    const runId =
      runtimeOptions?.pipelineRunId ||
      (await prisma.pipelineRun.findUnique({ where: { conversationId } }))?.id ||
      'system-run';
    const existing = await readVirtualFile(conversationId, canonicalTargetFile).catch(() => null);
    if (!existing || existing.trim().length === 0) {
      await writeVirtualFile(
        conversationId,
        canonicalTargetFile,
        `<!-- Stage: ${agentName} (${canonicalTargetFile}) in progress... -->\n`,
        {
          pipelineRunId: runId,
          allowControlPlane: true,
        }
      ).catch(() => {});
    }
  }

  const resolvedInflowArtifacts = requiredArtifactNames.map((art) => ({
    name: art,
    included: userContent.includes(`=== ARTIFACT: ${art} ===`),
  }));

  const inflowItemsList = patchMode
    ? [
        patchMode.artifactName,
        'Revision Directives',
        ...(patchMode.batchLabel ? [`Sections: ${patchMode.batchLabel}`] : []),
      ]
    : [
        ...(resolvedInflowArtifacts.filter((a) => a.included).map((a) => a.name)),
        ...(userContent.includes('Original Request:') || !upstreamContext.trim() ? ['User Prompt'] : []),
        ...(customUserContent ? ['Directives/Repair Feedback'] : []),
      ];

  const inflowCharCount = patchMode
    ? patchMode.revisionPacket.length + patchMode.directives.length + (patchMode.upstreamHints?.length || 0)
    : upstreamContext.length + userPromptText.length;

  const inflowDesc = inflowItemsList.length > 0
    ? `[${inflowItemsList.join(', ')}] (${inflowCharCount.toLocaleString()} chars)`
    : upstreamContext.trim().length > 0
    ? `Upstream specifications (${upstreamContext.length.toLocaleString()} chars)`
    : userPromptText
    ? `User Prompt (${userPromptText.length.toLocaleString()} chars)`
    : 'System Directives';

  const resolvedInflowFiles = patchMode
    ? [patchMode.artifactName]
    : resolvedInflowArtifacts.filter((a) => a.included).map((a) => a.name);
  const availableToolNames = permittedTools.map((t) => t.name);

  const evtReadingInflow = {
    type: 'AGENT_INFLOW_READING',
    agent: agentName,
    message: patchMode
      ? `📥 Reading Patch Inflow for "${canonicalTargetFile || patchMode.artifactName}"${patchMode.batchLabel ? ` (${patchMode.batchLabel})` : ''}: ${inflowDesc}`
      : canonicalTargetFile && runtimeOptions?.fileIndex && runtimeOptions?.totalFiles
      ? `📥 Reading Inflow Context for "${canonicalTargetFile}" (${runtimeOptions.fileIndex}/${runtimeOptions.totalFiles}): ${inflowDesc}`
      : canonicalTargetFile
      ? `📥 Reading Inflow Context for "${canonicalTargetFile}": ${inflowDesc}`
      : `📥 Reading Inflow Context: ${inflowDesc}`,
    data: {
      inflow: inflowDesc,
      inflowArtifacts: inflowItemsList,
      inflowFiles: resolvedInflowFiles,
      availableTools: availableToolNames,
      targetFile: canonicalTargetFile,
      fileIndex: runtimeOptions?.fileIndex,
      totalFiles: runtimeOptions?.totalFiles,
      allFiles: runtimeOptions?.allFiles,
      model: resolvedModelTag,
    },
  };
  onEvent(evtReadingInflow);
  pipelineEvents.emit(`event:${conversationId}`, evtReadingInflow);

  onEvent({
    type: 'AGENT_LOG',
    agent: agentName,
    message: `Running inference on model ${resolvedModelTag} (tier ${route.modelTier || 'none'}, Budget: ${budget} tokens, Timeout: ${Math.round(timeoutMs / 1000)}s)...`,
  });

  let tokenCount = 0;
  let chunkBuffer = '';
  let fullAccumulatedText = '';
  let lastEmittedTime = Date.now();
  let lastVfsFlushTime = 0;
  let hasEmittedOutflowStart = false;

  const onChunkHandler = (chunk: string) => {
    tokenCount += Math.max(1, Math.round(chunk.length / 4));
    chunkBuffer += chunk;
    fullAccumulatedText += chunk;
    if (chunkBuffer.length > 4000) {
      chunkBuffer = chunkBuffer.slice(-4000); // rolling 4000-char window of live generated code/markdown
    }

    if (!hasEmittedOutflowStart) {
      hasEmittedOutflowStart = true;
      const evtOutflow = {
        type: 'AGENT_OUTFLOW_STARTING',
        agent: agentName,
        message: canonicalTargetFile && runtimeOptions?.fileIndex && runtimeOptions?.totalFiles
          ? `📤 Synthesizing Outflow into "${canonicalTargetFile}" (${runtimeOptions.fileIndex}/${runtimeOptions.totalFiles})...`
          : `📤 Synthesizing Outflow into ${canonicalTargetFile || agentName}...`,
        data: {
          targetFile: canonicalTargetFile,
          fileIndex: runtimeOptions?.fileIndex,
          totalFiles: runtimeOptions?.totalFiles,
          allFiles: runtimeOptions?.allFiles,
        },
      };
      onEvent(evtOutflow);
      pipelineEvents.emit(`event:${conversationId}`, evtOutflow);
    }

    const liveCode = patchMode?.baselineContent
      ? renderLiveIncrementalPreview({
          baseContent: patchMode.baselineContent,
          rawStreamingText: fullAccumulatedText,
        })
      : extractLiveStreamingCode(fullAccumulatedText, canonicalTargetFile || targetFile);

    const now = Date.now();
    if (canonicalTargetFile && !runtimeOptions?.bufferVfsWrites && (persistOutput || agentName === 'Coder') && now - lastVfsFlushTime > 2500) {
      lastVfsFlushTime = now;
      const runId =
        runtimeOptions?.pipelineRunId ||
        'system-run';
      const flushContent = liveCode.trim().length > 0 ? liveCode : '';
      if (flushContent) {
        writeVirtualFile(conversationId, canonicalTargetFile, flushContent, {
          pipelineRunId: runId,
          allowControlPlane: true,
        }).catch(() => {});
      }
    }

    if (now - lastEmittedTime > 80) {
      lastEmittedTime = now;

      const speculativeApis = Array.from(chunkBuffer.matchAll(/(GET|POST|PUT|DELETE|PATCH)\s+(\/[a-zA-Z0-9_\-\/]+)/gi))
        .map(m => ({ method: m[1].toUpperCase(), route: m[2] }));
      const speculativeEntities = Array.from(chunkBuffer.matchAll(/(?:model|entity|table|struct)\s+([A-Z][a-zA-Z0-9]+)/gi))
        .map(m => m[1]);
      const speculativeFiles = Array.from(chunkBuffer.matchAll(/(?:File:|Path:|`)([a-zA-Z0-9_\-\/]+\.(?:html|css|js|ts|jsx|tsx|json|md))/gi))
        .map(m => m[1]);

      const evt = {
        type: 'AGENT_STREAM_PROGRESS',
        agent: agentName,
        message: canonicalTargetFile && runtimeOptions?.fileIndex && runtimeOptions?.totalFiles
          ? `Streaming agent output for "${canonicalTargetFile}" (${runtimeOptions.fileIndex}/${runtimeOptions.totalFiles})...`
          : `Streaming agent output for ${canonicalTargetFile || agentName}...`,
        data: {
          tokenCount,
          maxTokens: budget,
          latestText: chunkBuffer,
          fullText: fullAccumulatedText,
          liveCode,
          targetFile: canonicalTargetFile,
          fileIndex: runtimeOptions?.fileIndex,
          totalFiles: runtimeOptions?.totalFiles,
          allFiles: runtimeOptions?.allFiles,
          apis: speculativeApis.slice(-5),
          entities: Array.from(new Set(speculativeEntities)).slice(-6),
          files: Array.from(new Set(speculativeFiles)).slice(-8),
        },
      };
      onEvent(evt);
    }
  };

  let rawResponse = '';
  let toolExecutions: ToolCallLogEntry[] = [];
  let mutatedFiles: string[] = [];
  let toolIterations = 1;

  if (permittedTools.length > 0) {
    onEvent({
      type: 'AGENT_LOG',
      agent: agentName,
      message: `🧰 Tool runtime enabled for ${agentName} (${permittedTools.map((t) => t.name).join(', ')})`,
    });

    const loopResult = await executeToolLoop({
      messages: [
        { role: 'system', content: systemInstructions },
        { role: 'user', content: userContent },
      ],
      tools: permittedTools,
      toolContext: {
        conversationId,
        pipelineRunId: runtimeOptions?.pipelineRunId || '',
        stageExecutionId: runtimeOptions?.stageExecutionId,
        stageName: agentName,
        isSetupOperation: runtimeOptions?.isSetupOperation,
        allowedMutationPaths: runtimeOptions?.allowedMutationPaths,
      },
      inferenceOptions: {
        model: agentDef.model,
        temperature: agentDef.temperature,
        maxTokens: budget,
        timeoutMs,
        signal,
        onChunk: onChunkHandler,
        correlationId: trace.correlationId,
        conversationId,
        agentName,
        priority: 'HIGH',
      },
      maxIterations: runtimeOptions?.maxToolIterations ?? (agentName === 'Debugger' ? 10 : 8),
      onEvent,
      ...(runtimeOptions?.inferenceTurnFn ? { inferenceTurnFn: runtimeOptions.inferenceTurnFn } : {}),
    });

    rawResponse = loopResult.content;
    toolExecutions = loopResult.toolExecutions;
    mutatedFiles = loopResult.mutatedFiles;
    toolIterations = loopResult.iterations;
  } else {
    rawResponse = await runInference(
      [
        { role: 'system', content: systemInstructions },
        { role: 'user', content: userContent },
      ],
      {
        model: agentDef.model,
        temperature: agentDef.temperature,
        maxTokens: budget,
        timeoutMs,
        signal,
        onChunk: onChunkHandler,
        correlationId: trace.correlationId,
        conversationId,
        agentName,
        priority: 'HIGH',
      }
    );
  }

  const normTargetFile = targetFile ? normalizeProjectPath(targetFile) : '';
  let mutatedTargetViaTool = false;

  let finalContent: string;
  if (agentName === 'Coder') {
    if (
      normTargetFile &&
      mutatedFiles.some((mf) => mf.toLowerCase() === normTargetFile.toLowerCase())
    ) {
      const persistedVfsContent = await readVirtualFile(conversationId, normTargetFile);
      if (persistedVfsContent && persistedVfsContent.trim().length > 0) {
        finalContent = persistedVfsContent;
        mutatedTargetViaTool = true;
      } else {
        finalContent = sanitizeCoderOutputForFile(rawResponse, targetFile);
      }
    } else {
      finalContent = sanitizeCoderOutputForFile(rawResponse, targetFile);
    }
  } else {
    finalContent = sanitizeStageOutput(rawResponse, patchMode ? undefined : EXPECTED_FIRST_HEADERS[agentName]);
  }

  // If agent specifies an output filename in VFS_OUTPUT_MAP, write to VFS
  const outputFilename = VFS_OUTPUT_MAP[agentName];
  if (outputFilename && persistOutput && !runtimeOptions?.bufferVfsWrites) {
    const runId =
      runtimeOptions?.pipelineRunId ||
      (await prisma.pipelineRun.findUnique({ where: { conversationId } }))?.id ||
      'system-run';
    await writeVirtualFile(conversationId, outputFilename, finalContent, {
      pipelineRunId: runId,
      allowControlPlane: true,
    });
  }

  const durationMs = Date.now() - startTime;
  const estimatedTokens = Math.round((systemInstructions.length + userContent.length + finalContent.length) / 4);

  const STAGE_TELEMETRY_STATUS = 'Completed';
  // Run independent post-inference telemetry & history persistence concurrently
  const [, , inferenceId] = await Promise.all([
    writeRichTelemetryLog({
      conversationId,
      agentName,
      status: STAGE_TELEMETRY_STATUS,
      richLog: {
        telemetryType: 'rich_step_log',
        correlationId: trace.correlationId,
        executionMemory: { stage: agentName },
        orchestration: {
          durationMs,
          toolIterations,
          toolCallCount: toolExecutions.length,
          mutatedFiles,
        },
        inflow: { systemInstructions, userContent, context: contextTelemetry },
        thought: finalContent,
        ...(toolExecutions.length > 0 ? { toolExecutions } : {}),
        model: resolvedModelTag,
        budget,
        timeoutMs,
      },
    }),
    writeAgentOutput({
      conversationId,
      agentName,
      stage: agentName,
      schemaVersion: '2.0.0',
      model: resolvedModelTag,
      validatedJson: { content: finalContent },
      executionTime: durationMs,
      tokenUsage: estimatedTokens,
      attempt,
    }),
    writeExecutiveMemoryRecord({
      conversationId,
      agentName,
      contentMd: finalContent,
      filePath: targetFile,
      tokenCount: estimatedTokens,
      durationMs,
      consumedInferenceIds: [],
    }),
    writeHistoryLog(
      conversationId,
      agentName,
      'Completed',
      canonicalTargetFile
        ? `Agent ${agentName} completed file "${canonicalTargetFile}"${runtimeOptions?.fileIndex && runtimeOptions?.totalFiles ? ` (${runtimeOptions.fileIndex} of ${runtimeOptions.totalFiles})` : ''} in ${durationMs}ms (${finalContent.length} bytes generated${toolExecutions.length > 0 ? `, ${toolExecutions.length} tool call(s)` : ''}). Estimated tokens: ${estimatedTokens}`
        : `Agent ${agentName} completed in ${durationMs}ms (${finalContent.length} bytes generated${toolExecutions.length > 0 ? `, ${toolExecutions.length} tool call(s)` : ''}). Estimated tokens: ${estimatedTokens}`
    ),
  ]);

  markTraceTimestamp(trace.correlationId, 'artifactPersistedAt');
  markTraceTimestamp(trace.correlationId, 'completedAt');
  recordTraceMetrics(trace.correlationId, { status: 'COMPLETED' });

  // 2. Synchronize in-flight ledger so subsequent stages in this run see fresh data
  const fieldName = (OWNERSHIP as any)[agentName]?.[0];
  if (fieldName && ledger && !runtimeOptions?.bufferVfsWrites) {
    if (agentName === 'Coder' && targetFile) {
      const currentCoder = ledger.read('coder') || {};
      currentCoder[targetFile] = { content: finalContent };
      (ledger.getState() as any).coder = currentCoder;
    } else {
      (ledger.getState() as any)[fieldName] = { content: finalContent };
    }
  }

  onEvent({
    type: 'AGENT_LOG',
    agent: agentName,
    message: `Agent ${agentName} completed in ${durationMs}ms (${finalContent.length} bytes generated${toolExecutions.length > 0 ? `, ${toolExecutions.length} tool call(s)` : ''}). [${inferenceId}]`,
  });

  return {
    content: finalContent,
    raw: rawResponse,
    mutatedViaTool: mutatedTargetViaTool,
    mutatedFiles,
    toolExecutions,
  };
}
