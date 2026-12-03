import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { TargetDef } from "@aut/core";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render, jsonPath, Target, resolveTargetSecrets } from "../src/index.ts";

describe("テンプレートと JSONPath", () => {
  it("{{}} を展開し、単独なら型を保つ", () => {
    expect(render("{{a.b}}/x/{{c}}", { a: { b: "u" }, c: 3 })).toBe("u/x/3");
    expect(render({ n: "{{c}}" }, { c: 3 })).toEqual({ n: 3 });
  });
  it("配列展開・添字・連結", () => {
    const d = { items: [{ id: 1, t: "a" }, { id: 2, t: "b" }] };
    expect(jsonPath(d, "$.items[*]")).toHaveLength(2);
    expect(jsonPath(d, "$.items[1].t")).toBe("b");
    expect(jsonPath(d.items[0], "$.id ~ $.t")).toBe("1~a");
  });
});

describe("Target（HTTP 手順・プローブ・ポーリング）", () => {
  it("手順の extract、プローブの違反、新規項目だけのポーリング", async () => {
    let items = [{ id: "a" }];
    const srv = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/tenants" && req.method === "POST") return res.end(JSON.stringify({ id: "t-1" }));
      if (req.url?.startsWith("/probe")) return res.end(JSON.stringify([{ id: 9, who: "佐藤" }]));
      if (req.url === "/me/approvals") return res.end(JSON.stringify(items));
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const def = TargetDef.parse({
        kind: "target",
        id: "t",
        base_url: `http://127.0.0.1:${port}`,
        auth: { login: { form_login: { start: "/login", selectors: { username: "#u", password: "#p", submit: "#s" }, success: { selector: "#ok" } } } },
        provisioning: { company: [{ http: { method: "POST", url: "{{base_url}}/tenants", extract: { "company.tenant_id": "$.id" } } }] },
        events: [{ polling: { name: "ap", url: "{{base_url}}/me/approvals", key: "$.id", emit: { type: "approval.request" } } }],
        probes: [{ name: "p1", request: { url: "{{base_url}}/probe?t={{company.tenant_id}}" }, describe: "{{item.who}} の申請が残っている" }],
      });
      const t = new Target(def);
      const ctx = t.baseCtx({ company: {} });
      await t.provisionCompany(ctx);
      expect((ctx.company as { tenant_id: string }).tenant_id).toBe("t-1");
      const v = await t.probe(def.probes[0]!, ctx);
      expect(v[0]?.message).toBe("佐藤 の申請が残っている");
      const s = t.sessions.anon!;
      expect(await t.poll("ap", ctx, s, true)).toHaveLength(0); // 初回は既読扱い
      items = [{ id: "a" }, { id: "b" }];
      const ev = await t.poll("ap", ctx, s);
      expect(ev.map((e) => e.key)).toEqual(["b"]);
    } finally {
      srv.close();
    }
  });
});

describe("ターゲット定義の secrets", () => {
  const base = { kind: "target", id: "t", base_url: "http://x", auth: { login: { form_login: { start: "http://x/login", selectors: { username: "#u", password: "#p", submit: "#s" }, success: { role: "button", name: "m" } } } } };

  it("環境変数とファイル（ターゲット定義からの相対パス）から解決し、テンプレートに渡せる", () => {
    const dir = mkdtempSync(join(tmpdir(), "aut-secret-"));
    writeFileSync(join(dir, "token.txt"), "from-file\n");
    process.env.AUT_TEST_SECRET_A = "from-env";
    const def = { ...TargetDef.parse({ ...base, secrets: { a: { env: "AUT_TEST_SECRET_A" }, b: { file: "token.txt" } } }), __dir: dir };
    const s = resolveTargetSecrets(def);
    expect(s).toEqual({ a: "from-env", b: "from-file" });
    expect(render("X-Token: {{secrets.a}}/{{secrets.b}}", { secrets: s })).toBe("X-Token: from-env/from-file");
    delete process.env.AUT_TEST_SECRET_A;
  });

  it("未設定の秘密があれば、名前と読み先を示して失敗する", () => {
    delete process.env.AUT_TEST_SECRET_MISSING;
    const def = TargetDef.parse({ ...base, secrets: { token: { env: "AUT_TEST_SECRET_MISSING" }, key: { file: "/nonexistent/aut-key" } } });
    expect(() => resolveTargetSecrets(def)).toThrow(/token（環境変数 AUT_TEST_SECRET_MISSING）.*key（ファイル \/nonexistent\/aut-key）/);
  });

  it("secrets を書かなければ空", () => {
    expect(resolveTargetSecrets(TargetDef.parse(base))).toEqual({});
  });
});
