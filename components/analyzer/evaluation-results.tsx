"use client";

import { Check, CircleAlert, Info, Quote } from "lucide-react";
import { ScopeMark } from "@/components/brand/scope-mark";
import { Badge } from "@/components/ui/badge";
import { buttonClass } from "@/components/ui/button";
import { getScoreBand } from "@/config/evaluation-rubric";
import { useToast } from "@/components/ui/toast";
import { cn, copyText, formatDate } from "@/lib/utils";
import type { EvaluationSnapshot, WeaknessSeverity } from "@/types/evaluation";

const severityTone: Record<WeaknessSeverity, "high" | "medium" | "low"> = {
  high: "high",
  medium: "medium",
  low: "low",
};

const severityLabel: Record<WeaknessSeverity, string> = {
  high: "High",
  medium: "Medium",
  low: "Low",
};

function scoreColor(score: number) {
  if (score >= 80) return "var(--green)";
  if (score >= 60) return "var(--amber)";
  if (score >= 40) return "var(--orange)";
  return "var(--red)";
}

export function EvaluationResults({
  snapshot,
  title,
  category,
  originalPrompt,
  onAnalyzeAgain,
  onImprove,
  actions,
}: {
  snapshot: EvaluationSnapshot;
  title?: string;
  category: string;
  originalPrompt: string;
  onAnalyzeAgain?: () => void;
  onImprove?: () => void;
  actions?: React.ReactNode;
}) {
  const { showToast } = useToast();
  const band = getScoreBand(snapshot.overallScore);
  const strong = snapshot.dimensionDetails.filter((dimension) => dimension.score >= 70).length;

  return (
    <div className="enter-rise space-y-5">
      {/* Score summary is the one distinct surface; everything diagnostic shares
          a single continuous sheet below it to avoid card stacking. */}
      <div className="rounded-[10px] border border-line bg-bg-raised">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line-soft px-6 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="mono-label">Evaluation</span>
            <span className="truncate text-[12px] text-ink-2">{title || "Untitled prompt"}</span>
          </div>
          <div className="flex items-center gap-2">
            <Badge tone={snapshot.source === "live" ? "live" : "demo"}>
              {snapshot.source === "live" ? "Live model" : "Demo data"}
            </Badge>
            <span className="font-mono text-[9px] uppercase tracking-[0.1em] text-ink-3">
              {snapshot.rubricVersion}
            </span>
          </div>
        </div>

        <div className="grid gap-6 px-6 py-6 sm:grid-cols-[1fr_auto] sm:items-center">
          <div>
            <div className="flex items-end gap-3">
              <span
                className="font-mono text-[54px] leading-none tracking-[-0.05em]"
                style={{ color: scoreColor(snapshot.overallScore) }}
              >
                {snapshot.overallScore}
              </span>
              <span className="pb-1.5 font-mono text-[12px] text-ink-3">/ 100</span>
            </div>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <Badge tone={band.tone}>{band.label}</Badge>
              <span className="font-mono text-[9px] uppercase tracking-[0.1em] text-ink-3">
                {strong}/8 dimensions above 70
              </span>
            </div>
            <p className="mt-3 max-w-[68ch] text-[13px] leading-[1.7] text-ink-2">{snapshot.summary}</p>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              {onImprove ? (
                <button
                  type="button"
                  onClick={onImprove}
                  className={buttonClass({ variant: "primary", size: "md" })}
                >
                  Improve this prompt
                  <span aria-hidden="true">↓</span>
                </button>
              ) : null}
              <span className="font-mono text-[9px] uppercase tracking-[0.1em] text-ink-3">
                {category} · {formatDate(snapshot.createdAt)}
                {snapshot.model ? ` · ${snapshot.model}` : " · rule-based evaluator"}
                {snapshot.cached ? " · cached result" : ""}
              </span>
            </div>
          </div>

          <div className="flex items-center justify-center">
            <ScopeMark
              size={156}
              progress={snapshot.overallScore}
              className="text-ink-3"
              label={`Overall score ${snapshot.overallScore} out of 100`}
            />
          </div>
        </div>
      </div>

      <section className="overflow-hidden rounded-[10px] border border-line bg-bg-raised">
        <div className="flex items-center justify-between px-6 py-4">
          <h2 className="mono-label">Dimensions</h2>
          <span className="font-mono text-[9px] uppercase tracking-[0.1em] text-ink-3">0—100</span>
        </div>
        <ul>
          {snapshot.dimensionDetails.map((dimension) => (
            <li
              key={dimension.key}
              className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2.5 border-t border-line-soft px-5 py-4 sm:grid-cols-[minmax(92px,128px)_1fr_40px] sm:items-start sm:gap-4 sm:px-6"
            >
              <div className="min-w-0">
                <div className="text-[12.5px] font-medium text-ink">{dimension.label}</div>
                <div className="mt-1 font-mono text-[8.5px] uppercase tracking-[0.1em] text-ink-3">
                  {getScoreBand(dimension.score).label}
                </div>
              </div>
              <div className="col-span-2 min-w-0 sm:col-span-1 sm:col-start-2 sm:row-start-1">
                <div className="h-[3px] w-full overflow-hidden rounded-full bg-[var(--track)]">
                  <div
                    className="h-full rounded-full transition-[width] duration-500 ease-out"
                    style={{ width: `${dimension.score}%`, background: scoreColor(dimension.score) }}
                  />
                </div>
                <p className="mt-2.5 max-w-[88ch] text-[12px] leading-[1.65] text-ink-2">
                  {dimension.explanation}
                </p>
              </div>
              <div className="text-right font-mono text-[15px] tabular text-ink sm:col-start-3 sm:row-start-1">
                {dimension.score}
              </div>
            </li>
          ))}
        </ul>

        <div className="flex items-center justify-between border-t border-line px-6 py-4">
          <h2 className="mono-label">Weaknesses</h2>
          <span className="font-mono text-[9px] uppercase tracking-[0.1em] text-ink-3">
            {snapshot.weaknesses.length} findings
          </span>
        </div>
        {snapshot.weaknesses.length > 0 ? (
          <ol>
            {snapshot.weaknesses.map((weakness, index) => (
              <li key={`${weakness.dimension}-${index}`} className="border-t border-line-soft px-6 py-5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[9px] text-ink-3">{String(index + 1).padStart(2, "0")}</span>
                  <Badge tone={severityTone[weakness.severity]}>{severityLabel[weakness.severity]}</Badge>
                  <span className="text-[12.5px] font-medium text-ink">
                    {weakness.dimension.replace(/_/g, " ")}
                  </span>
                </div>
                <p className="mt-2.5 max-w-[82ch] text-[12.5px] leading-[1.7] text-ink-2">{weakness.problem}</p>
                {weakness.evidence ? (
                  <blockquote className="mt-3 flex gap-2.5 rounded-[6px] border border-line-soft bg-bg px-3.5 py-2.5">
                    <Quote size={11} className="mt-1 shrink-0 text-ink-3" aria-hidden="true" />
                    <p className="font-mono text-[11px] leading-[1.65] text-ink-3">{weakness.evidence}</p>
                  </blockquote>
                ) : null}
                <p className="mt-3 flex gap-2.5 text-[12px] leading-[1.65] text-ink-2">
                  <span className="shrink-0 font-mono text-[9px] uppercase tracking-[0.1em] text-orange">Fix</span>
                  <span>{weakness.suggestion}</span>
                </p>
              </li>
            ))}
          </ol>
        ) : (
          <div className="flex items-center gap-2 border-t border-line-soft px-6 py-5">
            <Check size={13} className="text-green" aria-hidden="true" />
            <span className="text-[12.5px] text-ink">
              No weaknesses were reported for this prompt under the current rubric.
            </span>
          </div>
        )}

        <div
          className={cn(
            "grid border-t border-line",
            snapshot.strengths.length > 0 ? "md:grid-cols-2" : "grid-cols-1",
          )}
        >
          {snapshot.strengths.length > 0 ? (
            <div className="px-6 py-5 md:border-r md:border-line-soft">
              <h2 className="mono-label">Strengths</h2>
              <ul className="mt-3 space-y-3.5">
                {snapshot.strengths.map((strength) => (
                  <li key={strength.title} className="flex items-start gap-2.5">
                    <Check size={12} className="mt-1 shrink-0 text-green" aria-hidden="true" />
                    <div>
                      <div className="text-[12px] font-medium text-ink">{strength.title}</div>
                      <p className="mt-1 text-[11.5px] leading-[1.65] text-ink-2">{strength.description}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className={cn("px-6 py-5", snapshot.strengths.length > 0 && "border-t border-line-soft md:border-t-0")}>
            <h2 className="mono-label">Missing information</h2>
            {snapshot.missingInformation.length > 0 ? (
              <ul className="mt-3 space-y-2">
                {snapshot.missingInformation.map((item) => (
                  <li key={item} className="flex items-center gap-2 text-[12px] text-ink-2">
                    <Info size={11} className="shrink-0 text-ink-3" aria-hidden="true" />
                    {item}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-[12px] text-ink-3">
                Every tracked information category is present in this prompt.
              </p>
            )}
          </div>
        </div>

        {snapshot.contradictions.length > 0 ? (
          <div className="border-t border-[var(--danger-border)] bg-[var(--danger-surface)] px-6 py-5">
            <h2 className="mono-label text-[var(--danger-text)]">Potential contradictions</h2>
            <ul className="mt-3 space-y-2">
              {snapshot.contradictions.map((item) => (
                <li key={item} className="flex items-start gap-2 text-[12.5px] leading-[1.65] text-ink-2">
                  <CircleAlert size={13} className="mt-0.5 shrink-0 text-[var(--danger-text)]" aria-hidden="true" />
                  {item}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {snapshot.recommendations.length > 0 ? (
          <div className="border-t border-line px-6 py-5">
            <h2 className="mono-label">Recommendations</h2>
            <ol className="mt-3 space-y-2.5">
              {snapshot.recommendations.map((item, index) => (
                <li key={item} className="flex gap-3">
                  <span className="font-mono text-[9px] text-ink-3">{String(index + 1).padStart(2, "0")}</span>
                  <span className="text-[12.5px] leading-[1.65] text-ink-2">{item}</span>
                </li>
              ))}
            </ol>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 border-t border-line px-6 py-4">
          {actions}
          <button
            type="button"
            onClick={async () => {
              try {
                await copyText(originalPrompt);
                showToast("Evaluated prompt copied.");
              } catch {
                showToast("Could not access the clipboard.", "error");
              }
            }}
            className={buttonClass({ variant: "secondary", size: "md" })}
          >
            Copy evaluated prompt
          </button>
          {onAnalyzeAgain ? (
            <button
              type="button"
              onClick={onAnalyzeAgain}
              className={buttonClass({ variant: "ghost", size: "md" })}
            >
              Analyze again
            </button>
          ) : null}
          <span className="ml-auto text-[10.5px] text-ink-3">
            Scores are model-assisted diagnostics, not a universal standard.
          </span>
        </div>
      </section>
    </div>
  );
}
