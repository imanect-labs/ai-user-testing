import { describe, expect, it } from "vitest";
import { AutConfig } from "@aut/core";
import { Llm, RateLimited, type CompletionRequest, type RateLimitEvent, type Runtime } from "../src/index.ts";

/** 呼ばれた要求を覚え、指定の回数だけ RateLimited を投げる偽ランタイム。 */
function fakeRuntime(id: Runtime["id"], opts: { limited?: number; resetsAt?: () => string | undefined; delayMs?: number } = {}) {
  const calls: CompletionRequest[] = [];
  let active = 0;
  let maxActive = 0;
  const rt: Runtime & { calls: CompletionRequest[]; maxActive: () => number } = {
    id,
    subscription: true,
    calls,
    maxActive: () => maxActive,
    async complete(req, model) {
      calls.push(req);
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        if (calls.length <= (opts.limited ?? 0)) throw new RateLimited("You've hit your usage limit", opts.resetsAt?.());
        return { text: "ok", usage: { input: 10, output: 1, cached: 0 }, usd: 0, shadowUsd: 0, model, runtime: id };
      } finally {
        active--;
      }
    },
  };
  return rt;
}

describe("Llm: effort・ランタイムの有効/無効・同時実行数", () => {
  it("effort は役割の設定 → 役割ごとの既定（actor=low、analyst・verifier・investigator=medium）の順で渡る", async () => {
    const rt = fakeRuntime("claude-code");
    const config = AutConfig.parse({
      llm: {
        runtimes: { "claude-code": { enabled: true } },
        roles: {
          actor: { runtime: "claude-code", model: "claude-haiku-5-5" },
          analyst: { runtime: "claude-code", model: "claude-sonnet-5-5" },
          dedup: { runtime: "claude-code", model: "claude-haiku-5-5" },
          verifier: { runtime: "claude-code", model: "claude-sonnet-5-5", effort: "high" },
        },
      },
    });
    const llm = new Llm(config, undefined, { "claude-code": rt });
    for (const role of ["actor", "analyst", "dedup", "verifier"] as const) await llm.complete({ role, system: "s", prompt: "p" });
    expect(rt.calls.map((c) => c.effort)).toEqual(["low", "medium", undefined, "high"]);
  });

  it("設定で無効にしたランタイムは使わない（公開版の既定では claude-code は無効）", async () => {
    const config = AutConfig.parse({ llm: { roles: { actor: { runtime: "claude-code", model: "claude-haiku-5-5" } } } });
    expect(config.llm.runtimes["claude-code"].enabled).toBe(false);
    const llm = new Llm(config);
    await expect(llm.complete({ role: "actor", system: "s", prompt: "p" })).rejects.toThrow(/設定で無効/);
  });

  it("max_concurrency を超えて同時に呼ばない", async () => {
    const rt = fakeRuntime("claude-code", { delayMs: 30 });
    const config = AutConfig.parse({ llm: { runtimes: { "claude-code": { enabled: true, max_concurrency: 2 } }, roles: { actor: { runtime: "claude-code", model: "m" } } } });
    const llm = new Llm(config, undefined, { "claude-code": rt });
    await Promise.all(Array.from({ length: 7 }, () => llm.complete({ role: "actor", system: "s", prompt: "p" })));
    expect(rt.calls).toHaveLength(7);
    expect(rt.maxActive()).toBe(2);
  });
});

describe("Llm: 利用枠・レート制限で待ってから再開する", () => {
  const cfg = (rate: Record<string, unknown> = {}) =>
    AutConfig.parse({ llm: { runtimes: { "claude-code": { enabled: true } }, rate_limit: rate, roles: { actor: { runtime: "claude-code", model: "m" } } } });

  it("回復時刻が分かれば、その少し後まで待って同じ要求をやり直す", async () => {
    const now = Date.parse("2026-12-07T10:00:00Z");
    const slept: number[] = [];
    const rt = fakeRuntime("claude-code", { limited: 1, resetsAt: () => "2026-12-07T10:30:00Z" });
    const llm = new Llm(cfg(), undefined, { "claude-code": rt }, { now: () => now, sleep: async (ms) => void slept.push(ms) });
    const events: RateLimitEvent[] = [];
    llm.onRateLimit((e) => events.push(e));
    const r = await llm.complete({ role: "actor", system: "s", prompt: "p" });
    expect(r.text).toBe("ok");
    expect(rt.calls).toHaveLength(2);
    expect(slept).toEqual([30 * 60_000 + 15_000]);
    expect(events.map((e) => e.phase)).toEqual(["waiting", "resumed"]);
    expect(events[0]!.resetsAt).toBe("2026-12-07T10:30:00.000Z");
    expect(llm.rateLimitBlocked).toBeUndefined();
  });

  it("回復時刻が分からなければ間隔を倍にしながら再試行する", async () => {
    const slept: number[] = [];
    const rt = fakeRuntime("claude-code", { limited: 3 });
    const llm = new Llm(cfg({ backoff_sec: 10 }), undefined, { "claude-code": rt }, { sleep: async (ms) => void slept.push(ms) });
    await llm.complete({ role: "actor", system: "s", prompt: "p" });
    expect(slept).toEqual([10_000, 20_000, 40_000]);
  });

  it("待ちが上限を超えるなら待たずに RateLimited を投げ、回復時刻を残す", async () => {
    const now = Date.parse("2026-12-07T10:00:00Z");
    const rt = fakeRuntime("claude-code", { limited: 99, resetsAt: () => "2026-12-07T18:00:00Z" });
    const llm = new Llm(cfg({ max_wait_minutes: 60 }), undefined, { "claude-code": rt }, { now: () => now, sleep: async () => {} });
    const events: RateLimitEvent[] = [];
    llm.onRateLimit((e) => events.push(e));
    await expect(llm.complete({ role: "actor", system: "s", prompt: "p" })).rejects.toBeInstanceOf(RateLimited);
    expect(rt.calls).toHaveLength(1);
    expect(events.map((e) => e.phase)).toEqual(["gave_up"]);
    expect(llm.rateLimitBlocked?.resetsAt).toBe("2026-12-07T18:00:00.000Z");
  });

  it("wait: false なら待たない", async () => {
    const rt = fakeRuntime("claude-code", { limited: 1 });
    const llm = new Llm(cfg({ wait: false }), undefined, { "claude-code": rt }, { sleep: async () => {} });
    await expect(llm.complete({ role: "actor", system: "s", prompt: "p" })).rejects.toBeInstanceOf(RateLimited);
  });

  it("待っている間に中断されたら、待ちをやめる", async () => {
    const rt = fakeRuntime("claude-code", { limited: 99 });
    const llm = new Llm(cfg({ backoff_sec: 60 }), undefined, { "claude-code": rt });
    const ac = new AbortController();
    const p = llm.complete({ role: "actor", system: "s", prompt: "p", signal: ac.signal });
    setTimeout(() => ac.abort(new Error("止めた")), 20);
    await expect(p).rejects.toThrow("止めた");
  });
});
