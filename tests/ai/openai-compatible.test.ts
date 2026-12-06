import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AiError } from "@/lib/ai/errors";
import { openAiCompatibleAdapter, extractSseDeltas } from "@/lib/ai/providers/openai-compatible";
import { PROVIDER_META, VIKEY_DOCUMENTED_MODELS } from "@/lib/ai/providers/meta";
import type { ResolvedProvider } from "@/lib/ai/providers/config";
import type { AdapterCall } from "@/lib/ai/providers/adapter";

const KEY = "vk-test-key-0123456789";

function provider(overrides: Partial<ResolvedProvider> = {}): ResolvedProvider {
  return {
    meta: PROVIDER_META.vikey,
    id: "vikey",
    key: KEY,
    keySource: "browser",
    enabled: true,
    model: "vikey/test-model",
    baseUrl: "https://api.vikey.ai/v1",
    models: VIKEY_DOCUMENTED_MODELS,
    configError: null,
    ...overrides,
  };
}

function call(overrides: Partial<AdapterCall> = {}): AdapterCall {
  return {
    provider: provider(),
    model: "vikey/test-model",
    systemInstruction: "You are a test system instruction.",
    userPrompt: "Return the structured answer.",
    temperature: 0.2,
    maxOutputTokens: 512,
    label: "test",
    timeoutMs: 5_000,
    ...overrides,
  };
}

