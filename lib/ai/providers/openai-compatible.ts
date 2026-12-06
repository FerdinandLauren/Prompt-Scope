import "server-only";
import type { z } from "zod";
import type { AiModelSummary } from "@/types/ai";
import type { AiProviderAdapter, AdapterCall } from "@/lib/ai/providers/adapter";
import type { GeneratedText, TokenUsage } from "@/lib/ai/structured";
import { AiError, normalizeProviderError } from "@/lib/ai/errors";
import { runStructuredAttempt } from "@/lib/ai/structured";
import { toOpenAiJsonSchema } from "@/lib/ai/schemas";
import { ROUTER9_FREE_MODEL_PREFIX } from "@/lib/ai/providers/meta";
import type { ResolvedProvider } from "@/lib/ai/providers/config";

const DEFAULT_TIMEOUT_MS = 90_000;
const MODEL_PROBE_TIMEOUT_MS = 10_000;
const GENERATE_TIMEOUT_MS = 45_000;

/**
 * Some OpenAI-compatible gateways reject `response_format`. That is remembered
 * per provider/model so the next request skips the doomed first attempt.
 */
const schemaUnsupported = new Set<string>();

function schemaKey(provider: ResolvedProvider, model: string) {
  return `${provider.id}:${provider.baseUrl ?? ""}:${model}`;
}

function requireConfig(provider: ResolvedProvider) {
  if (!provider.baseUrl) {
    throw new AiError("invalid_request", `${provider.meta.label} has no usable base URL.`, {
      retryable: false,
      detail: provider.configError ?? "base URL missing",
    });
  }
  if (!provider.key) {
    throw new AiError("missing_api_key", `No ${provider.meta.label} API key is configured.`, {
      retryable: false,
    });
  }
  return { baseUrl: provider.baseUrl, key: provider.key };
}

function retryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return undefined;

  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);

  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

async function readError(response: Response, key: string): Promise<AiError> {
  const raw = await response.text().catch(() => "");
  let message = raw.slice(0, 2_000);
  try {
    const payload = JSON.parse(raw) as {
      error?: { message?: string; code?: string; type?: string };
      message?: string;
    };
    message = payload.error?.message || payload.message || message;
  } catch {
    // Keep the plain body; it is still redacted before it reaches a log.
  }

  const normalized = normalizeProviderError(
    Object.assign(new Error(message || `HTTP ${response.status}`), {
      status: response.status,
      retryAfterMs: retryAfterMs(response.headers),
    }),
    [key],
  );
  return normalized;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new AiError("timeout", "The provider did not respond in time.", {
        retryable: true,
        cause: error,
      });
    }
    throw new AiError("network", "The provider could not be reached.", {
      retryable: true,
      cause: error,
    });
  } finally {
    clearTimeout(timer);
  }
}

type ChatPayload = {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }>;
      reasoning_content?: string;
      reasoning?: string;
    };
    delta?: { content?: string };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message?: string; type?: string; code?: string };
};

function textFrom(payload: ChatPayload): string {
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part?.text ?? ""))
      .join("");
  }
  return "";
}

/**
 * A reasoning model on a budget it cannot fit answers by spending every token
 * on hidden reasoning and returning no visible content. That is a different
 * failure from a malformed answer, but the browser used to see the same
 * "could not validate" message, so both the log detail and the user message
 * now name what actually happened.
 */
function emptyResponseDetail(payload: ChatPayload): string {
  const choice = payload.choices?.[0];
  const message = choice?.message;
  const hidden = message?.reasoning_content ?? message?.reasoning ?? "";
  const parts = [
    `finish_reason=${choice?.finish_reason ?? "missing"}`,
    `completion_tokens=${payload.usage?.completion_tokens ?? "unreported"}`,
  ];
  if (hidden) parts.push(`reasoning_content=${hidden.length} characters, no visible answer`);
  return parts.join("; ");
}

