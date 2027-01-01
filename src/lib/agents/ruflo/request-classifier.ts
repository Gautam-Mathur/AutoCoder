/**
 * @fileoverview Pre-pipeline request classifier that determines whether an incoming
 * user prompt pertains to software development before invoking Ruflo orchestration.
 */

import { cleanJsonResponse, runInference } from '../inference';

/**
 * Queries the Queen model in strict JSON mode to classify whether `prompt` is a
 * software development request. Fails open (`{ isSoftware: true, reason: null }`)
 * if inference or JSON parsing throws.
 */
export async function classifyIsSoftwareRequest(
  prompt: string,
  signal?: AbortSignal,
  conversationId?: string
): Promise<{ isSoftware: boolean; reason: string | null }> {
  try {
    const systemPrompt = `You are a strict software utility classifier.
Determine if the user's request is related to software development (e.g. requesting an application, script, tool, CLI, layout, page, API, database, website, algorithm, or dashboard).
Respond ONLY with a JSON object: {"isSoftware": true, "reason": null} or {"isSoftware": false, "reason": "A short sentence explaining why this is not a software development request"}.
Do not output any markdown code blocks, explanation text, or extra characters. Return only valid JSON.`;

    const responseText = await runInference(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Analyze this request: "${prompt}"` },
      ],
      {
        agentName: 'Queen',
        conversationId,
        temperature: 0.1,
        format: 'json',
        maxTokens: 150,
        timeoutMs: 120000,
        signal,
      }
    );

    const cleaned = cleanJsonResponse(responseText);
    const parsed = JSON.parse(cleaned);
    return {
      isSoftware: !!parsed.isSoftware,
      reason: parsed.reason || null,
    };
  } catch {
    // Default to allowing execution if classification inference errors or times out
    return { isSoftware: true, reason: null };
  }
}
