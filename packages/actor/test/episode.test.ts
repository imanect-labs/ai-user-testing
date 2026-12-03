import { describe, expect, it, afterAll } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutConfig, Persona, Rng, TargetDef } from "@aut/core";
import { Store } from "@aut/store";
import { Llm, ScriptedRuntime } from "@aut/runtime";
import { BrowserSession, closeSharedBrowser } from "@aut/browser";
import { runEpisode } from "../src/index.ts";

// 「追加」を押しても一覧が増えない（静かに誤る）ページ
const PAGE = `<!doctype html><html lang="ja"><head><title>名簿</title></head><body><main>
<h1>名簿</h1><label for="n">名前</label><input id="n"><button id="add">追加</button>
<a href="/blocked">不具合報告</a>
<table aria-label="名簿一覧"><thead><tr><th>名前</th></tr></thead><tbody><tr><td>既存</td></tr></tbody></table>
<script>document.getElementById('add').onclick=()=>{ /* バグ: 追加されない */ };</script></main></body></html>`;

function refOf(prompt: string, label: string): string {
  const line = prompt.split("\n").find((l) => l.includes(label) && l.includes("[ref="));
  return line?.match(/\[ref=(e\d+)\]/)?.[1] ?? "e0";
}

afterAll(async () => closeSharedBrowser());

describe("runEpisode（台本ランタイム）", () => {
  it("ステップを記録し、検証できる期待の違反と禁止画面を検出する", async () => {
    const srv = createServer((req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(req.url === "/blocked" ? "<h1>報告</h1>" : PAGE);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    try {
      const store = new Store(mkdtempSync(join(tmpdir(), "aut-actor-")));
      const config = AutConfig.parse({ llm: { roles: { actor: { runtime: "scripted", model: "scripted" } } } });
      const rt = new ScriptedRuntime((req, n) => {
        if (n === 0) return { seen: "名簿", intent: "名前を入れる", expectation: "入る", assertions: [], action: { type: "type", ref: refOf(req.prompt, "入力欄「名前」"), text: "abc" }, confidence: 0.8, feeling: "順調" };
        if (n === 1) return { seen: "入力した", intent: "追加する", expectation: "一覧が 1 行増える", assertions: [{ kind: "count_changes", list: "名簿一覧", delta: 1 }], action: { type: "click", ref: refOf(req.prompt, "ボタン「追加」") }, confidence: 0.9, feeling: "順調" };
        if (n === 2) return { seen: "増えない", intent: "報告しようとする", expectation: "報告画面", assertions: [], action: { type: "click", ref: refOf(req.prompt, "リンク「不具合報告」") }, confidence: 0.5, feeling: "不安" };
        return { seen: "", intent: "やめる", expectation: "", assertions: [], action: { type: "give_up", reason: "追加できない" }, confidence: 0.9, feeling: "諦め" };
      });
      const llm = new Llm(config, store, { scripted: rt });
      const target = TargetDef.parse({
        kind: "target", id: "t", base_url: base,
        auth: { login: { form_login: { start: "/", selectors: { username: "#u", password: "#p", submit: "#s" }, success: { selector: "h1" } } } },
        actor: { blocked: [{ url: "/blocked" }] },
      });
      const persona = Persona.parse({ id: "p1", identity: { name: "山田", job: "事務" }, behavior: { motor_sigma: 0.01, typing: { error_rate: 0, ime_error_rate: 0 } } });
      const session = new BrowserSession({ target, behavior: persona.behavior, rng: new Rng(1), artifactDir: store.runDir("r1") + "/artifacts", axe: false });
      await session.start();
      store.append("r1", { type: "run.started", at: new Date().toISOString(), run_id: "r1", mode: "scenario", target: "t", seed: 1, config: {} });
      const { episode, steps } = await runEpisode(llm, session, target, store, { runId: "r1", persona, goal: "名簿に追加する", startUrl: "/", maxSteps: 6 });
      await session.close();
      expect(episode.end).toBe("give_up");
      expect(steps).toHaveLength(4);
      expect(steps[1]!.assertions[0]?.result).toBe("violated");
      expect(steps[2]!.outcome.blocked).toContain("/blocked");
      expect(store.steps("r1")).toHaveLength(4);
      // アクターの観測にハーネスの診断（URL 等）が出ていない
      expect(rt.calls[0]!.prompt).not.toContain("/url:");
      expect(rt.calls[0]!.system).toContain("山田");
    } finally {
      srv.close();
    }
  });
});