function emptyResponseError(call: AdapterCall, payload: ChatPayload): AiError {
  return new AiError("invalid_response", `${call.label}: the provider returned an empty response.`, {
    retryable: false,
    detail: emptyResponseDetail(payload),
    usage: usageFrom(payload),
    safeMessage:
      "The model returned no answer. It may have spent its whole output budget on hidden reasoning, or it declined the task. Nothing was saved — try again, or pick another model in Settings.",
  });
}

function usageFrom(payload: ChatPayload): TokenUsage | undefined {
  const usage = payload.usage;
  if (!usage) return undefined;
  const inputTokens = usage.prompt_tokens ?? null;
  const outputTokens = usage.completion_tokens ?? null;
  const totalTokens =
    usage.total_tokens ??
    (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);
  if (inputTokens === null && outputTokens === null && totalTokens === null) return undefined;
  return { inputTokens, outputTokens, totalTokens };
}

function assertComplete(payload: ChatPayload, label: string, budget?: number) {
  const reason = payload.choices?.[0]?.finish_reason;
  if (reason === "length") {
    const completion = payload.usage?.completion_tokens ?? "unreported";
    throw new AiError("invalid_response", `${label}: the provider response was truncated.`, {
      retryable: false,
      // The requested budget and the reported completion together show whether
      // the model wrote too much or the gateway capped output below the
      // request. Without both numbers that difference is invisible.
      detail: `The provider stopped at max_tokens before the response was complete (completion_tokens=${completion}${budget ? `, requested=${budget}` : ""}).`,
      safeMessage:
        "The model used its whole output budget before finishing, even after one larger retry. Nothing was saved. Try again, or pick a different model in Settings.",
      // A truncated response still burned tokens; record them so the ledger
      // shows the real cost of the failure.
      usage: usageFrom(payload),
    });
  }
  if (reason === "content_filter") {
    throw new AiError("invalid_response", `${label}: the provider filtered the response.`, {
      retryable: false,
    });
  }
}

function chatUrl(baseUrl: string) {
  return `${baseUrl}/chat/completions`;
}

function modelsUrl(baseUrl: string) {
  return `${baseUrl}/models`;
}

