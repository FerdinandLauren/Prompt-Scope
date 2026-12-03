import "server-only";
import { getAiStatus } from "@/lib/ai/client";
import { callStructured } from "@/lib/ai/provider";
import type { AiRequestContext } from "@/lib/ai/providers/config";
import { improvementResponseSchema } from "@/lib/ai/schemas";
import { buildImprovementInstruction, buildImprovementPrompt } from "@/lib/ai/prompts";
import { demoImprove } from "@/lib/ai/demo/improve";
import { getEvaluationDimensions } from "@/config/evaluation-rubric";
import type { EvaluationSnapshot, PromptImprovement } from "@/types/evaluation";

export type ImproveInput = {
  originalPrompt: string;
  category: string;
  rubricVersion: string;
  priorities: string[];
  additionalInstructions: string;
  analysis?: {
    summary: string;
    weaknesses: Array<{ dimension: string; severity: string; problem: string; suggestion: string }>;
  };
};

/**
 * Priorities arrive from the browser, so they are mapped back to known
 * dimensions and anything unrecognised is dropped.
 */
export function normalizePriorities(priorities: string[], category?: string): string[] {
  const known = new Map<string, string>();
  for (const dimension of getEvaluationDimensions(category)) {
    known.set(dimension.key.toLowerCase(), dimension.label);
    known.set(dimension.label.toLowerCase(), dimension.label);
  }
  const result: string[] = [];
  for (const priority of priorities) {
    const match = known.get(priority.trim().toLowerCase());
    if (match && !result.includes(match)) result.push(match);
  }
  return result.slice(0, 8);
}

export async function improvePrompt(
  input: ImproveInput,
  browserApiKey?: string | AiRequestContext,
): Promise<PromptImprovement> {
  const status = getAiStatus(browserApiKey);
  const priorities = normalizePriorities(input.priorities, input.category);

  if (status.mode === "demo") {
    return demoImprove({
      originalPrompt: input.originalPrompt,
      category: input.category,
      rubricVersion: input.rubricVersion,
      priorities,
    });
  }

  const { data } = await callStructured(
    {
      systemInstruction: buildImprovementInstruction(input.category),
      userPrompt: buildImprovementPrompt({
        originalPrompt: input.originalPrompt,
        analysis: input.analysis,
        priorities,
        additionalInstructions: input.additionalInstructions,
        category: input.category,
      }),
      schema: improvementResponseSchema,
      temperature: 0.4,
      maxOutputTokens: 6144,
      label: "improve",
      task: "improve",
      complexity: "high",
      validate: (payload) => {
        const revised = payload.improvedPrompt.trim();
        if (revised.length < 80) {
          return "improvedPrompt must contain the full revised prompt";
        }
        // A model that writes without a ceiling keeps going until the token
        // budget ends, which truncates the JSON and throws away the whole
        // call. Bound the revision relative to the input so the retry has a
        // target it can actually reach. Removing repetition is allowed;
        // dropping requirements is not.
        const ceiling = Math.max(4_000, Math.round(input.originalPrompt.length * 1.8));
        if (revised.length > ceiling) {
          return `improvedPrompt is ${revised.length} characters; keep it under ${ceiling} by removing repetition, not requirements`;
        }
        return null;
      },
    },
    browserApiKey,
  );

  return {
    improvedPrompt: data.improvedPrompt,
    summary: data.summary,
    changes: data.changes,
    preservedRequirements: data.preservedRequirements,
    assumptions: data.assumptions,
    remainingLimitations: data.remainingLimitations,
    source: "live",
  };
}

export function analysisGuidanceFromSnapshot(snapshot: EvaluationSnapshot) {
  return {
    summary: snapshot.summary,
    weaknesses: snapshot.weaknesses.map((weakness) => ({
      dimension: weakness.dimension,
      severity: weakness.severity,
      problem: weakness.problem,
      suggestion: weakness.suggestion,
    })),
  };
}
