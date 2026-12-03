import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadTarget, readYaml } from "../../../packages/core/src/load.ts";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ALL_DEFECTS, PROBE_NAMES, type RunningMikan } from "../src/index.ts";
import { Client, makeTenant, requests, setDefects, start, testApi, TOKEN } from "./helpers.ts";

let m: RunningMikan;
beforeAll(async () => {
  m = await start();
});
afterAll(async () => {
  await m.close();
});

describe("ログインとセッション", () => {
  it("ログイン画面に決まったセレクタがあり、ログインするとアカウントメニューが出る", async () => {
    const { u } = await makeTenant(m.url);
    const c = new Client(m.url);
    const login = await c.html("/login");
    expect(login).toContain('id="username"');
    expect(login).toContain('id="password"');
    expect(login).toMatch(/<button[^>]*id="login"[^>]*>ログイン<\/button>/);

    const bad = await c.post("/login", { username: u("alice"), password: "wrong" });
    expect(bad.status).toBe(401);

    await c.login(u("alice"));
    const home = await c.html("/");
    expect(home).toContain('aria-label="アカウントメニューを開く"');
    expect(home).toContain("経費精算");

    const logout = await c.post("/logout", {});
    expect(logout.status).toBe(303);
    const after = await c.get("/expenses");
    expect(after.status).toBe(303);
    expect(after.headers.get("location")).toContain("/login");
  });

  it("未ログインの API は 401", async () => {
    const r = await fetch(`${m.url}/api/me/approvals`);
    expect(r.status).toBe(401);
  });

  it("退職者はログインできない", async () => {
    const { t, u } = await makeTenant(m.url);
    await testApi(m.url, "POST", "/org-change", { tenant_id: t, kind: "resign", username: u("bob") });
    const r = await new Client(m.url).post("/login", { username: u("bob"), password: "pw" });
    expect(r.status).toBe(401);
  });
});

describe("テスト API", () => {
  it("X-Test-Token が無い・違うと 403", async () => {
    const none = await fetch(`${m.url}/__test/defects`);
    expect(none.status).toBe(403);
    const wrong = await fetch(`${m.url}/__test/defects`, { headers: { "x-test-token": "nope" } });
    expect(wrong.status).toBe(403);
    const ok = await fetch(`${m.url}/__test/defects`, { headers: { "x-test-token": TOKEN } });
    expect(ok.status).toBe(200);
  });

  it("欠陥フラグを切り替えられ、未知の ID は 400", async () => {
    expect((await testApi(m.url, "PUT", "/defects", { set: "all" })).json.enabled).toHaveLength(ALL_DEFECTS.length);
    expect((await testApi(m.url, "PUT", "/defects", { set: "none", enable: ["BUG-01"] })).json.enabled).toEqual(["BUG-01"]);
    expect((await testApi(m.url, "PUT", "/defects", { disable: ["BUG-01"] })).json.enabled).toEqual([]);
    expect((await testApi(m.url, "PUT", "/defects", { enable: ["BUG-99"] })).status).toBe(400);
  });

  it("時計を注入でき、stale_approvals が仮想時刻で判定される", async () => {
    await setDefects(m.url, []);
    const { t, u } = await makeTenant(m.url);
    await testApi(m.url, "PUT", "/clock", { now: "2027-01-04T00:00:00.000Z" });
    try {
      const c = await new Client(m.url).login(u("alice"));
      const fd = new FormData();
      for (const [k, v] of Object.entries({ action: "submit", date: "2027-01-04", category: "会議費", amount: "800", note: "" })) fd.set(k, v);
      expect((await c.post("/expenses", fd)).status).toBe(303);
      expect((await testApi(m.url, "GET", `/probe/stale_approvals?tenant_id=${t}`)).json).toEqual([]);
      await testApi(m.url, "PUT", "/clock", { now: "2027-01-09T00:00:00.000Z" });
      const v = (await testApi(m.url, "GET", `/probe/stale_approvals?tenant_id=${t}&days=3`)).json;
      expect(v).toHaveLength(1);
      expect(v[0].waiting_days).toBeGreaterThan(3);
    } finally {
      await testApi(m.url, "DELETE", "/clock");
    }
  });

  it("テナントを削除すると社員も消える", async () => {
    const { t, u } = await makeTenant(m.url);
    expect((await testApi(m.url, "DELETE", `/tenants/${t}`)).status).toBe(204);
    expect((await new Client(m.url).post("/login", { username: u("alice"), password: "pw" })).status).toBe(401);
  });
});

