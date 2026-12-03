import { describe, expect, it } from "vitest";
import { AutConfig, Rng } from "@aut/core";
import { Llm, ScriptedRuntime } from "@aut/runtime";
import { sampleBehavior, generatePersonas, checkPersonas, checkBehaviorDiversity } from "../src/index.ts";

describe("ペルソナ生成", () => {
  it("行動パラメータのサンプリングは決定的で、分布に従う", () => {
    const a = sampleBehavior({}, new Rng(5));
    const b = sampleBehavior({}, new Rng(5));
    expect(a).toEqual(b);
    const n = 2000;
    const rng = new Rng(9);
    let low = 0;
    for (let i = 0; i < n; i++) if (sampleBehavior({ it_skill: { "1": 0.5, "5": 0.5 } }, rng.fork(String(i))).it_skill === 1) low++;
    expect(low / n).toBeGreaterThan(0.4);
    expect(low / n).toBeLessThan(0.6);
  });

  it("語りを面接形式で生成し、重複を警告する", async () => {
    const rt = new ScriptedRuntime(() => ({ name: "山本 一郎", reading: "やまもと いちろう", job_story: "月末に申請を片付けたい", familiar_tools: ["Excel"], mental_model: "表計算と同じ", tone: "丁寧", katakana_comprehension: "mid", self_intro: "経理です。数字が好きです。" }));
    const llm = new Llm(AutConfig.parse({ llm: { roles: { persona_gen: { runtime: "scripted" } } } }), undefined, { scripted: rt });
    const ps = await generatePersonas(llm, [{ job: "経理" }, { job: "経理" }], {}, { seed: 1 });
    expect(ps).toHaveLength(2);
    expect(ps[0]!.generated).toBe(true);
    expect(rt.calls[0]!.prompt).toContain("面接");
    expect(checkPersonas(ps).some((w) => w.kind === "duplicate")).toBe(true);
  });

  it("行動が画一的なら警告する", () => {
    const mk = (archetype: string) => ({ archetype, episodes: 3, meanSteps: 10, backRate: 0, abandonRate: 0, successRate: 1, visited: new Set<string>() });
    expect(checkBehaviorDiversity([mk("a"), mk("b"), mk("c")])[0]?.kind).toBe("behavior_uniform");
  });
});
