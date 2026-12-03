import { describe, expect, it } from "vitest";
import { buildAnalysisInstruction, buildImprovementInstruction } from "@/lib/ai/prompts";

/**
 * The free 9Router tier bills every output token, and reasoning models treat
 * a large schema as an invitation to write long fields. These assertions keep
 * the brevity contract from being removed by accident; the Zod limits stay
 * generous so an ignored word count is displayed, not rejected.
 */
describe("output brevity contract", () => {
  it("caps analysis fields", () => {
    const instruction = buildAnalysisInstruction("ui_ux");

    expect(instruction).toMatch(/at most 60 words/);
    expect(instruction).toMatch(/at most 35 words/);
    expect(instruction).toMatch(/At most 3 strengths, 4 weaknesses/);
    expect(instruction).toMatch(/at most 20 words/);
  });

  it("caps improvement fields and keeps the revised prompt tight", () => {
    const instruction = buildImprovementInstruction("ui_ux");

    expect(instruction).toMatch(/at most 10 changes/);
    expect(instruction).toMatch(/at most 25 words each/);
    expect(instruction).toMatch(/as short as it can be/);
  });
});
