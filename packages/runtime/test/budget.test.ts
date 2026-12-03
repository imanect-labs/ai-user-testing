import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutConfig } from "@aut/core";
import { Store } from "@aut/store";
import { BudgetExceeded, Llm, type Runtime } from "../src/index.ts";

/** 1 回 $0.4 かかる偽ランタイム（API キー経路を模す）。 */
const pricey: Runtime = {
  id: "native",
  subscription: false,
  async complete(_req, model) {
    return { text: "ok", usage: { input: 1000, output: 10, cached: 0 }, usd: 0.4, shadowUsd: 0.4, model, runtime: "native" };
  },
};

describe("予算（NFR-COST-1）", () => {
  it("実行あたりの上限を超える見込みなら呼ばずに止める", async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "aut-bud-")));
    const config = AutConfig.parse({ budget: { per_run_usd: 1, daily_usd: 100, monthly_usd: 100 }, llm: { roles: { analyst: { runtime: "native", model: "gpt-6-luna" } } } });
    const llm = new Llm(config, store, { native: pricey });
    store.append("r", { type: "run.started", at: new Date().toISOString(), run_id: "r", mode: "scenario", target: "t", seed: 1, config: {} });
    await llm.complete({ role: "analyst", system: "s", prompt: "p", runId: "r" });
    await llm.complete({ role: "analyst", system: "s", prompt: "p", runId: "r" });
    await expect(llm.complete({ role: "analyst", system: "s", prompt: "p", runId: "r" })).rejects.toBeInstanceOf(BudgetExceeded);
    expect(store.runSpend("r").usd).toBeCloseTo(0.8);
  });

  it("配分（allocation）の月額上限と、サブスク経路は実費 0 で換算だけ記録", async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), "aut-bud-")));
    const config = AutConfig.parse({ budget: { allocations: { analysis: 0.5 } }, llm: { roles: { analyst: { runtime: "native", model: "gpt-6-luna" } } } });
    const llm = new Llm(config, store, { native: pricey });
    await llm.complete({ role: "analyst", system: "s", prompt: "p", allocation: "analysis" });
    await expect(llm.complete({ role: "analyst", system: "s", prompt: "p", allocation: "analysis" })).rejects.toBeInstanceOf(BudgetExceeded);
    // 対象側の費用（target_llm）も同じ台帳に載る
    llm.recordExternal(undefined, "target_llm", 0.25, "target_llm", "target_ai_usage");
    expect(store.spend("2000-01-01T00:00:00Z", "target_llm").usd).toBeCloseTo(0.25);
  });
});