describe("全画面が描画できる", () => {
  for (const mode of ["none", "all"] as const) {
    it(`欠陥 ${mode}`, async () => {
      await testApi(m.url, "PUT", "/defects", { set: mode });
      const { t, u } = await makeTenant(m.url);
      const alice = await new Client(m.url).login(u("alice"));
      const fd = new FormData();
      for (const [k, v] of Object.entries({ action: "submit", date: "2026-12-01", category: "会議費", amount: "800", note: "打合せ" })) fd.set(k, v);
      expect((await alice.post("/expenses", fd)).status).toBe(303);
      const leave = await alice.post("/leaves", { start_date: "2026-12-10", end_date: "2026-12-11", reason: "私用" });
      expect(leave.status).toBe(303);
      const id = (await requests(m.url, t))[0]!.id;
      for (const p of ["/", "/expenses", "/expenses/new", `/expenses/${id}`, "/leaves", "/attendance", "/approvals", "/approvals/board", "/help", "/help/expense", "/bug-reports/new"]) {
        expect((await alice.get(p)).status, p).toBe(200);
      }
      const mgr = await new Client(m.url).login(u("mgrA"));
      const appr = await mgr.html("/approvals");
      expect(appr).toContain("経費: 会議費");
      expect(appr).toContain("休暇:");
      const api = await (await mgr.get("/api/me/approvals")).json();
      expect(api).toHaveLength(2);
      expect(api[0]).toMatchObject({ kind: "expense", requester: "alice", status: "申請中" });
      const hr = await new Client(m.url).login(u("hr"));
      expect((await hr.get("/admin/users")).status).toBe(200);
      expect((await alice.get("/admin/users")).status).toBe(403);
      const acc = await new Client(m.url).login(u("acc"));
      expect((await acc.get("/accounting/close?month=2026-12")).status).toBe(200);
      expect((await mgr.get(`/settings/absence`)).status).toBe(mode === "all" ? 404 : 200);
    });
  }
});

describe("欠陥カタログ", () => {
  it("defects.yaml がコードの欠陥 ID と一致する", () => {
    const path = fileURLToPath(new URL("../defects.yaml", import.meta.url));
    const doc = readYaml(path) as { defects: { id: string; category: string; detection: string; mode: string; expected_severity: number }[] };
    expect(doc.defects.map((d) => d.id).sort()).toEqual([...ALL_DEFECTS].sort());
    for (const d of doc.defects) {
      expect(["bug", "ux", "accessibility", "nfr", "feature_request", "business_flow", "security"]).toContain(d.category);
      expect(["scenario", "company", "both"]).toContain(d.mode);
      expect(["deterministic", "llm", "probe", "assertion", "ime", "misclick"]).toContain(d.detection);
      expect(d.expected_severity).toBeGreaterThanOrEqual(0);
      expect(d.expected_severity).toBeLessThanOrEqual(4);
    }
  });
});

describe("ターゲット定義 examples/targets/mikan.yaml", () => {
  it("TargetDef として検証でき、プローブ・ファイル・業務カタログが揃っている", () => {
    const def = loadTarget(fileURLToPath(new URL("../../../examples/targets/mikan.yaml", import.meta.url)));
    expect(def.server_clock.mode).toBe("injectable");
    expect(def.probes.map((p) => p.name).sort()).toEqual([...PROBE_NAMES].sort());
    for (const p of def.probes) expect(p.request.url).toContain(`/__test/probe/${p.name}?`);
    expect(existsSync(resolve(def.__dir, def.actor.files.receipt!))).toBe(true);
    expect(def.work_catalog.length).toBeGreaterThanOrEqual(8);
    expect(def.actor.blocked.map((b) => b.url)).toContain("/bug-reports/new");
  });
});
