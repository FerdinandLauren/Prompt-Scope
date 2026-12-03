import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluationDimensions } from "@/config/evaluation-rubric";
import { AiError } from "@/lib/ai/errors";
import { __setProviderForTests, getAiStatus } from "@/lib/ai/client";
import { analyzePrompt } from "@/lib/ai/analyze";
import { __resetAnalysisCacheForTests } from "@/lib/ai/analysis-cache";
import { generatePrompt } from "@/lib/ai/generate";
import { improvePrompt } from "@/lib/ai/improve";
import { defaultSliders } from "@/config/presets";

const originalKey = process.env.GEMINI_API_KEY;
const originalModel = process.env.GEMINI_MODEL;
const originalFallback = process.env.GEMINI_FALLBACK_MODEL;

function validEvaluationPayload(score = 72, mutate?: (payload: Record<string, unknown>) => void) {
  const payload: Record<string, unknown> = {
    summary: "The prompt states an objective but leaves the visual direction thin.",
    dimensions: evaluationDimensions.map((dimension) => ({
      key: dimension.key,
      score,
      explanation: `${dimension.label} is partially specified.`,
    })),
    strengths: [{ title: "Clear objective", description: "The deliverable is named." }],
    weaknesses: [
      {
        dimension: "visual_direction",
        severity: "medium",
        problem: "The style is named but not described.",
        evidence: "modern and clean",
        suggestion: "Name a palette behaviour and a mood.",
      },
    ],
    missingInformation: ["Target audience"],
    contradictions: [],
    recommendations: ["Add a colour direction."],
  };
  mutate?.(payload);
  return payload;
}

function stubProvider(handler: (params: unknown) => unknown) {
  const calls: unknown[] = [];
  __setProviderForTests({
    models: {
      generateContent: async (params: unknown) => {
        calls.push(params);
        return handler(params);
      },
    },
  } as never);
  return calls;
}

function responseWith(payload: unknown) {
  return { text: JSON.stringify(payload) };
}

function providerFailure(status: number, message: string) {
  return () => {
    throw Object.assign(new Error(message), { status });
  };
}

const ANALYZE_INPUT = {
  prompt: "Design a calm analytics dashboard for operations leads with a 12-column grid and WCAG AA contrast.",
  category: "ui_ux",
  rubricVersion: "visual-uiux-v1",
};

