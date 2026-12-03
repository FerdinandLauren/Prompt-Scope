import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { callStructured } from "@/lib/ai/provider";
import { requestTimeoutFor } from "@/lib/ai/router";
import { resolveProviders, type AiRequestContext, type ResolvedProvider } from "@/lib/ai/providers/config";
import { openAiCompatibleAdapter } from "@/lib/ai/providers/openai-compatible";
import { __resetProviderHealthForTests } from "@/lib/ai/providers/health";
import { __resetUsageForTests } from "@/lib/ai/providers/usage";

const KEY = "sk-test-router9-0123456789";
const DEFAULT_MODEL = "oc/deepseek-v4.1-flash-free";

const ENV_KEYS = [
  "ROUTER9_API_KEY",
  "ROUTER9_BASE_URL",
  "ROUTER9_MODEL",
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
  "GEMINI_FALLBACK_MODEL",
  "VIKEY_API_KEY",
  "DATTIO_API_KEY",
] as const;

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

const schema = z.object({ ok: z.boolean() });

function context(
  routing: NonNullable<AiRequestContext["config"]["routing"]>,
): AiRequestContext {
  return { keys: { router9: KEY }, config: { routing } };
}

function request() {
  return {
    systemInstruction: "Keep this system instruction exactly.",
    userPrompt: "Keep this user prompt exactly.",
    schema,
    temperature: 0.1,
    maxOutputTokens: 200,
    label: "test",
    task: "generate" as const,
    complexity: "medium" as const,
  };
}

function router9Provider(overrides: Partial<ResolvedProvider> = {}): ResolvedProvider {
  const provider = resolveProviders({ keys: { router9: KEY }, config: {} }).find(
    (entry) => entry.id === "router9",
  );
  if (!provider) throw new Error("router9 provider missing");
  return { ...provider, ...overrides };
}

function jsonResponse(payload: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

beforeEach(() => {
  for (const name of ENV_KEYS) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  __resetProviderHealthForTests();
  __resetUsageForTests();
});

afterEach(() => {
  for (const name of ENV_KEYS) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  __resetProviderHealthForTests();
  __resetUsageForTests();
});

describe("9Router provider", () => {
  it("defaults to the local free endpoint and a verified free model", () => {
    const provider = router9Provider();

    expect(provider.baseUrl).toBe("http://localhost:20128/v1");
    expect(provider.model).toBe(DEFAULT_MODEL);
    expect(provider.meta.label).toBe("9Router (OpenCode Free)");
    // The configured model is first, then the verified free fallbacks.
    expect(provider.models[0]!.id).toBe(DEFAULT_MODEL);
    expect(provider.models.every((model) => model.id.startsWith("oc/"))).toBe(true);
    expect(provider.models.length).toBeGreaterThan(1);
  });

  it("lists only the oc/ free namespace and keeps gateway capabilities", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          data: [
            {
              id: "oc/deepseek-v4.1-flash-free",
              capabilities: { contextWindow: 131_072, maxOutput: 8_192 },
            },
            { id: "openai/gpt-5.5" },
            { id: "anthropic/claude-sonnet-4" },
            { id: "oc/hy4-flash-free", context_window: 65_536 },
          ],
        }),
      ),
    );

    const models = await openAiCompatibleAdapter.listModels(router9Provider(), 5_000);

    expect(models.map((model) => model.id)).toEqual([
      "oc/deepseek-v4.1-flash-free",
      "oc/hy4-flash-free",
    ]);
    expect(models[0]!.contextWindow).toBe(131_072);
    expect(models[0]!.maxOutputTokens).toBe(8_192);
    expect(models[1]!.contextWindow).toBe(65_536);
  });

  it("never selects a paid model, even if one is configured", () => {
    const provider = resolveProviders({
      keys: { router9: KEY },
      config: { providers: { router9: { model: "openai/gpt-5.5" } } },
    }).find((entry) => entry.id === "router9");

    expect(provider?.model).toBe(DEFAULT_MODEL);
    expect(provider?.models.every((model) => model.id.startsWith("oc/"))).toBe(true);
  });

  it("replaces a free model the gateway cannot serve with the next free model", async () => {
    const calledModels: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { model: string };
        calledModels.push(body.model);

        if (body.model === DEFAULT_MODEL) {
          return jsonResponse(
            {
              error: {
                message:
                  '[400]: {"type":"error","error":{"type":"api_error","message":"Model is unavailable"}}',
              },
            },
            { status: 400 },
          );
        }

        return jsonResponse({
          choices: [{ message: { content: JSON.stringify({ ok: true }) }, finish_reason: "stop" }],
        });
      }),
    );

    const result = await callStructured(
      request(),
      context({ mode: "auto_fallback", fallbackOrder: ["router9"], fallbackEnabled: true }),
    );

    expect(result.provider).toBe("router9");
    expect(result.model).toBe("oc/hy4-flash-free");
    expect(calledModels).toEqual([DEFAULT_MODEL, "oc/hy4-flash-free"]);
  });

  it("does not switch provider when fallback is disabled", async () => {
    const fetch = vi.fn(async () =>
      jsonResponse(
        {
          error: {
            message:
              '[400]: {"type":"error","error":{"type":"api_error","message":"Model is unavailable"}}',
          },
        },
        { status: 400 },
      ),
    );
    vi.stubGlobal("fetch", fetch);

    const error = await callStructured(
      request(),
      context({
        mode: "manual",
        manual: { provider: "router9", model: DEFAULT_MODEL },
        fallbackOrder: ["router9"],
        fallbackEnabled: false,
      }),
    ).catch((thrown: unknown) => thrown);

    expect((error as { code?: string }).code).toBe("invalid_request");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("allows five minutes for builder and analyzer tasks on 9Router", () => {
    expect(requestTimeoutFor("router9", "generate")).toBe(300_000);
    expect(requestTimeoutFor("router9", "improve")).toBe(300_000);
    expect(requestTimeoutFor("router9", "analyze")).toBe(300_000);
    // Short tasks keep the original ceiling.
    expect(requestTimeoutFor("router9", "discover")).toBe(90_000);
    expect(requestTimeoutFor("router9", "verify")).toBe(90_000);
    // Other providers are unchanged.
    expect(requestTimeoutFor("vikey", "generate")).toBe(90_000);
    expect(requestTimeoutFor("gemini", "analyze")).toBe(90_000);
  });

  it("does not start a second five-minute round after a 9Router timeout", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );
    vi.stubGlobal("fetch", fetch);

    const pending = callStructured(
      request(),
      context({ mode: "auto_fallback", fallbackOrder: ["router9"], fallbackEnabled: true }),
    ).catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(300_000);
    const error = await pending;

    expect((error as { code?: string }).code).toBe("timeout");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
