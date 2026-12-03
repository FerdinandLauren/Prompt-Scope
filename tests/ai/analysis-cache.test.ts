import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __analysisCacheSizeForTests,
  __resetAnalysisCacheForTests,
  analysisCacheKey,
  readAnalysisCache,
  writeAnalysisCache,
} from "@/lib/ai/analysis-cache";
import type { EvaluationSnapshot } from "@/types/evaluation";

const base = {
  prompt: "Design a calm settings page for a developer tool.",
  category: "ui_ux",
  rubricVersion: "visual-uiux-v1",
  provider: "router9",
  model: "oc/deepseek-v4.1-flash-free",
};

function snapshot(overrides: Partial<EvaluationSnapshot> = {}): EvaluationSnapshot {
  return {
    id: "snapshot-1",
    overallScore: 72,
    rubricVersion: "visual-uiux-v1",
    category: "ui_ux",
    createdAt: "2026-01-01T00:00:00.000Z",
    source: "live",
    dimensions: {
      clarity: 70,
      context: 60,
      specificity: 70,
      visual_direction: 60,
      composition: 60,
      typography: 60,
      constraints: 70,
      output_definition: 60,
    },
    dimensionDetails: [],
    summary: "A summary.",
    strengths: [],
    weaknesses: [],
    missingInformation: [],
    contradictions: [],
    recommendations: [],
    promptHash: "abc12345",
    model: "oc/deepseek-v4.1-flash-free",
    ...overrides,
  };
}

afterEach(() => {
  __resetAnalysisCacheForTests();
  vi.useRealTimers();
});

describe("analysis cache key", () => {
  it("is stable for the same prompt and normalises line endings", () => {
    const key = analysisCacheKey(base);
    expect(analysisCacheKey(base)).toBe(key);
    expect(
      analysisCacheKey({ ...base, prompt: "First line.\r\nSecond line." }),
    ).toBe(analysisCacheKey({ ...base, prompt: "First line.\nSecond line." }));
    expect(analysisCacheKey({ ...base, prompt: `${base.prompt}\r\n` })).toBe(key);
  });

  it("changes when the model, category or rubric changes", () => {
    const key = analysisCacheKey(base);
    expect(analysisCacheKey({ ...base, model: "oc/hy4-flash-free" })).not.toBe(key);
    expect(analysisCacheKey({ ...base, category: "visual_design" })).not.toBe(key);
    expect(analysisCacheKey({ ...base, rubricVersion: "visual-uiux-v2" })).not.toBe(key);
    expect(analysisCacheKey({ ...base, prompt: `${base.prompt} Extra.` })).not.toBe(key);
  });
});

describe("analysis cache storage", () => {
  it("returns a written snapshot", () => {
    const key = analysisCacheKey(base);
    const value = snapshot();
    writeAnalysisCache(key, value);
    expect(readAnalysisCache(key)).toBe(value);
  });

  it("expires an entry after thirty minutes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const key = analysisCacheKey(base);
    writeAnalysisCache(key, snapshot());

    vi.advanceTimersByTime(30 * 60 * 1000 - 1);
    expect(readAnalysisCache(key)).not.toBeNull();

    vi.advanceTimersByTime(2);
    expect(readAnalysisCache(key)).toBeNull();
  });

  it("evicts the least recently used entry beyond the size limit", () => {
    for (let index = 0; index < 100; index += 1) {
      const key = analysisCacheKey({ ...base, prompt: `prompt ${index}` });
      writeAnalysisCache(key, snapshot({ id: `snapshot-${index}` }));
    }
    expect(__analysisCacheSizeForTests()).toBe(100);

    const newest = analysisCacheKey({ ...base, prompt: "prompt 101" });
    writeAnalysisCache(newest, snapshot({ id: "snapshot-101" }));

    expect(__analysisCacheSizeForTests()).toBe(100);
    expect(readAnalysisCache(analysisCacheKey({ ...base, prompt: "prompt 0" }))).toBeNull();
    expect(readAnalysisCache(newest)).not.toBeNull();
  });
});