describe("live AI mode", () => {
  beforeEach(() => {
    __resetAnalysisCacheForTests();
    process.env.GEMINI_API_KEY = "test-key-not-real";
    process.env.GEMINI_MODEL = "gemini-3.8-flash";
  });

  afterEach(() => {
    __setProviderForTests(null);
    process.env.GEMINI_API_KEY = originalKey;
    process.env.GEMINI_MODEL = originalModel;
    if (originalFallback === undefined) delete process.env.GEMINI_FALLBACK_MODEL;
    else process.env.GEMINI_FALLBACK_MODEL = originalFallback;
    vi.restoreAllMocks();
  });

  it("reports live mode and the configured model without exposing the key", () => {
    const status = getAiStatus();
    expect(status.mode).toBe("live");
    expect(status.configured).toBe(true);
    expect(status.model).toBe("gemini-3.8-flash");
    expect(JSON.stringify(status)).not.toContain("test-key-not-real");
  });

  it("falls back to demo mode when the key is empty or a placeholder", () => {
    process.env.GEMINI_API_KEY = "";
    expect(getAiStatus().mode).toBe("demo");
    process.env.GEMINI_API_KEY = "your_api_key";
    expect(getAiStatus().mode).toBe("demo");
    process.env.GEMINI_API_KEY = "test-key-not-real";
    expect(getAiStatus().mode).toBe("live");
  });

  it("requests structured JSON with the rubric and a response schema", async () => {
    const calls = stubProvider(() => responseWith(validEvaluationPayload()));
    await analyzePrompt(ANALYZE_INPUT);

    expect(calls).toHaveLength(1);
    const params = calls[0] as {
      model: string;
      contents: Array<{ parts: Array<{ text: string }> }>;
      config: {
        responseMimeType: string;
        responseJsonSchema: unknown;
        systemInstruction: string;
        thinkingConfig?: { thinkingLevel?: string };
        maxOutputTokens?: number;
      };
    };

    expect(params.model).toBe("gemini-3.8-flash");
    expect(params.config.responseMimeType).toBe("application/json");
    expect(params.config.responseJsonSchema).toBeTruthy();
    expect(params.config.systemInstruction).toMatch(/clarity/i);
    expect(params.config.systemInstruction).toMatch(/never/i);
    // Thinking is on for Gemini 3 models and its tokens share the output cap.
    expect(params.config.thinkingConfig).toEqual({ thinkingLevel: "LOW" });
    expect(params.config.maxOutputTokens).toBeGreaterThanOrEqual(4096);
    expect(params.contents[0]!.parts[0]!.text).toContain(ANALYZE_INPUT.prompt);
  });

  it("reuses a cached evaluation for an identical prompt and model", async () => {
    const calls = stubProvider(() => responseWith(validEvaluationPayload()));
    const first = await analyzePrompt(ANALYZE_INPUT);
    const second = await analyzePrompt(ANALYZE_INPUT);

    expect(calls).toHaveLength(1);
    expect(first.cached).toBeUndefined();
    expect(second.cached).toBe(true);
    expect(second.overallScore).toBe(first.overallScore);
  });

  it("does not reuse a cached evaluation for a different model", async () => {
    const calls = stubProvider(() => responseWith(validEvaluationPayload()));
    await analyzePrompt(ANALYZE_INPUT);

    process.env.GEMINI_MODEL = "gemini-3.9-flash";
    await analyzePrompt(ANALYZE_INPUT);

    expect(calls).toHaveLength(2);
  });

  it("shares one provider call when identical analyses overlap", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = stubProvider(async () => {
      await gate;
      return responseWith(validEvaluationPayload());
    });

    const first = analyzePrompt(ANALYZE_INPUT);
    const second = analyzePrompt(ANALYZE_INPUT);
    await Promise.resolve();
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(calls).toHaveLength(1);
    expect(a.overallScore).toBe(b.overallScore);
  });

  it("calculates the overall score on the server instead of trusting the model", async () => {
    const calls = stubProvider(() =>
      responseWith(validEvaluationPayload(0, (payload) => {
        // A model that tries to influence the total: the app must ignore it.
        (payload as Record<string, unknown>).overallScore = 100;
      })),
    );

    const snapshot = await analyzePrompt(ANALYZE_INPUT);
    expect(calls).toHaveLength(1);
    expect(snapshot.overallScore).toBe(0);
    expect(snapshot.source).toBe("live");
    expect(snapshot.model).toBe("gemini-3.8-flash");
    expect(snapshot.rubricVersion).toBe("visual-uiux-v1");
    expect(snapshot.dimensionDetails).toHaveLength(8);
    expect(snapshot.weaknesses[0]!.evidence).toBe("modern and clean");
  });

  it("retries once when the response omits a dimension, then fails cleanly", async () => {
    const calls = stubProvider(() =>
      responseWith(
        validEvaluationPayload(60, (payload) => {
          (payload.dimensions as unknown[]).pop();
        }),
      ),
    );

    await expect(analyzePrompt(ANALYZE_INPUT)).rejects.toMatchObject({
      code: "invalid_response",
      retryable: false,
    });
    expect(calls).toHaveLength(2);
    const retryPrompt = ((calls[1] as { contents: Array<{ parts: Array<{ text: string }> }> }).contents[0]!.parts[0]!)
      .text;
    expect(retryPrompt).toMatch(/did not satisfy the required structure/i);
  });

  it("recovers when the retry returns a valid payload", async () => {
    let attempt = 0;
    const calls = stubProvider(() => {
      attempt += 1;
      if (attempt === 1) return { text: "I cannot produce JSON right now." };
      return responseWith(validEvaluationPayload(81));
    });

    const snapshot = await analyzePrompt(ANALYZE_INPUT);
    expect(calls).toHaveLength(2);
    expect(snapshot.overallScore).toBe(81);
  });

  it("rejects an empty provider response without inventing scores", async () => {
    stubProvider(() => ({ text: "   " }));
    await expect(analyzePrompt(ANALYZE_INPUT)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("normalises provider failures and never leaks the raw message", async () => {
    stubProvider(providerFailure(429, "Resource exhausted for project 12345"));
    const error = await analyzePrompt(ANALYZE_INPUT).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(AiError);
    expect((error as AiError).code).toBe("rate_limit");
    expect((error as AiError).message).not.toContain("12345");
  });

  it("treats a rejected key as a key problem, not a user error", async () => {
    stubProvider(providerFailure(403, "API key not valid. Please pass a valid API key."));
    const error = await analyzePrompt(ANALYZE_INPUT).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(AiError);
    expect((error as AiError).code).toBe("invalid_api_key");
    expect((error as AiError).retryable).toBe(false);
  });

  it("classifies an unavailable model as a model availability problem", async () => {
    stubProvider(providerFailure(404, "models/gemini-9-not-real is not found"));
    const error = await analyzePrompt(ANALYZE_INPUT).catch((thrown: unknown) => thrown);
    expect((error as AiError).code).toBe("model_unavailable");
  });

  it("retries a busy model once with the configured fallback", async () => {
    process.env.GEMINI_FALLBACK_MODEL = "gemini-4-hydrogen";
    const calls = stubProvider((params) => {
      const model = (params as { model: string }).model;
      if (model === "gemini-3.8-flash") {
        throw Object.assign(new Error("This model is currently experiencing high demand"), {
          status: 503,
        });
      }
      return responseWith(validEvaluationPayload());
    });

    const result = await analyzePrompt(ANALYZE_INPUT);

    expect(result.model).toBe("gemini-4-hydrogen");
    expect(calls.map((call) => (call as { model: string }).model)).toEqual([
      "gemini-3.8-flash",
      "gemini-4-hydrogen",
    ]);
  });

  it("surfaces 503 when the fallback is disabled", async () => {
    process.env.GEMINI_FALLBACK_MODEL = "none";
    stubProvider(providerFailure(503, "This model is currently experiencing high demand"));

    const error = await analyzePrompt(ANALYZE_INPUT).catch((thrown: unknown) => thrown);
    expect((error as AiError).code).toBe("provider_overloaded");
    expect((error as AiError).retryable).toBe(true);
  });

  it("generates prompts from the provider and marks the source as live", async () => {
    const calls = stubProvider(() =>
      responseWith({
        title: "Calm churn dashboard",
        prompt: "# Calm churn dashboard\n\n## Objective\nDesign a calm analytics dashboard for operations leads.\n\n## Composition\nOne 12-column grid with an 8px spacing rhythm and a single focal metric.",
        explanation: "A structured brief for a calm analytics dashboard.",
        sections: [
          { heading: "Objective", content: "Design a calm analytics dashboard." },
          { heading: "Composition", content: "One 12-column grid." },
        ],
        assumptions: ["Typography was not specified."],
        recommendations: ["Confirm the palette."],
      }),
    );

    const generated = await generatePrompt({
      category: "ui_ux",
      objective: "Design a calm analytics dashboard for a subscription operations team.",
      audience: "Operations leads",
      context: "Weekly churn review",
      visualPreferences: ["Minimalist"],
      outputRequirements: ["Desktop dashboard"],
      constraints: ["Responsive"],
      sliders: defaultSliders,
    });

    expect(calls).toHaveLength(1);
    expect(generated.source).toBe("live");
    expect(generated.title).toBe("Calm churn dashboard");
    expect(generated.prompt).toMatch(/^# Calm churn dashboard/);
    expect(generated.sections).toHaveLength(2);
  });

  it("improves a prompt from the provider and marks the source as live", async () => {
    stubProvider(() =>
      responseWith({
        improvedPrompt:
          "## Objective\nDesign a calm analytics dashboard for operations leads.\n\n## Constraints\nResponsive, WCAG AA, keyboard focus rings.",
        summary: "The objective was made explicit and constraints were grouped.",
        changes: [
          { dimension: "clarity", change: "Stated the objective as one sentence.", reason: "It was implied." },
        ],
        preservedRequirements: ["Calm analytics dashboard"],
        assumptions: [],
        remainingLimitations: [],
      }),
    );

    const improvement = await improvePrompt({
      originalPrompt: ANALYZE_INPUT.prompt,
      category: "ui_ux",
      rubricVersion: "visual-uiux-v1",
      priorities: ["Clarity", "Nonsense dimension"],
      additionalInstructions: "",
    });

    expect(improvement.source).toBe("live");
    expect(improvement.changes).toHaveLength(1);
    expect(improvement.preservedRequirements).toContain("Calm analytics dashboard");
  });

  it("rejects a runaway revised prompt and names the ceiling on the retry", async () => {
    const calls = stubProvider(() =>
      responseWith({
        improvedPrompt: "x".repeat(20_000),
        summary: "Tightened the opening.",
        changes: [{ dimension: "structure", change: "Grouped sections.", reason: "Readability." }],
        preservedRequirements: [],
        assumptions: [],
        remainingLimitations: [],
      }),
    );

    const error = await improvePrompt({
      originalPrompt: ANALYZE_INPUT.prompt,
      category: "ui_ux",
      rubricVersion: "visual-uiux-v1",
      priorities: [],
      additionalInstructions: "",
    }).catch((thrown: unknown) => thrown);

    expect((error as { code?: string }).code).toBe("invalid_response");
    expect(calls).toHaveLength(2);

    const retry = calls[1] as { contents: Array<{ parts: Array<{ text: string }> }> };
    const retryPrompt = retry.contents[0]!.parts[0]!.text;
    expect(retryPrompt).toContain("keep it under 4000");
    expect(retryPrompt).toContain("removing repetition, not requirements");
  });

  it("drops priority labels that are not real dimensions before prompting the model", async () => {
    const calls = stubProvider(() =>
      responseWith({
        improvedPrompt: "## Objective\nDesign a calm analytics dashboard for operations leads, clearly structured.",
        summary: "Tightened the opening.",
        changes: [{ dimension: "structure", change: "Grouped sections.", reason: "Readability." }],
        preservedRequirements: [],
        assumptions: [],
        remainingLimitations: [],
      }),
    );

    await improvePrompt({
      originalPrompt: ANALYZE_INPUT.prompt,
      category: "ui_ux",
      rubricVersion: "visual-uiux-v1",
      priorities: ["Clarity", "Vibes", "Nonsense dimension"],
      additionalInstructions: "",
    });

    const prompt = ((calls[0] as { contents: Array<{ parts: Array<{ text: string }> }> }).contents[0]!.parts[0]!)
      .text;
    expect(prompt).toContain("Clarity");
    expect(prompt).not.toContain("Vibes");
    expect(prompt).not.toContain("Nonsense dimension");
  });
});
