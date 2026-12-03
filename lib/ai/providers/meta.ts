import type { AiModelSummary, ProviderCapabilities, ProviderId } from "@/types/ai";

/**
 * Provider facts that are safe to ship to the browser. Anything here must be
 * backed by this application's configuration or by official provider docs.
 */

export const GEMINI_DEFAULT_MODEL = "gemini-3.6-flash";
export const GEMINI_DEFAULT_FALLBACK_MODEL = "gemini-4-hydrogen";

/** Verified at https://docs.vikey.ai/base-url/ */
export const VIKEY_DEFAULT_BASE_URL = "https://api.vikey.ai/v1";
/** Documented auto-routing model: https://docs.vikey.ai/api/models/ */
export const VIKEY_DEFAULT_MODEL = "vikey/agent-gpt";

/**
 * 9Router runs locally and exposes an OpenAI-compatible API. Its free models
 * live under the `oc/` (OpenCode Free) namespace; everything else in the same
 * catalogue may route to a paid provider, so only `oc/` ids are ever offered.
 * https://github.com/decolua/9router
 */
export const ROUTER9_DEFAULT_BASE_URL = "http://localhost:20128/v1";
export const ROUTER9_DEFAULT_MODEL = "oc/deepseek-v4.1-flash-free";
export const ROUTER9_FREE_MODEL_PREFIX = "oc/";

/**
 * Free models confirmed to answer through a live 9Router instance on
 * 2026-12-02. Availability changes; `GET /v1/models` is authoritative. Ids that
 * were listed but answered "Model is unavailable" are deliberately excluded
 * from this documented list.
 */
export const ROUTER9_DOCUMENTED_MODELS: AiModelSummary[] = [
  {
    id: "oc/deepseek-v4.1-flash-free",
    label: "DeepSeek V4.1 Flash (free)",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["simple", "medium", "high"],
    source: "documented",
  },
  {
    id: "oc/hy4-flash-free",
    label: "HY4 Flash (free)",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["simple", "medium", "high"],
    source: "documented",
  },
  {
    id: "oc/mimo-v2.6-flash-free",
    label: "MiMo v2.6 Flash (free)",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["simple", "medium", "high"],
    source: "documented",
  },
  {
    id: "oc/big-pickle",
    label: "Big Pickle (free, reasoning)",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["medium", "high"],
    source: "documented",
  },
  {
    id: "oc/seaglass-alpha-free",
    label: "Seaglass Alpha (free, reasoning)",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["medium", "high"],
    source: "documented",
  },
  {
    id: "oc/iceman-free",
    label: "Iceman (free)",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["simple", "medium"],
    source: "documented",
  },
  {
    id: "oc/flint-40b-free",
    label: "Flint 40B (free)",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["simple", "medium"],
    source: "documented",
  },
  {
    id: "oc/nemotron-3.5-super-vl-free",
    label: "Nemotron 3.5 Super VL (free, vision)",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["simple", "medium", "high"],
    source: "documented",
  },
  {
    id: "oc/nemotron-3.5-lightning-free",
    label: "Nemotron 3.5 Lightning (free)",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["simple", "medium"],
    source: "documented",
  },
];

export type ProviderMeta = {
  id: ProviderId;
  label: string;
  defaultBaseUrl: string | null;
  docsUrl: string | null;
  /** True only when official public documentation could be verified. */
  verified: boolean;
  capabilities: ProviderCapabilities;
  note?: string;
};

export const PROVIDER_META: Record<ProviderId, ProviderMeta> = {
  gemini: {
    id: "gemini",
    label: "Google Gemini",
    defaultBaseUrl: null,
    docsUrl: "https://ai.google.dev/gemini-api/docs",
    verified: true,
    capabilities: {
      structuredOutput: "native",
      streaming: true,
      toolCalling: true,
      usageReporting: true,
      modelListing: "static",
    },
  },
  vikey: {
    id: "vikey",
    label: "Vikey",
    defaultBaseUrl: VIKEY_DEFAULT_BASE_URL,
    docsUrl: "https://docs.vikey.ai",
    verified: true,
    capabilities: {
      // Vikey documents OpenAI-style response_format for models that support
      // it; the adapter asks for a schema and always validates with Zod.
      // A rejected response_format comes back as a generic "Invalid request."
      // with no field name, so the adapter must retry without it to learn.
      structuredOutput: "adapter",
      schemaRejection: "generic",
      streaming: true,
      toolCalling: true,
      usageReporting: true,
      modelListing: "dynamic",
    },
  },
  dattio: {
    id: "dattio",
    label: "Dattio",
    // No official endpoint could be verified. Nothing is fabricated: the base
    // URL must be supplied in Settings or through DATTIO_BASE_URL.
    defaultBaseUrl: null,
    docsUrl: null,
    verified: false,
    capabilities: {
      structuredOutput: "adapter",
      streaming: false,
      toolCalling: false,
      usageReporting: false,
      modelListing: "dynamic",
    },
    note: "No verified public Dattio API documentation was found. This is an opt-in OpenAI-compatible adapter; supply the base URL and model from your Dattio account.",
  },
  router9: {
    id: "router9",
    label: "9Router (OpenCode Free)",
    defaultBaseUrl: ROUTER9_DEFAULT_BASE_URL,
    docsUrl: "https://github.com/decolua/9router",
    verified: true,
    capabilities: {
      // 9Router accepts OpenAI-style response_format for the free models that
      // support it; the adapter always validates the result with Zod.
      structuredOutput: "adapter",
      streaming: true,
      toolCalling: false,
      usageReporting: true,
      modelListing: "dynamic",
    },
    note: "Local OpenAI-compatible gateway. Only the oc/ free namespace is offered or selected automatically; paid models are filtered out. Start 9Router and copy its key from the dashboard.",
  },
};

/**
 * Model ids that appear in Vikey's official documentation. Availability still
 * depends on the user's key, so these are never described as "available"
 * until the provider itself confirms them.
 */
export const VIKEY_DOCUMENTED_MODELS: AiModelSummary[] = [
  {
    id: "vikey/agent-gpt",
    label: "Vikey Auto (light / medium / heavy)",
    contextWindow: 1_000_000,
    maxOutputTokens: null,
    complexity: ["simple", "medium", "high"],
    source: "documented",
  },
  {
    id: "openai/gpt-6.1-sol",
    label: "GPT-6.1 Sol via Vikey",
    contextWindow: 1_000_000,
    maxOutputTokens: null,
    complexity: ["medium", "high"],
    source: "documented",
  },
  {
    id: "anthropic/claude-sonnet-5.5",
    label: "Claude Sonnet 5.5 via Vikey",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["medium", "high"],
    source: "documented",
  },
  {
    id: "vikey/agent-coding",
    label: "Vikey Auto Coding",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["medium", "high"],
    source: "documented",
  },
  {
    id: "vikey/agent-mocin",
    label: "Vikey Auto Mocin",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["simple", "medium"],
    source: "documented",
  },
  {
    id: "vikey/plan",
    label: "Vikey Token Plan",
    contextWindow: null,
    maxOutputTokens: null,
    complexity: ["simple", "medium", "high"],
    source: "documented",
  },
];

export const PROVIDER_ORDER: ProviderId[] = ["gemini", "vikey", "dattio", "router9"];

export function isProviderId(value: unknown): value is ProviderId {
  return value === "gemini" || value === "vikey" || value === "dattio" || value === "router9";
}
