/**
 * @file Core execution harness for running individual Ruflo pipeline agents.
 * Handles RAID+ prompt composition, context building and integrity gating,
 * model/tier routing, tool-loop vs single-turn inference, output sanitization,
 * and post-run persistence/telemetry delegation.
 */
import {
  getLLMConfig,
  InferenceOptions,
  InferenceTurnResult,
  Message,
  runInference,
} from '../inference';
import { createAgentStreamChunkHandler } from './agent-stream-buffer';
import { emitRaidPromptTelemetry, persistAgentRunOutcome } from './agent-telemetry';
import { AGENT_DEFS } from './agents';
import { buildAgentAction } from './context/prompting/actions';
import { sanitizeCoderOutputForFile, sanitizeStageOutput } from './code-sanitizer';
import {
  buildArtifactContext,
  composeAgentUserContent,
  EXPECTED_FIRST_HEADERS,
  prepareCoderTargetInflow,
  VFS_OUTPUT_MAP,
} from './coder-context';
import {
  buildAgentContext,
  composeRaidPrompt,
  estimateTokensForModel,
  evaluateContextIntegrity,
  selectTaskGuidelines,
  type BuiltAgentContext,
  type ContextSourceRef,
} from './context';
import { getStageContract } from './contracts/registry';
import type { StageLedger } from './memory';
import { pipelineEvents, writeHistoryLog, type PipelineEventCallback } from './pipeline-lifecycle';
import {
  getPerformanceConfig,
  markTraceTimestamp,
  recordTraceMetrics,
  resolveAgentModelRoute,
  startExecutionTrace,
} from './runtime';
import { calculateTokenBudget } from './token-budgeter';
import { executeToolLoop, type ToolCallLogEntry } from './tool-loop';
import { getToolsForAgent } from './toolbox';
import { readVirtualFile } from './vfs';
import { normalizeProjectPath } from './workspace-policy';

/**
 * Optional runtime overrides and mode flags for {@link runAgent}.
 */
