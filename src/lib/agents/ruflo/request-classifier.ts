import { cleanJsonResponse, runInference } from '../inference';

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
        mode: 'COLLABORATION',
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
    return { isSoftware: true, reason: null };
  }
}