async function postChat(
  call: AdapterCall,
  body: Record<string, unknown>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ChatPayload> {
  const { baseUrl, key } = requireConfig(call.provider);

  const response = await fetchWithTimeout(
    chatUrl(baseUrl),
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );

  if (!response.ok) throw await readError(response, key);

  try {
    return (await response.json()) as ChatPayload;
  } catch (error) {
    throw new AiError("invalid_response", `${call.label}: the provider response was not JSON.`, {
      retryable: false,
      cause: error,
    });
  }
}

function baseBody(
  call: Pick<AdapterCall, "model" | "systemInstruction">,
  prompt: string,
  temperature: number,
  maxTokens: number,
): Record<string, unknown> {
  return {
    model: call.model,
    messages: [
      { role: "system", content: call.systemInstruction },
      { role: "user", content: prompt },
    ],
    temperature,
    max_tokens: maxTokens,
    stream: false,
  };
}

/**
 * 9Router's free models reason before answering, and the gateway counts those
 * hidden reasoning tokens against `max_tokens`. A budget sized for the visible
 * answer alone truncates the JSON mid-object: `oc/big-pickle` spent all 8192
 * tokens on reasoning for a long analysis and returned no content at all, and
 * `oc/nemotron-3.5-lightning-free` still ran out at 16384 because its visible
 * JSON alone was ~7000 tokens.
 *
 * Long-form tasks (generate, analyze, improve) therefore get a 24576-token
 * budget — enough for a verbose model plus its reasoning — capped at 32768,
 * which the gateway accepts. Short tasks keep a doubled budget. The budget is
 * a ceiling, not a target: a model that finishes sooner still stops sooner.
 */
const ROUTER9_MAX_OUTPUT_TOKENS = 32_768;
const ROUTER9_LONG_FORM_MIN_OUTPUT_TOKENS = 24_576;
const ROUTER9_LONG_FORM_LABELS = new Set(["generate", "analyze", "improve"]);

function outputBudget(
  call: Pick<AdapterCall, "provider" | "label">,
  maxTokens: number,
): number {
  if (call.provider.id !== "router9") return maxTokens;
  const floor = ROUTER9_LONG_FORM_LABELS.has(call.label)
    ? ROUTER9_LONG_FORM_MIN_OUTPUT_TOKENS
    : 0;
  return Math.min(ROUTER9_MAX_OUTPUT_TOKENS, Math.max(maxTokens * 2, floor));
}

/**
 * When a provider's budget is spent before an answer appears, one escalation
 * is worth paying for: the alternative is a failed request whose tokens were
 * already spent. Vikey bills a pre-authorisation from `max_tokens`, so a large
 * blanket budget risks a 402 on a small balance; starting lean and escalating
 * only after proof keeps the common case cheap.
 */
const REASONING_ESCALATION_FLOOR = 16_384;
const REASONING_ESCALATION_LONG_FORM_FLOOR = 24_576;
const REASONING_ESCALATION_CEILING = 32_768;
const LONG_FORM_LABELS = new Set(["generate", "analyze", "improve"]);

function escalatedBudget(requested: number, label: string): number {
  const floor = LONG_FORM_LABELS.has(label)
    ? REASONING_ESCALATION_LONG_FORM_FLOOR
    : REASONING_ESCALATION_FLOOR;
  return Math.min(REASONING_ESCALATION_CEILING, Math.max(requested * 3, floor));
}

function isBudgetExhausted(error: unknown): boolean {
  if (!(error instanceof AiError) || error.code !== "invalid_response") return false;
  const text = `${error.message} ${error.detail ?? ""}`;
  return /truncated|empty response|max_tokens|finish_reason=length|output budget/i.test(text);
}

async function chat(
  call: AdapterCall,
  prompt: string,
  schemaBody?: Record<string, unknown>,
  budget?: number,
): Promise<ChatPayload> {
  const body = {
    ...baseBody(
      call,
      prompt,
      call.temperature,
      budget ?? outputBudget(call, call.maxOutputTokens),
    ),
    ...schemaBody,
  };
  const key = schemaKey(call.provider, call.model);

  if (schemaBody && schemaUnsupported.has(key)) {
    delete body.response_format;
  }

  try {
    return await postChat(call, body, call.timeoutMs);
  } catch (error) {
    const normalized = normalizeProviderError(error, [call.provider.key]);
    /**
     * A provider whose structured-output capability is "adapter" treats
     * `response_format` as an optimisation: the answer is validated with Zod
     * either way. A "generic" schema rejection names no field (Vikey answers
     * "Invalid request."), so a message-only check would leave every
     * structured task permanently broken on that model.
     */
    const namesTheParameter = /response_format|json_schema|json schema|response format|unsupported/i.test(
      normalized.detail ?? "",
    );
    const genericRejection =
      call.provider.meta.capabilities.schemaRejection === "generic";
    const unsupported =
      Boolean(schemaBody) &&
      normalized.code === "invalid_request" &&
      (namesTheParameter || genericRejection);

    if (unsupported) {
      // An explicit rejection is proof; a generic one only becomes proof when
      // the retry succeeds. Remembering it too early would disable structured
      // output for a model whose real problem was something else.
      if (namesTheParameter) schemaUnsupported.add(key);

      // Without `response_format`, the prompt itself must ask for JSON.
      const fallbackBody = {
        ...baseBody(
          {
            model: call.model,
            systemInstruction: `${call.systemInstruction}\n\nReturn only the complete JSON object requested by the user. Do not add commentary or code fences.`,
          },
          prompt,
          call.temperature,
          outputBudget(call, call.maxOutputTokens),
        ),
      };

      try {
        const payload = await postChat(call, fallbackBody, call.timeoutMs);
        if (genericRejection) schemaUnsupported.add(key);
        return payload;
      } catch (retryError) {
        const retried = normalizeProviderError(retryError, [call.provider.key]);
        if (retried.code !== "invalid_request") throw retried;
        throw new AiError("invalid_request", `${call.label}: the provider rejected the request.`, {
          status: retried.status,
          retryable: false,
          detail: retried.detail,
          safeMessage: `${call.provider.meta.label} rejected this task for ${call.model}, even without structured output. Pick another model in Settings — for Vikey, vikey/agent-gpt routes to a model that supports it.`,
        });
      }
    }
    throw normalized;
  }
}

async function generateText(call: AdapterCall): Promise<GeneratedText> {
  const payload = await chat(call, call.userPrompt);
  assertComplete(payload, call.label, outputBudget(call, call.maxOutputTokens));
  const text = textFrom(payload);
  if (!text.trim()) throw emptyResponseError(call, payload);
  return { text, usage: usageFrom(payload) };
}

async function generateStructured<T>(
  call: AdapterCall,
  schema: z.ZodType<T>,
  validate?: (data: T) => string | null,
) {
  const jsonSchema = toOpenAiJsonSchema(schema);
  // Once an escalation has been paid for, every later attempt in this call
  // must keep the larger budget. Dropping back to the original value on the
  // schema-recovery retry would re-truncate the same request and lose the
  // work twice.
  let budgetInUse = outputBudget(call, call.maxOutputTokens);
  let escalated = false;

  const request = async (prompt: string, budget = budgetInUse) => {
    budgetInUse = budget;
    const payload = await chat(
      call,
      prompt,
      {
        response_format: {
          type: "json_schema",
          json_schema: {
            name: `promptscope_${call.label}`.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 64),
            schema: jsonSchema,
          },
        },
      },
      budget,
    );
    assertComplete(payload, call.label, budget);
    const text = textFrom(payload);
    if (!text.trim()) throw emptyResponseError(call, payload);
    return { text, usage: usageFrom(payload) };
  };

  return runStructuredAttempt<T>({
    userPrompt: call.userPrompt,
    schema,
    label: call.label,
    validate,
    generate: async (prompt) => {
      try {
        return await request(prompt);
      } catch (error) {
        if (escalated || !isBudgetExhausted(error)) throw error;
        escalated = true;
        const budget = escalatedBudget(call.maxOutputTokens, call.label);
        console.warn(
          `[promptscope] retrying ${call.label} on ${call.provider.id}/${call.model} with ${budget} output tokens after running out at ${call.maxOutputTokens}`,
        );
        try {
          return await request(prompt, budget);
        } catch (retryError) {
          // Name the outcome of the second attempt: a provider that caps
          // output below the requested budget looks identical to a model that
          // simply wrote too much until this line exists.
          const detail =
            retryError instanceof AiError ? `${retryError.code}: ${retryError.detail ?? ""}` : "unknown";
          console.warn(
            `[promptscope] retry for ${call.label} at ${budget} tokens also failed (${detail})`,
          );
          throw retryError;
        }
      }
    },
  });
}

