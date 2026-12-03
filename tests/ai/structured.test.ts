import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AiError } from "@/lib/ai/errors";
import { runStructuredAttempt } from "@/lib/ai/structured";

const schema = z.object({ value: z.number().int() });

/**
 * A failed structured call used to reach the browser as a generic "could not
 * validate", with nothing in the server log to explain it. These tests pin the
 * diagnostic detail: it must name the concrete reason without copying the
 * prompt or the model's text.
 */
describe("structured attempt diagnostics", () => {
  it("reports an empty answer with its finish reason instead of a schema blame", async () => {
    const generate = vi.fn(async () => ({
      text: "",
      usage: { inputTokens: 2000, outputTokens: 4096, totalTokens: 6096 },
    }));

    const error = await runStructuredAttempt({
      userPrompt: "Analyse this.",
      schema,
      label: "analyze",
      generate,
    }).catch((thrown: unknown) => thrown);

    expect((error as AiError).code).toBe("invalid_response");
    expect((error as AiError).detail).toContain("empty content");
    expect((error as AiError).detail).toContain("finish_reason");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("names the failing paths when the model repeats the same shape twice", async () => {
    const generate = vi.fn(async () => ({ text: JSON.stringify({ value: "72" }) }));

    const error = await runStructuredAttempt({
      userPrompt: "Analyse this.",
      schema,
      label: "analyze",
      generate,
    }).catch((thrown: unknown) => thrown);

    expect(generate).toHaveBeenCalledTimes(2);
    expect((error as AiError).detail).toContain("rejected twice");
    expect((error as AiError).detail).toContain("value");
    expect((error as AiError).safeMessage).toMatch(/pick another model/i);
  });

  it("records why JSON parsing failed without echoing the answer", async () => {
    const generate = vi.fn(async () => ({ text: "Sorry, I cannot help with that request." }));

    const error = await runStructuredAttempt({
      userPrompt: "Analyse this.",
      schema,
      label: "analyze",
      generate,
    }).catch((thrown: unknown) => thrown);

    expect((error as AiError).detail).toContain("not valid JSON");
    expect((error as AiError).detail).toContain("39 characters");
    expect((error as AiError).detail).toContain("starts with prose");
    // The diagnostic must describe the failure shape, not echo the answer.
    expect((error as AiError).detail).not.toContain("Sorry");
    expect((error as AiError).safeMessage).toMatch(/did not return JSON/i);
  });

  it("retries once with the issue list and succeeds when the model corrects itself", async () => {
    const generate = vi
      .fn()
      .mockResolvedValueOnce({ text: JSON.stringify({ value: "72" }) })
      .mockResolvedValueOnce({ text: JSON.stringify({ value: 72 }) });

    const result = await runStructuredAttempt({
      userPrompt: "Analyse this.",
      schema,
      label: "analyze",
      generate,
    });

    expect(result.data).toEqual({ value: 72 });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[1]![0]).toContain("did not satisfy the required structure");
  });
});
