import { describe, expect, it } from "vitest";
import { AutConfig } from "@aut/core";
import { Llm, type CompletionRequest, type Runtime } from "../src/index.ts";

function fakeRuntime(id: Runtime["id"]) {
  const calls: CompletionRequest[] = [];
  const rt: Runtime & { calls: CompletionRequest[] } = {
    id,
    subscription: true,
    calls,
    async complete(req, model) {
      calls.push(req);
      return { text: "ok", usage: { input: 10, output: 1, cached: 0 }, usd: 0, shadowUsd: 0, model, runtime: id };
    },
  };
  return rt;
}

describe("Llm: effort", () => {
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
});
