import { afterAll, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutConfig, Cluster, TargetDef, investigationKey, type StoredInvestigation } from "@aut/core";
import { Store } from "@aut/store";
import { Llm, ScriptedRuntime, agentConfig, type CompletionRequest } from "@aut/runtime";
import { closeSharedBrowser } from "@aut/browser";
import { collectRunReport, renderRunMarkdown, renderIssueBody } from "@aut/report";
import { InvestigatorBrowser, domQuery, investigateRun, investigationOf } from "../src/index.ts";

afterAll(async () => closeSharedBrowser());

const loginDef = (base: string) => ({ form_login: { start: `${base}/`, selectors: { username: "#u", password: "#p", submit: "#s" }, success: { role: "button", name: "x" } } });

describe("調査役の道具", () => {
  it("DOM を読み取り専用で調べ、役割・aria・編集可能か・canvas を返す。知らないアカウントは断る", async () => {
    const srv = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<div id="ed" contenteditable="true"><p>入力するか…</p></div><input id="t" aria-label="タイトル"><canvas width="10" height="10"></canvas>`);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const target = TargetDef.parse({ kind: "target", id: "t", base_url: base, accounts: [{ id: "alice", username: "alice", password: "pw", role: "member" }], auth: { login: loginDef(base) } });
    const ib = new InvestigatorBrowser(target);
    try {
      await expect(ib.loginAs("nobody")).rejects.toThrow(/nobody はターゲット定義に無い（使えるもの: alice）/);
      expect(() => ib.session()).toThrow(/先に login_as/);
      const s = await ib.anonymous();
      await s.goto(`${base}/`);
      const ed = JSON.parse(await domQuery(s, "[contenteditable]"));
      expect(ed.count).toBe(1);
      expect(ed.elements[0].editable).toBe(true);
      expect(ed.elements[0].attrs.role).toBeUndefined(); // 役割が無いことを確かめられる
      const t = JSON.parse(await domQuery(s, "#t"));
      expect(t.elements[0].attrs["aria-label"]).toBe("タイトル");
      expect(JSON.parse(await domQuery(s, "canvas")).count).toBe(1);
      expect(JSON.parse(await domQuery(s, "[[bad")).error).toMatch(/セレクタが不正/);
    } finally {
      await ib.close();
      srv.close();
    }
  });

  it("Codex の調査役の設定: 読み取り専用のシェルを許し、コマンドには既定の環境変数だけを渡す", () => {
    const cfg = agentConfig("http://127.0.0.1:1/mcp/token123");
    expect(cfg.sandbox_mode).toBe("read-only");
    expect(cfg.features.shell_tool).toBe(true);
    expect(cfg.web_search).toBe("disabled");
    expect(cfg.shell_environment_policy).toEqual({ inherit: "core" });
    expect(cfg.mcp_servers.aut.url).toBe("http://127.0.0.1:1/mcp/token123");
  });
});

describe("調査の流れ（台本ランタイム）", () => {
  it("優先度順に上限まで調べて保存し、報告書と起票本文に載せる。調べ済みは飛ばす", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aut-inv-"));
    const store = new Store(dir);
    const runId = "run_inv";
    store.append(runId, { type: "run.started", at: new Date().toISOString(), run_id: runId, mode: "scenario", target: "t", seed: 1, config: null });
    const mk = (id: string, title: string, priority: number) =>
      Cluster.parse({ id, fingerprint: `autfp${id}`, title, category: "bug", route: "/drive", normalized: title, finding_ids: [], representative: "", severity: 2, confidence: 0.6, priority });
    for (const c of [mk("c1", "共有したのにプライベートと表示される", 6), mk("c2", "すぐに Bob と表示されない", 3), mk("c3", "低い優先度", 1)]) store.append(runId, { type: "cluster", at: new Date().toISOString(), cluster: c });
    const seen: CompletionRequest[] = [];
    const rt = new ScriptedRuntime((req) => {
      seen.push(req);
      const real = req.prompt.includes("プライベート");
      return {
        verdict: real ? "real" : "false_positive",
        confidence: 0.9,
        summary: real ? "共有後も一覧はプライベートのまま。API が共有の情報を返していない" : "1 秒後には Bob が表示される。AI の見込み違い",
        reproduced: real,
        checks: real ? ["alice で共有し bob で共有済みに出ることを確認", "一覧の共有列はプライベートのまま"] : ["1 秒待つと表示された"],
        root_cause: real ? { explanation: "web が読む shared を API が返していない", locations: ["web/src/components/drive/primitives.tsx:137"] } : null,
        cause_of_doubt: real ? "none" : "ai_expectation",
        issue: real ? { title: "共有済みが一覧でプライベートと表示される", current: "共有しても一覧はプライベート", expected: "共有と表示される", verify: "E2E で確認" } : null,
      };
    });
    const config = AutConfig.parse({ llm: { roles: { investigator: { runtime: "scripted" } } } });
    const llm = new Llm(config, store, { scripted: rt });
    const target = TargetDef.parse({ kind: "target", id: "t", base_url: "http://127.0.0.1:9", known_limitations: [{ feature: "AI", note: "未設定" }], auth: { login: loginDef("http://127.0.0.1:9") } });
    const res = await investigateRun({ store, llm, targetDef: target }, runId, { limit: 2 });
    expect(res.map((r) => r.cluster_id)).toEqual(["c1", "c2"]); // 優先度順に上限まで
    expect(seen[0]!.agent?.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//); // 道具（MCP）を渡している
    expect(seen[0]!.system).toContain("AI: 未設定"); // 既知の制約を伝える
    expect(investigationOf(store, runId, "c1")?.verdict).toBe("real");
    expect(store.getKv<StoredInvestigation>(investigationKey(runId, "c2"))?.cause_of_doubt).toBe("ai_expectation");
    expect(JSON.parse(readFileSync(join(store.runDir(runId), "investigations.json"), "utf8"))).toHaveLength(2);
    // 調べ済みは飛ばし、残りだけ調べる
    const again = await investigateRun({ store, llm, targetDef: target }, runId, { limit: 5 });
    expect(again.map((r) => r.cluster_id)).toEqual(["c3"]);
    // 報告書と起票本文に載る
    const md = renderRunMarkdown(collectRunReport(store, runId));
    expect(md).toMatch(/\| 1 \| 共有したのにプライベートと表示される \|.*\| 実在（0\.90） \|/);
    expect(md).toContain("調査: **誤検知**");
    expect(md).toContain("原因: web が読む shared を API が返していない（web/src/components/drive/primitives.tsx:137）");
    const c1 = store.clusters(runId).find((c) => c.id === "c1")!;
    const body = renderIssueBody({ cluster: c1, findings: [], steps: new Map(), episodes: [], fingerprint: c1.fingerprint, runId, verdict: { verdict: "new", reason: "" }, screenshots: [], now: new Date(), investigation: investigationOf(store, runId, "c1") });
    expect(body).toContain("## 調査の結果（調査役が実際に確かめた内容）");
    expect(body).toContain("`web/src/components/drive/primitives.tsx:137`");
  });
});
