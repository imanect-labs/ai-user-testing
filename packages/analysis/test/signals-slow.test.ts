import { describe, expect, it } from "vitest";
import type { Episode } from "@aut/core";
import { mkStep } from "../../report/test/fixtures.ts";
import { deterministicSignals } from "../src/signals.ts";

const episode = { id: "ep1", run_id: "r1", persona_id: "p1", archetype: "a", goal: "g", runtime: "scripted", model: "m", started_at: "x", claims: [], steps: 2, cost_usd: 0, visited: [] } as Episode;

describe("遅延のシグナル", () => {
  it("操作の応答が遅いときだけ拾い、AI 被験者が自分で選んだ待ち（wait）は数えない", () => {
    const slowClick = mkStep("r1", "ep1", 1, { diagnostics: { console_errors: [], page_errors: [], failed_requests: [], latency_ms: 6000, axe_violations: [], transient: [], session_expired: false } });
    const base = mkStep("r1", "ep1", 2);
    const ownWait = { ...base, decision: { ...base.decision, action: { type: "wait" as const, seconds: 10 } }, diagnostics: { ...base.diagnostics, latency_ms: 10150 } };
    const slow = deterministicSignals({ runId: "r1", episode, steps: [slowClick, ownWait], slowMs: 3000 }).filter((f) => f.tags.includes("signal:slow"));
    expect(slow.map((f) => f.evidence_steps)).toEqual([[1]]);
  });
});