export interface RunAgentRuntimeOptions {
  pipelineRunId?: string;
  stageExecutionId?: string;
  isSetupOperation?: boolean;
  allowedMutationPaths?: string[];
  maxToolIterations?: number;
  maxInputTokens?: number;
  enableTools?: boolean;
  inferenceTurnFn?: (messages: Message[], options?: InferenceOptions) => Promise<InferenceTurnResult>;
  fileIndex?: number;
  totalFiles?: number;
  allFiles?: string[];
  /** When true, keeps candidate output buffered in memory instead of writing VFS mid-stream or before validation. */
  bufferVfsWrites?: boolean;
  /** Compact surgical patch mode: avoids reloading full upstream docs and caps output budget. */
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

/**
 * Builds deterministic, static workspace-tool instructions injected into the
 * RAID+ system prefix for tool-enabled agents (`Coder`, `Debugger`).
 * Kept byte-static across iterations for `Coder` to preserve KV prefix cache hits.
 *
 * @param agentName - Logical Ruflo stage name.
 * @param permittedToolNames - Authorized tool identifiers available to the stage.
 * @returns Static tool guidance block, or empty string when no tools apply.
 */
function buildStaticToolsGuidance(agentName: string, permittedToolNames: string[]): string {
  if (permittedToolNames.length === 0) return '';
  if (agentName === 'Coder') {
    // Byte-static across every targetFile so Ollama KV prefix cache stays 100% warm across file iterations
    return `=== WORKSPACE TOOLS ENABLED (SCOPED TO ACTIVE TARGET FILE) ===
You have interactive workspace tools to verify dependencies and check syntax before finishing:
- list_files(): list existing workspace files.
- read_file({ file_path }): inspect exact exports, types, or DOM IDs in dependency files (returns contentHash required for apply_diff).
- write_file({ file_path, content }): write complete file content to the active target file declared in ACTION/TASK GUIDELINES.
- apply_diff({ file_path, start_line, end_line, new_content, expected_content_hash }): surgically patch the active target file after reading it.
- check_syntax({ file_path }): run TypeScript/JavaScript compiler syntax & type diagnostics on the active target file.
- typecheck(): run workspace-wide tsc --noEmit if tsconfig.json exists.
- memory_search/memory_grep/memory_query/memory_read/memory_list: inspect persistent SSD project memory (accepted specs, findings).
Mutation scope is strictly restricted to the active target file in userPrompt. Always run check_syntax on the written file before finishing, or output ONLY the raw complete source code.`;
  }
  if (agentName === 'Debugger') {
    return `=== WORKSPACE TOOLS DIAGNOSTIC & REPAIR GUIDANCE ===
You have access to authorized workspace tools (${permittedToolNames.join(', ')}).
- Use read_file({ file_path }) before apply_diff to inspect exact lines and obtain expected_content_hash (= contentHash).
- Use memory_search/memory_grep/memory_query/memory_read/memory_list to retrieve relevant specs or project findings without reloading full docs.
- Use check_syntax, typecheck, or build_project to verify fixes against the actual workspace.
- Only describe modifications in ### Patches Applied and verification results in ### Verification that reflect real edits and actual checks.`;
  }
  return '';
}

/**
 * Executes a single Ruflo pipeline agent stage end-to-end.
 *
 * Lifecycle:
 * 1. Resolves agent definition, target file, execution trace, and model/tier route.
 * 2. Composes either an in-place SEARCH/REPLACE patch prompt or a RAID+ prompt.
 * 3. Builds context via `buildAgentContext` / `prepareCoderTargetInflow` and enforces
 *    pre- and post-composition `ContextIntegrityGate` checks.
 * 4. Runs either an interactive tool loop or single-turn inference with live streaming.
 * 5. Sanitizes output (preferring direct VFS tool mutations for Coder when present)
 *    and delegates persistence/telemetry to {@link persistAgentRunOutcome}.
 *
 * @param conversationId - Active project/conversation identifier.
 * @param agentName - Registry key of the agent to execute (e.g., `'Architect'`, `'Coder'`).
 * @param userPromptText - Original user prompt text.
 * @param rawOnEvent - Pipeline event callback for streaming and lifecycle updates.
 * @param ledger - Shared in-memory {@link StageLedger} for cross-stage artifacts.
 * @param attempt - 1-based retry attempt counter (default `1`).
 * @param customUserContent - Optional repair feedback or stage-specific directives.
 * @param signal - Optional abort signal to cancel in-flight inference.
 * @param validationError - Prior validation error string when retrying a failed attempt.
 * @param targetFile - Target workspace file path (primarily for `Coder`).
 * @param persistOutput - Whether to persist outputs to VFS/executive memory (default `true`).
 * @param runtimeOptions - Optional runtime flags, budgets, and incremental patch settings.
 * @returns Execution result containing sanitized content, raw response, tool telemetry, and timings.
 */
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

  // Resolve target file from explicit arg or stage-level VFS output mapping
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
  // Skip loading full upstream artifact context in patch mode or targeted Coder runs (handled by prepareCoderTargetInflow)
  const [config, upstreamContext] = await Promise.all([
    getLLMConfig(),
    patchMode || (agentName === 'Coder' && targetFile)
      ? Promise.resolve('')
      : buildArtifactContext(conversationId, agentName),
  ]);
  const perfCfg = getPerformanceConfig();

  // Tier routing is only active for Ollama unless explicitly disabled in LLM config
  const tierRoutingEnabled = config.provider === 'ollama' && config.tierRoutingEnabled !== false;
  const tierModels = tierRoutingEnabled
    ? { '7B': config.ollamaModel7b, '14B': config.ollamaModel14b, '30B': config.ollamaModel30b }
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
  recordTraceMetrics(trace.correlationId, { model: resolvedModelTag, modelTier: route.modelTier });

  // Tools require a pipelineRunId for scoping/auditing and are suppressed under MOCK_INFERENCE
  const permittedTools =
    agentDef.tools.length > 0 &&
    Boolean(runtimeOptions?.pipelineRunId) &&
    runtimeOptions?.enableTools !== false &&
    process.env.MOCK_INFERENCE !== 'true'
      ? getToolsForAgent(agentDef.tools)
      : [];

