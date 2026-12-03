import "server-only";
import { AiError } from "@/lib/ai/errors";
import type { z } from "zod";

export type TokenUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
};

export type GeneratedText = {
  text: string;
  usage?: TokenUsage;
};

export type StructuredOutcome<T> = {
  data: T;
  text: string;
  usage?: TokenUsage;
};

export function extractJson(text: string): unknown {
  const trimmed = text.trim();

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    }
    throw new AiError("invalid_response", "The provider response was not valid JSON.", {
      retryable: false,
    });
  }
}

type StructuredAttemptInput<T> = {
  userPrompt: string;
  schema: z.ZodType<T>;
  label: string;
  validate?: (data: T) => string | null;
  generate: (prompt: string) => Promise<GeneratedText>;
};

/**
 * Shared validation loop for every adapter. One controlled recovery retry is
 * allowed when the first answer is not valid JSON or does not satisfy the
 * schema. Missing values are never invented: an unrepairable answer becomes an
 * explicit error.
 *
 * Every failure carries a `detail` for the server log that names the concrete
 * reason — an issue path, a parse failure, an empty body — without copying the
 * prompt or the model's text into the log. Without it a validation failure is
 * indistinguishable from a truncation or an empty answer.
 */
export async function runStructuredAttempt<T>({
  userPrompt,
  schema,
  label,
  validate,
  generate,
}: StructuredAttemptInput<T>): Promise<StructuredOutcome<T>> {
  const attempt = async (prompt: string, isRetry: boolean): Promise<StructuredOutcome<T>> => {
    const response = await generate(prompt);
    const text = response.text;

    if (!text || !text.trim()) {
      throw new AiError("invalid_response", `${label}: the provider returned an empty response.`, {
        retryable: false,
        detail: `empty content (${response.usage ? "usage reported" : "no usage reported"}); finish_reason was not "length"`,
      });
    }

    let parsedValue: unknown;
    let parseError: string | null = null;
    try {
      parsedValue = extractJson(text);
    } catch (error) {
      parseError = error instanceof Error ? error.message : "unparseable JSON";
    }

    if (parseError !== null) {
      if (!isRetry) {
        return attempt(
          `${prompt}

Your previous response was not valid JSON. Return only the complete JSON object that matches the schema, with no commentary and no code fences.`,
          true,
        );
      }
      const firstChar = text.trimStart().slice(0, 1);
      const shape =
        firstChar === "{"
          ? "starts with an object"
          : firstChar === "["
            ? "starts with an array"
            : firstChar === "`"
              ? "starts with a code fence"
              : "starts with prose";
      throw new AiError("invalid_response", `${label}: the provider response was not valid JSON.`, {
        retryable: false,
        detail: `${parseError}; ${text.length} characters; ${shape}`,
        safeMessage:
          "The model did not return JSON twice in a row. Nothing was saved. Try again, or pick another model in Settings.",
      });
    }

    const validation = schema.safeParse(parsedValue);
    const customIssue = validation.success ? validate?.(validation.data) ?? null : null;

    if (!validation.success || customIssue) {
      const issues = validation.success
        ? customIssue
        : validation.error.issues
            .slice(0, 6)
            .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
            .join("; ");

      if (!isRetry) {
        return attempt(
          `${prompt}

Your previous response did not satisfy the required structure. Correct these problems and return the complete JSON object again:
${issues}`,
          true,
        );
      }

      throw new AiError(
        "invalid_response",
        `${label}: the provider response could not be validated.`,
        {
          retryable: false,
          detail: `rejected twice: ${issues}`,
          safeMessage:
            "The model returned a response the application could not validate, twice. Nothing was saved. Try again, or pick another model in Settings.",
        },
      );
    }

    return { data: validation.data, text, usage: response.usage };
  };

  return attempt(userPrompt, false);
}