async function listModels(provider: ResolvedProvider, timeoutMs: number): Promise<AiModelSummary[]> {
  const { baseUrl, key } = requireConfig(provider);
  const response = await fetchWithTimeout(
    modelsUrl(baseUrl),
    {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    },
    timeoutMs,
  );

  if (!response.ok) throw await readError(response, key);

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new AiError("invalid_response", "The provider model list was not JSON.", {
      retryable: false,
      cause: error,
    });
  }

  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    throw new AiError("invalid_response", "The provider model list was not recognised.", {
      retryable: false,
    });
  }

  type ModelEntry = {
    id: string;
    context_window?: number;
    context_length?: number;
    max_completion_tokens?: number;
    max_output_tokens?: number;
    capabilities?: { contextWindow?: number; maxOutput?: number };
  };

  const positive = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

  return data
    .filter((entry): entry is ModelEntry =>
      Boolean(entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"),
    )
    // 9Router lists every connected provider in one catalogue. Only its `oc/`
    // namespace is free, so a paid id must never reach the picker.
    .filter(
      (entry) => provider.id !== "router9" || entry.id.startsWith(ROUTER9_FREE_MODEL_PREFIX),
    )
    .map((entry) => ({
      id: entry.id,
      label: entry.id,
      contextWindow:
        positive(entry.capabilities?.contextWindow) ??
        positive(entry.context_window) ??
        positive(entry.context_length),
      maxOutputTokens:
        positive(entry.capabilities?.maxOutput) ??
        positive(entry.max_completion_tokens) ??
        positive(entry.max_output_tokens),
      complexity: ["simple", "medium", "high"] as AiModelSummary["complexity"],
      source: "discovered" as const,
    }));
}

