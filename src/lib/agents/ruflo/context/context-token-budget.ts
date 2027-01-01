/**
 * @file Model-aware token estimation and priority-tiered (P0–P7) context budget packing.
 * Reserves system/contract capacity independently and strictly preserves mandatory P0–P2 sections.
 */
/** Version tag for token estimation calibration; included in deterministic context cache keys. */
export const TOKEN_ESTIMATOR_VERSION = '2.0.0';

/**
 * Priority tier assigned to context sections (`P0` highest/mandatory -> `P7` lowest/optional).
 */
export type ContextPriorityTier = 'P0' | 'P1' | 'P2' | 'P3' | 'P4' | 'P5' | 'P6' | 'P7';

/**
 * Discrete context block candidate submitted to {@link packPriorityContextSections}.
 */
export interface PriorityContextSection {
  id: string;
  priority: ContextPriorityTier;
  label: string;
  content: string;
  mandatory?: boolean;
  exactCodePreserve?: boolean;
}

/**
 * Budget allocation breakdown separating system/contract overhead from optional input capacity.
 */
export interface TokenBudgetSplit {
  maxInputTokens: number;
  maxOutputTokens: number;
  reservedSystemTokens: number;
  reservedContractTokens: number;
  optionalCapacityTokens: number;
}

/**
 * Thrown when mandatory (`P0`/`P1`/`P2` or `mandatory: true`) context sections exceed `maxInputTokens`.
 */
export class ContextBudgetOverflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextBudgetOverflowError';
  }
}

/**
 * Per-model-family character-per-token ratios and conservative safety multipliers.
 */
const MODEL_CHARS_PER_TOKEN: Array<{ match: RegExp; charsPerToken: number; safetyMargin: number }> = [
  { match: /qwen/i, charsPerToken: 3.4, safetyMargin: 1.1 },
  { match: /gemma/i, charsPerToken: 3.5, safetyMargin: 1.1 },
  { match: /claude|anthropic/i, charsPerToken: 3.6, safetyMargin: 1.08 },
  { match: /gpt/i, charsPerToken: 3.8, safetyMargin: 1.08 },
];

/**
 * Section 9.3: Configurable conservative token estimator (not raw length/4 assumption).
 */
export function estimateTokensForModel(text: string, modelTag?: string): number {
  if (!text) return 0;
  const profile = MODEL_CHARS_PER_TOKEN.find((p) => modelTag && p.match.test(modelTag));
  const charsPerToken = profile?.charsPerToken ?? 3.5;
  const safetyMargin = profile?.safetyMargin ?? 1.12;
  return Math.ceil((text.length / charsPerToken) * safetyMargin);
}

/**
 * Section 9.1: Independent input and output budgets.
 */
export function computeTokenBudgetSplit(params: {
  maxInputTokens: number;
  maxOutputTokens: number;
  systemText: string;
  contractText?: string;
  modelTag?: string;
}): TokenBudgetSplit {
  const reservedSystemTokens = estimateTokensForModel(params.systemText, params.modelTag);
  const reservedContractTokens = estimateTokensForModel(params.contractText || '', params.modelTag);
  const optionalCapacityTokens = Math.max(
    0,
    params.maxInputTokens - reservedSystemTokens - reservedContractTokens
  );

  return {
    maxInputTokens: params.maxInputTokens,
    maxOutputTokens: params.maxOutputTokens,
    reservedSystemTokens,
    reservedContractTokens,
    optionalCapacityTokens,
  };
}

/**
 * Numeric sort rank mapping `P0` (0) through `P7` (7) for deterministic packing order.
 */
const PRIORITY_RANK: Record<ContextPriorityTier, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
  P4: 4,
  P5: 5,
  P6: 6,
  P7: 7,
};

/**
 * Result returned by {@link packPriorityContextSections}.
 */
export interface PackedBudgetResult {
  includedSections: PriorityContextSection[];
  droppedSectionIds: string[];
  estimatedInputTokens: number;
  withinBudget: boolean;
}

/**
 * Section 9.2: Priority-based token packing (P0 -> P7).
 * Never silently discards mandatory context (P0/P1/P2 or mandatory=true):
 * drops lower-priority optional sections first, or throws ContextBudgetOverflowError
 * if mandatory P0+P1+P2 content alone exceeds maxInputTokens.
 */
export function packPriorityContextSections(params: {
  sections: PriorityContextSection[];
  maxInputTokens: number;
  modelTag?: string;
}): PackedBudgetResult {
  const { sections, maxInputTokens, modelTag } = params;
  const sorted = [...sections]
    .filter((s) => s.content && s.content.trim().length > 0)
    .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]);

  const included: PriorityContextSection[] = [];
  const dropped: string[] = [];
  let runningTokens = 0;

  for (const sec of sorted) {
    const secTokens = estimateTokensForModel(sec.content, modelTag);
    const isMandatory =
      sec.mandatory || sec.priority === 'P0' || sec.priority === 'P1' || sec.priority === 'P2';

    if (runningTokens + secTokens <= maxInputTokens) {
      included.push(sec);
      runningTokens += secTokens;
    } else if (isMandatory) {
      throw new ContextBudgetOverflowError(
        `Mandatory context section "${sec.label}" (${sec.priority}, ${secTokens} est. tokens) exceeds remaining input budget (${maxInputTokens - runningTokens}/${maxInputTokens} tokens).`
      );
    } else {
      dropped.push(sec.id);
    }
  }

  return {
    includedSections: included,
    droppedSectionIds: dropped,
    estimatedInputTokens: runningTokens,
    withinBudget: runningTokens <= maxInputTokens,
  };
}