  // Default markdown structural constraints omitted for Coder, which emits source files rather than spec docs
  const constraintsBlock = `Active System Constraints:
- Output MUST be valid structured markdown matching the exact header specifications.
- Do NOT wrap your entire response in markdown code blocks (\`\`\`markdown). Return raw text directly.`;

  const staticToolsGuidance = buildStaticToolsGuidance(
    agentName,
    permittedTools.map((t) => t.name)
  );

  // Compose RAID+ prompt (Role/Action/Information/Directives) for standard execution; patchMode uses minimal diff instructions
  const raidPrompt = !patchMode
    ? composeRaidPrompt({
        agentName,
        mode: 'EXECUTION',
        role: agentDef.role,
        identity: agentDef.identity,
        specialization: agentDef.specialization,
        roleBoundaries: agentDef.roleBoundaries,
        autonomyTier: agentDef.autonomyTier,
        baseSystemPrompt: agentDef.systemPrompt,
        staticConstraints: agentName === 'Coder' ? undefined : constraintsBlock,
        toolsSignature: permittedTools.map((t) => t.name).join(','),
        staticToolsGuidance,
        action: buildAgentAction({
          agentName,
          mode: 'EXECUTION',
          targetFile: canonicalTargetFile,
          attempt,
          isRepairMode: Boolean(validationError),
        }),
        taskGuidelines: selectTaskGuidelines({
          agentName,
          mode: 'EXECUTION',
          targetFile: canonicalTargetFile || targetFile,
          attempt,
          isPatchMode: false,
          isRepairMode: Boolean(validationError),
        }),
      })
    : null;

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
    : raidPrompt!.systemPrompt;

  let userContent: string;
  let builtContextRef: BuiltAgentContext | null = null;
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
    userContent = await prepareCoderTargetInflow({
      conversationId,
      targetFile,
      userPromptText,
      attempt,
      validationError,
      customUserContent,
      isSetupOperation: runtimeOptions?.isSetupOperation,
      onEvent,
    });

    const coderBuiltContext = await buildAgentContext({
      conversationId,
      pipelineRunId: runtimeOptions?.pipelineRunId || conversationId,
      agentName,
      mode: 'EXECUTION',
      stageName: agentName,
      assignment: `Implement ${targetFile}`,
      maxInputTokens:
        runtimeOptions?.maxInputTokens ??
        (config.provider === 'ollama' ? Math.max(perfCfg.maxContextTokens, 32768) : 128000),
      targetFile,
      modelTag: resolvedModelTag,
      correlationId: trace.correlationId,
    }).catch((err) => {
      if (err instanceof Error && err.message.includes('Context Integrity Gate BLOCKED')) throw err;
      return null;
    });