async function verify(
  call: Omit<AdapterCall, "systemInstruction" | "userPrompt" | "label" | "temperature">,
) {
  const { baseUrl, key } = requireConfig(call.provider);
  let confirmed = false;

  // The model list is a cheap proof that the base URL, key and account are
  // accepted. A gateway without /models still gets the generation check.
  const probe = await fetchWithTimeout(
    modelsUrl(baseUrl),
    { method: "GET", headers: { authorization: `Bearer ${key}`, accept: "application/json" } },
    MODEL_PROBE_TIMEOUT_MS,
  ).catch((error: unknown) => {
    if (error instanceof AiError && error.code === "timeout") return null;
    throw error;
  });

  if (probe) {
    if (!probe.ok) {
      if (probe.status !== 404 && probe.status !== 405) throw await readError(probe, key);
    } else {
      confirmed = true;
    }
  }

  const payload = await postChat(
    {
      ...call,
      systemInstruction: "You are a connectivity check.",
      userPrompt: "Reply with the single word: ok",
      temperature: 0,
      label: "verify",
    },
    {
      model: call.model,
      messages: [
        { role: "system", content: "You are a connectivity check." },
        { role: "user", content: "Reply with the single word: ok" },
      ],
      temperature: 0,
      // Reasoning free models spend tokens before answering, so a 9Router
      // verification gets a realistic budget instead of an empty completion.
      max_tokens: call.provider.id === "router9" ? 512 : 96,
      stream: false,
    },
    GENERATE_TIMEOUT_MS,
  ).catch((error: unknown) => {
    const normalized = normalizeProviderError(error, [call.provider.key]);
    if (confirmed && normalized.code === "timeout") return { slow: true } as const;
    if (confirmed && normalized.code === "provider_overloaded") return { busy: true } as const;
    throw normalized;
  });

  if ("slow" in payload && payload.slow) return { model: call.model, slow: true };
  if ("busy" in payload && payload.busy) return { model: call.model, busy: true };

  if (!textFrom(payload as ChatPayload).trim()) {
    throw new AiError("invalid_response", "The provider returned an empty verification response.");
  }

  return { model: call.model };
}

/** Splits one decoded SSE block into content deltas. Kept pure for tests. */
export function extractSseDeltas(block: string): { deltas: string[]; done: boolean } {
  const deltas: string[] = [];
  let done = false;

  for (const line of block.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    if (data === "[DONE]") {
      done = true;
      continue;
    }
    try {
      const payload = JSON.parse(data) as ChatPayload;
      const delta = payload.choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta) deltas.push(delta);
    } catch {
      // A malformed SSE frame is ignored; the validated call is non-streaming.
    }
  }

  return { deltas, done };
}

async function* streamText(call: Parameters<NonNullable<AiProviderAdapter["streamText"]>>[0]) {
  const { baseUrl, key } = requireConfig(call.provider);
  const response = await fetchWithTimeout(
    chatUrl(baseUrl),
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({
        ...baseBody(
          call,
          call.userPrompt,
          call.temperature ?? 0.4,
          outputBudget(call, call.maxOutputTokens ?? 4_096),
        ),
        stream: true,
      }),
    },
    call.timeoutMs,
  );

  if (!response.ok) throw await readError(response, key);
  if (!response.body) {
    throw new AiError("invalid_response", "The provider did not return a stream.", {
      retryable: false,
    });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      const parsed = extractSseDeltas(block);
      for (const delta of parsed.deltas) yield delta;
      if (parsed.done) return;
    }
  }

  const tail = extractSseDeltas(buffer);
  for (const delta of tail.deltas) yield delta;
}

export const openAiCompatibleAdapter: AiProviderAdapter = {
  generateText,
  generateStructured,
  verify,
  listModels,
  streamText,
};