function jsonResponse(payload: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function completion(content: string, usage?: { prompt: number; completion: number; total: number }) {
  return jsonResponse({
    choices: [{ message: { content }, finish_reason: "stop" }],
    usage: usage
      ? {
          prompt_tokens: usage.prompt,
          completion_tokens: usage.completion,
          total_tokens: usage.total,
        }
      : undefined,
  });
}

function fetchMock(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  const mock = vi.fn(handler);
  vi.stubGlobal("fetch", mock);
  return mock;
}

const schema = z.object({ ok: z.boolean(), note: z.string() });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("openai-compatible adapter", () => {
  it("sends an authenticated chat request and returns validated JSON with usage", async () => {
    const mock = fetchMock(async () =>
      completion(JSON.stringify({ ok: true, note: "ready" }), {
        prompt: 11,
        completion: 7,
        total: 18,
      }),
    );

    const result = await openAiCompatibleAdapter.generateStructured(call(), schema);

    expect(result.data).toEqual({ ok: true, note: "ready" });
    expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 7, totalTokens: 18 });

    const [url, init] = mock.mock.calls[0]!;
    expect(url).toBe("https://api.vikey.ai/v1/chat/completions");
    expect((init as RequestInit).method).toBe("POST");
    expect((init as RequestInit).headers).toMatchObject({
      authorization: `Bearer ${KEY}`,
      "content-type": "application/json",
    });

    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.model).toBe("vikey/test-model");
    expect(body.messages).toEqual([
      { role: "system", content: "You are a test system instruction." },
      { role: "user", content: "Return the structured answer." },
    ]);
    expect(body.response_format.type).toBe("json_schema");
    expect(body.response_format.json_schema.schema).toBeTruthy();
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(512);
  });

  it("repairs an invalid JSON answer once before failing", async () => {
    const mock = fetchMock(async () => completion("not json at all"));

    await expect(openAiCompatibleAdapter.generateStructured(call(), schema)).rejects.toMatchObject({
      code: "invalid_response",
    });

    expect(mock).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse((mock.mock.calls[1]![1] as RequestInit).body as string);
    expect(retryBody.messages[1].content).toContain("not valid JSON");
  });

  it("maps 429 with Retry-After to a retryable, redacted rate limit", async () => {
    fetchMock(async () =>
      jsonResponse(
        { error: { message: `Rate limit reached for ${KEY}`, type: "rate_limit_error" } },
        { status: 429, headers: { "retry-after": "4" } },
      ),
    );

    const error = await openAiCompatibleAdapter
      .generateStructured(call(), schema)
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AiError);
    const aiError = error as AiError;
    expect(aiError.code).toBe("rate_limit");
    expect(aiError.retryable).toBe(true);
    expect(aiError.retryAfterMs).toBe(4_000);
    expect(aiError.detail ?? "").not.toContain(KEY);
    expect(aiError.detail ?? "").toContain("***");
  });

  it("drops response_format when a gateway rejects the schema and still validates the answer", async () => {
    let calls = 0;
    const mock = fetchMock(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse(
          { error: { message: "response_format is not supported", type: "invalid_request_error" } },
          { status: 400 },
        );
      }
      return completion(JSON.stringify({ ok: false, note: "fallback" }));
    });

    const result = await openAiCompatibleAdapter.generateStructured(
      call({ model: "vikey/schema-free-model" }),
      schema,
    );
    expect(result.data).toEqual({ ok: false, note: "fallback" });

    const retryBody = JSON.parse((mock.mock.calls[1]![1] as RequestInit).body as string);
    expect(retryBody.response_format).toBeUndefined();
    expect(retryBody.messages[0].content).toContain("Return only the complete JSON object");
  });

  it("retries without response_format when an adapter gateway returns a generic 400", async () => {
    // Vikey answers a rejected response_format with "Invalid request." and no
    // field name, so the old message check never fired and Analyze stayed
    // broken for the model. The adapter capability makes the retry safe.
    let calls = 0;
    const mock = fetchMock(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ error: { message: "Invalid request." } }, { status: 400 });
      }
      return completion(JSON.stringify({ ok: true, note: "no schema" }));
    });

    const result = await openAiCompatibleAdapter.generateStructured(
      call({ model: "vikey/generic-400-model" }),
      schema,
    );

    expect(result.data).toEqual({ ok: true, note: "no schema" });
    expect(calls).toBe(2);
    const first = JSON.parse((mock.mock.calls[0]![1] as RequestInit).body as string);
    const retry = JSON.parse((mock.mock.calls[1]![1] as RequestInit).body as string);
    expect(first.response_format.type).toBe("json_schema");
    expect(retry.response_format).toBeUndefined();
  });

  it("remembers that a model rejects response_format instead of paying for a retry every time", async () => {
    let calls = 0;
    const mock = fetchMock(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ error: { message: "Invalid request." } }, { status: 400 });
      }
      return completion(JSON.stringify({ ok: true, note: "remembered" }));
    });

    const model = "vikey/remembered-400-model";
    await openAiCompatibleAdapter.generateStructured(call({ model }), schema);
    await openAiCompatibleAdapter.generateStructured(call({ model }), schema);

    expect(calls).toBe(3);
    const third = JSON.parse((mock.mock.calls[2]![1] as RequestInit).body as string);
    expect(third.response_format).toBeUndefined();
  });

  it("explains a persistent rejection instead of telling the user to check fields", async () => {
    fetchMock(async () =>
      jsonResponse({ error: { message: "Invalid request." } }, { status: 400 }),
    );

    const error = await openAiCompatibleAdapter
      .generateStructured(call({ model: "vikey/persistent-400-model" }), schema)
      .catch((thrown: unknown) => thrown);

    expect((error as AiError).code).toBe("invalid_request");
    expect((error as AiError).safeMessage).toMatch(/pick another model/i);
    expect((error as AiError).safeMessage).toContain("vikey/persistent-400-model");
  });

  it("does not disable structured output for a model after an unexplained rejection", async () => {
    // Only a rejection that proves the schema is at fault is remembered. If
    // the retry also fails, the next attempt must still try the schema.
    let calls = 0;
    const mock = fetchMock(async () => {
      calls += 1;
      if (calls <= 2) {
        return jsonResponse({ error: { message: "Invalid request." } }, { status: 400 });
      }
      return completion(JSON.stringify({ ok: true, note: "schema back" }));
    });

    const model = "vikey/unexplained-400-model";
    await openAiCompatibleAdapter.generateStructured(call({ model }), schema).catch(() => null);
    await openAiCompatibleAdapter.generateStructured(call({ model }), schema);

    const third = JSON.parse((mock.mock.calls[2]![1] as RequestInit).body as string);
    expect(third.response_format.type).toBe("json_schema");
  });

  it("lists only well-formed models and keeps reported context windows", async () => {
    fetchMock(async () =>
      jsonResponse({
        object: "list",
        data: [
          { id: "vikey/agent-gpt", object: "model", context_window: 1_000_000 },
          { id: "openai/gpt-6.1-sol" },
          { nope: true },
        ],
      }),
    );

    const models = await openAiCompatibleAdapter.listModels(provider(), 5_000);

    expect(models.map((model) => model.id)).toEqual(["vikey/agent-gpt", "openai/gpt-6.1-sol"]);
    expect(models[0]!.contextWindow).toBe(1_000_000);
    expect(models[0]!.source).toBe("discovered");
  });

  it("verifies with the model list and a tiny generation", async () => {
    const mock = fetchMock(async (url) => {
      if (url.endsWith("/models")) {
        return jsonResponse({ data: [{ id: "vikey/test-model" }] });
      }
      return completion("ok");
    });

    const result = await openAiCompatibleAdapter.verify({
      provider: provider(),
      model: "vikey/test-model",
      maxOutputTokens: 96,
      thinkingLevel: "LOW",
      timeoutMs: 5_000,
    });

    expect(result).toEqual({ model: "vikey/test-model" });
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("rejects a missing base URL before calling the network", async () => {
    const mock = fetchMock(async () => completion("{}"));

    const error = await openAiCompatibleAdapter
      .generateStructured(
        call({ provider: provider({ baseUrl: null, configError: "Dattio requires a base URL." }) }),
        schema,
      )
      .catch((thrown: unknown) => thrown);

    expect((error as AiError).code).toBe("invalid_request");
    expect(mock).not.toHaveBeenCalled();
  });

  it("gives 9Router free models headroom for hidden reasoning tokens", async () => {
    const router9 = provider({
      id: "router9",
      meta: PROVIDER_META.router9,
      model: "oc/deepseek-v4.1-flash-free",
      baseUrl: "http://localhost:20128/v1",
      models: [],
    });
    const mock = fetchMock(async () => completion(JSON.stringify({ ok: true, note: "ready" })));

    await openAiCompatibleAdapter.generateStructured(
      call({ provider: router9, model: router9.model, maxOutputTokens: 4_096, label: "verify" }),
      schema,
    );

    const body = JSON.parse((mock.mock.calls[0]![1] as RequestInit).body as string);
    // 4096 is enough for the visible answer but not for reasoning + answer.
    expect(body.max_tokens).toBe(8_192);
  });

  it("gives long-form 9Router tasks a floor for reasoning tokens", async () => {
    const router9 = provider({
      id: "router9",
      meta: PROVIDER_META.router9,
      model: "oc/big-pickle",
      baseUrl: "http://localhost:20128/v1",
      models: [],
    });
    const mock = fetchMock(async () => completion(JSON.stringify({ ok: true, note: "ready" })));

    await openAiCompatibleAdapter.generateStructured(
      call({ provider: router9, model: router9.model, maxOutputTokens: 4_096, label: "analyze" }),
      schema,
    );

    const body = JSON.parse((mock.mock.calls[0]![1] as RequestInit).body as string);
    // oc/big-pickle spent all 8192 tokens on reasoning and returned no JSON.
    expect(body.max_tokens).toBe(24_576);
  });

  it("caps the 9Router headroom at a ceiling the gateway accepts", async () => {
    const router9 = provider({
      id: "router9",
      meta: PROVIDER_META.router9,
      model: "oc/deepseek-v4.1-flash-free",
      baseUrl: "http://localhost:20128/v1",
      models: [],
    });
    const mock = fetchMock(async () => completion(JSON.stringify({ ok: true, note: "ready" })));

    await openAiCompatibleAdapter.generateStructured(
      call({
        provider: router9,
        model: router9.model,
        maxOutputTokens: 20_000,
        label: "generate",
      }),
      schema,
    );

    const body = JSON.parse((mock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.max_tokens).toBe(32_768);
  });

  it("keeps the caller's budget for providers that bill visible output", async () => {
    const mock = fetchMock(async () => completion(JSON.stringify({ ok: true, note: "ready" })));

    await openAiCompatibleAdapter.generateStructured(call(), schema);

    const body = JSON.parse((mock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.max_tokens).toBe(512);
  });

  it("explains a truncated response instead of blaming validation", async () => {
    fetchMock(async () =>
      jsonResponse({
        choices: [{ message: { content: '{"ok": true, "note": "unfin' }, finish_reason: "length" }],
        usage: { prompt_tokens: 120, completion_tokens: 8_192, total_tokens: 8_312 },
      }),
    );

    const error = await openAiCompatibleAdapter
      .generateStructured(call(), schema)
      .catch((thrown: unknown) => thrown);

    expect((error as AiError).code).toBe("invalid_response");
    expect((error as AiError).safeMessage).toMatch(/output budget/i);
    // The detail pairs the reported completion with the budget that was
    // requested, so a provider-side cap is distinguishable from a model that
    // simply wrote too much.
    expect((error as AiError).detail).toMatch(/completion_tokens=/);
    expect((error as AiError).detail).toMatch(/requested=\d+/);
    // The failure still consumed tokens; the ledger needs to see them.
    expect((error as AiError).usage).toEqual({
      inputTokens: 120,
      outputTokens: 8_192,
      totalTokens: 8_312,
    });
  });

  it("raises the output budget once when a model returns no answer", async () => {
    // Vikey answered Analyze with HTTP 200 and finish_reason "length" while
    // spending everything on reasoning. One escalation is cheaper than a
    // failed request whose tokens were already spent.
    let calls = 0;
    const mock = fetchMock(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          choices: [
            {
              message: { content: "", reasoning_content: "x".repeat(100) },
              finish_reason: "length",
            },
          ],
          usage: { prompt_tokens: 2_100, completion_tokens: 4_096, total_tokens: 6_196 },
        });
      }
      return completion(JSON.stringify({ ok: true, note: "escalated" }));
    });

    const result = await openAiCompatibleAdapter.generateStructured(
      call({ label: "analyze", maxOutputTokens: 4_096 }),
      schema,
    );

    expect(result.data).toEqual({ ok: true, note: "escalated" });
    const first = JSON.parse((mock.mock.calls[0]![1] as RequestInit).body as string);
    const second = JSON.parse((mock.mock.calls[1]![1] as RequestInit).body as string);
    expect(first.max_tokens).toBe(4_096);
    expect(second.max_tokens).toBe(24_576);
  });

  it("keeps the escalated budget on the schema-recovery retry", async () => {
    // Attempt 1 truncates, so the budget is raised. Attempt 2 returns
    // malformed JSON, which triggers runStructuredAttempt's own retry. That
    // third attempt must not fall back to the original budget.
    let calls = 0;
    const mock = fetchMock(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          choices: [{ message: { content: "" }, finish_reason: "length" }],
          usage: { prompt_tokens: 100, completion_tokens: 4_096, total_tokens: 4_196 },
        });
      }
      if (calls === 2) return completion("not json at all");
      return completion(JSON.stringify({ ok: true, note: "recovered" }));
    });

    const result = await openAiCompatibleAdapter.generateStructured(
      call({ label: "analyze", maxOutputTokens: 4_096 }),
      schema,
    );

    expect(result.data).toEqual({ ok: true, note: "recovered" });
    const budgets = mock.mock.calls.map(
      (entry) => JSON.parse((entry[1] as RequestInit).body as string).max_tokens as number,
    );
    expect(budgets).toHaveLength(3);
    expect(budgets[0]).toBe(4_096);
    expect(budgets[1]).toBe(24_576);
    expect(budgets[2]).toBe(24_576);
  });

  it("escalates only once, then reports the failure", async () => {
    const mock = fetchMock(async () =>
      jsonResponse({
        choices: [{ message: { content: "" }, finish_reason: "length" }],
        usage: { prompt_tokens: 100, completion_tokens: 4_096, total_tokens: 4_196 },
      }),
    );

    await expect(
      openAiCompatibleAdapter.generateStructured(call({ label: "analyze" }), schema),
    ).rejects.toMatchObject({ code: "invalid_response" });

    expect(mock).toHaveBeenCalledTimes(2);
    const budgets = mock.mock.calls.map(
      (entry) => JSON.parse((entry[1] as RequestInit).body as string).max_tokens as number,
    );
    expect(budgets[1]).toBeGreaterThan(budgets[0]!);
  });

  it("does not spend an extra call when the answer is merely malformed", async () => {
    const mock = fetchMock(async () => completion("not json at all"));

    await expect(
      openAiCompatibleAdapter.generateStructured(call({ label: "analyze" }), schema),
    ).rejects.toMatchObject({ code: "invalid_response" });

    expect(mock).toHaveBeenCalledTimes(2);
    const budgets = mock.mock.calls.map(
      (entry) => JSON.parse((entry[1] as RequestInit).body as string).max_tokens as number,
    );
    expect(new Set(budgets).size).toBe(1);
  });

  it("aborts at the caller's timeout instead of a fixed default", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      ),
    );

    const pending = openAiCompatibleAdapter
      .generateStructured(call({ timeoutMs: 5_000 }), schema)
      .catch((thrown: unknown) => thrown);

    await vi.advanceTimersByTimeAsync(5_000);
    const error = await pending;

    expect((error as AiError).code).toBe("timeout");
    vi.useRealTimers();
  });
});

describe("SSE parsing for streaming transport", () => {
  it("collects content deltas and the done marker", () => {
    const block = [
      "data: {\"choices\":[{\"delta\":{\"content\":\"Hel\"}}]}",
      "data: {\"choices\":[{\"delta\":{\"content\":\"lo\"}}]}",
      "data: [DONE]",
    ].join("\n");

    expect(extractSseDeltas(block)).toEqual({ deltas: ["Hel", "lo"], done: true });
  });

  it("ignores malformed frames instead of failing the stream", () => {
    expect(extractSseDeltas("data: not-json\ndata: {\"choices\":[]}")).toEqual({
      deltas: [],
      done: false,
    });
  });
});
