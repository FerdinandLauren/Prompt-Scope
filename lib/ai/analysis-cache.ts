import "server-only";
import { createHash } from "node:crypto";
import type { EvaluationSnapshot } from "@/types/evaluation";

/**
 * In-process cache for live prompt evaluations.
 *
 * Evaluating the same prompt twice costs the full provider price twice, and
 * the free 9Router tier is metered per token, so a repeated Analyze is the
 * cheapest request to avoid. The key includes the model and the scoring
 * contract, because a score produced by another model or rubric must not be
 * reused silently.
 *
 * Bump CACHE_VERSION whenever the analysis prompt or rubric changes shape.
 */
const CACHE_VERSION = 1;
const TTL_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 100;

type Entry = {
  snapshot: EvaluationSnapshot;
  expiresAt: number;
};

const entries = new Map<string, Entry>();

export type AnalysisCacheKeyInput = {
  prompt: string;
  category: string;
  rubricVersion: string;
  provider: string;
  model: string;
};

/**
 * A full SHA-256 digest. The snapshot's `promptHash` is a 32-bit fingerprint
 * for display; it is too collision-prone to be a cache key.
 */
export function analysisCacheKey(input: AnalysisCacheKeyInput): string {
  const normalizedPrompt = input.prompt.replace(/\r\n/g, "\n").trim();
  return createHash("sha256")
    .update(
      JSON.stringify([
        CACHE_VERSION,
        normalizedPrompt,
        input.category,
        input.rubricVersion,
        input.provider,
        input.model,
      ]),
    )
    .digest("hex");
}

export function readAnalysisCache(key: string): EvaluationSnapshot | null {
  const entry = entries.get(key);
  if (!entry) return null;

  if (entry.expiresAt <= Date.now()) {
    entries.delete(key);
    return null;
  }

  // Refresh recency so the least recently used entry is evicted first.
  entries.delete(key);
  entries.set(key, entry);
  return entry.snapshot;
}

export function writeAnalysisCache(key: string, snapshot: EvaluationSnapshot) {
  entries.delete(key);
  entries.set(key, { snapshot, expiresAt: Date.now() + TTL_MS });

  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

export function __resetAnalysisCacheForTests() {
  entries.clear();
}

export function __analysisCacheSizeForTests() {
  return entries.size;
}