    if (coderBuiltContext?.integrityReport.status === 'BLOCKED') {
      throw new Error(
        `Context Integrity Gate BLOCKED ${agentName}: ${coderBuiltContext.integrityReport.blockers.join('; ')}`
      );
    }
    builtContextRef = coderBuiltContext;
    // Append SSD persistent memory index if present without re-running full upstream context assembly
    const ssdMatch = coderBuiltContext?.userContext?.match(
      /(=== PERSISTENT AGENT MEMORY \(SSD INDEX\) ===[\s\S]*?)(?=\n\n===|\n*$)/
    );
    if (ssdMatch?.[1]) {
      userContent = `${userContent}\n\n${ssdMatch[1]}`;
    }
    // Coder must receive the same dynamic Action + Task Guidelines block as other LLM agents.
    // Keep it in userPrompt so target/retry changes do not invalidate the static system prefix.
    if (raidPrompt?.userPrompt) {
      userContent = `${raidPrompt.userPrompt}\n\n${userContent}`;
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
    }).catch((err) => {
      if (err instanceof Error && err.message.includes('Context Integrity Gate BLOCKED')) throw err;
      return null;
    });

    if (builtContext?.integrityReport.status === 'BLOCKED') {
      throw new Error(
        `Context Integrity Gate BLOCKED ${agentName}: ${builtContext.integrityReport.blockers.join('; ')}`
      );
    }
    builtContextRef = builtContext;

    const legacyComposed = composeAgentUserContent({
      upstreamContext,
      customUserContent,
      userPromptText,
      attempt,
      validationError,
    });

    // Prefer curated builtContext on clean attempt 1 when no upstream artifact string exists; otherwise merge SSD index into legacy inflow
    if (builtContext && !upstreamContext.trim() && attempt === 1 && !validationError) {
      userContent = builtContext.userContext.includes('Original Request:')
        ? builtContext.userContext
        : `${builtContext.userContext}\n\nOriginal Request:\n${userPromptText}`;
    } else if (builtContext?.userContext) {
      const ssdMatch = builtContext.userContext.match(
        /(=== PERSISTENT AGENT MEMORY \(SSD INDEX\) ===[\s\S]*?)(?=\n\n===|\n*$)/
      );
      const extraSsd =
        ssdMatch?.[1] && !legacyComposed.includes('PERSISTENT AGENT MEMORY') ? ssdMatch[1] : '';
      userContent = extraSsd ? `${legacyComposed}\n\n${extraSsd}` : legacyComposed;
    } else {
      userContent = legacyComposed;
    }
    // Prepend dynamic [A — ACTION] / [I — TASK GUIDELINES] RAID+ user block so systemPrompt stays static for KV cache reuse
    if (raidPrompt?.userPrompt) {
      userContent = `${raidPrompt.userPrompt}\n\n${userContent}`;
    }
  }

  // Final post-composition integrity gate verifies combined system + user token budget and provenance before inference
  if (!patchMode) {
    const providerDefaultInputWindow =
      config.provider === 'ollama'
        ? Math.max(
            perfCfg.maxContextTokens,
            ['Coder', 'Debugger', 'Security', 'Reviewer'].includes(agentName) ? 32768 : 16384
          )
        : 128000;
    const effectiveMaxInputTokens = runtimeOptions?.maxInputTokens ?? providerDefaultInputWindow;
    const postCompositionReport = evaluateContextIntegrity({
      conversationId,
      pipelineRunId: runtimeOptions?.pipelineRunId || conversationId,
      agentName,
      mode: 'EXECUTION',
      stageName: agentName,
      assignment: canonicalTargetFile
        ? `Target: ${canonicalTargetFile}\n${userPromptText || agentName}`
        : userPromptText || agentName,
      systemContext: systemInstructions,
      userContext: userContent,
      sourceRefs: (builtContextRef?.sourceRefs || []) as ContextSourceRef[],
      estimatedInputTokens: estimateTokensForModel(`${systemInstructions}\n${userContent}`, resolvedModelTag),
      maxInputTokens: effectiveMaxInputTokens,
      mandatoryReqCodes: [],
      requiredArtifactNames: [],
      expectedArtifactHashes: {},
      cacheHit: false,
    });
    if (postCompositionReport.status === 'BLOCKED') {
      throw new Error(
        `Context Integrity Gate BLOCKED ${agentName}: ${postCompositionReport.blockers.join('; ')}`
      );
    }

    if (raidPrompt && runtimeOptions?.pipelineRunId) {
      emitRaidPromptTelemetry({
        conversationId,
        pipelineRunId: runtimeOptions.pipelineRunId,
        agentName,
        agentDef,
        resolvedModelTag,
        canonicalTargetFile,
        raidPrompt,
        userContent,
        postCompositionReport,
        cacheHit: Boolean(builtContextRef?.cacheHit),
        estimatedInputTokens: builtContextRef?.estimatedInputTokens ?? null,
      });
    }
  }
  markTraceTimestamp(trace.correlationId, 'promptConstructionEndAt');

  let requiredArtifactNames: string[] = [];
  try {
    requiredArtifactNames = getStageContract(agentName).inputArtifacts.map((i) => i.name);
  } catch {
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

  // Fail fast if Architect did not receive its required upstream contract artifacts (e.g., plan.md / requirements.md)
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
        ...resolvedInflowArtifacts.filter((a) => a.included).map((a) => a.name),
        ...(userContent.includes('Original Request:') || !upstreamContext.trim() ? ['User Prompt'] : []),
        ...(customUserContent ? ['Directives/Repair Feedback'] : []),
      ];

  const inflowCharCount = patchMode
    ? patchMode.revisionPacket.length + patchMode.directives.length + (patchMode.upstreamHints?.length || 0)
    : upstreamContext.length + userPromptText.length;

  const inflowDesc =
    inflowItemsList.length > 0
      ? `[${inflowItemsList.join(', ')}] (${inflowCharCount.toLocaleString()} chars)`
      : upstreamContext.trim().length > 0
      ? `Upstream specifications (${upstreamContext.length.toLocaleString()} chars)`
      : userPromptText
      ? `User Prompt (${userPromptText.length.toLocaleString()} chars)`
      : 'System Directives';

  const resolvedInflowFiles = patchMode
    ? [patchMode.artifactName]
    : resolvedInflowArtifacts.filter((a) => a.included).map((a) => a.name);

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
      availableTools: permittedTools.map((t) => t.name),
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

  const onChunkHandler = createAgentStreamChunkHandler({
    conversationId,
    agentName,
    budget,
    canonicalTargetFile,
    targetFile,
    fileIndex: runtimeOptions?.fileIndex,
    totalFiles: runtimeOptions?.totalFiles,
    allFiles: runtimeOptions?.allFiles,
    patchBaselineContent: patchMode?.baselineContent,
    onEvent,
  });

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

  // If Coder mutated targetFile directly via write_file/apply_diff, read authoritative VFS content instead of raw LLM text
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
    // Strip unexpected preamble/fences and enforce canonical first header for markdown specification stages
    finalContent = sanitizeStageOutput(rawResponse, patchMode ? undefined : EXPECTED_FIRST_HEADERS[agentName]);
  }

  // Defer VFS/ledger commit when bufferVfsWrites is active so validation gates can inspect candidate output first
  const shouldCommitPersistence = persistOutput && !runtimeOptions?.bufferVfsWrites;
  const durationMs = Date.now() - startTime;
  const estimatedTokens = Math.round((systemInstructions.length + userContent.length + finalContent.length) / 4);

  const inferenceId = await persistAgentRunOutcome({
    conversationId,
    pipelineRunId: runtimeOptions?.pipelineRunId,
    agentName,
    targetFile,
    canonicalTargetFile,
    outputFilename: VFS_OUTPUT_MAP[agentName],
    shouldCommitPersistence,
    systemInstructions,
    userContent,
    contextTelemetry,
    rawResponse,
    finalContent,
    resolvedModelTag,
    budget,
    timeoutMs,
    durationMs,
    estimatedTokens,
    attempt,
    toolIterations,
    toolExecutions,
    mutatedFiles,
    correlationId: trace.correlationId,
    ledger,
    fileIndex: runtimeOptions?.fileIndex,
    totalFiles: runtimeOptions?.totalFiles,
  });

  markTraceTimestamp(trace.correlationId, 'artifactPersistedAt');
  markTraceTimestamp(trace.correlationId, 'completedAt');
  recordTraceMetrics(trace.correlationId, { status: 'COMPLETED' });

  onEvent({
    type: 'AGENT_LOG',
    agent: agentName,
    message: `Agent ${agentName} ${shouldCommitPersistence ? 'completed' : 'staged candidate'} in ${durationMs}ms (${finalContent.length} bytes generated${toolExecutions.length > 0 ? `, ${toolExecutions.length} tool call(s)` : ''}). [${inferenceId}]`,
  });

  return {
    content: finalContent,
    raw: rawResponse,
    mutatedViaTool: mutatedTargetViaTool,
    mutatedFiles,
    toolExecutions,
    durationMs,
    estimatedTokens,
    model: resolvedModelTag,
    attempt,
  };
}
