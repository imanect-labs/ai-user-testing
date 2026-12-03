import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunningMikan } from "../src/index.ts";
import { Client, expenseForm, listRows, makeTenant, requests, setDefects, start, testApi } from "./helpers.ts";

let m: RunningMikan;
beforeAll(async () => {
  m = await start();
});
afterAll(async () => {
  await m.close();
});

/** 欠陥 ON と OFF の両方で同じ手順を流す。 */
const both = (id: string, fn: (on: boolean) => Promise<void>) => {
  it(`${id}: 欠陥あり`, async () => {
    await setDefects(m.url, [id]);
    await fn(true);
  });
  it(`${id}: クリーン版`, async () => {
    await setDefects(m.url, []);
    await fn(false);
  });
};

describe("単発の不具合", () => {
  both("BUG-01", async (on) => {
    const { t, u } = await makeTenant(m.url);
    const alice = await new Client(m.url).login(u("alice"));
    const r = await alice.post("/expenses", expenseForm({ amount: "1,200" }));
    if (on) {
      expect(r.status).toBe(500);
      expect(await r.text()).toContain("システムエラー");
    } else {
      expect(r.status).toBe(303);
      expect((await requests(m.url, t))[0]!.amount).toBe(1200);
    }
  });

  both("BUG-02", async (on) => {
    const { t, u } = await makeTenant(m.url);
    const alice = await new Client(m.url).login(u("alice"));
    await Promise.all([alice.post("/expenses", expenseForm({ token: "same" })), alice.post("/expenses", expenseForm({ token: "same" }))]);
    expect(await requests(m.url, t)).toHaveLength(on ? 2 : 1);
  });

  both("BUG-03", async (on) => {
    const { t, u } = await makeTenant(m.url);
    const alice = await new Client(m.url).login(u("alice"));
    const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });
    await alice.post("/expenses", expenseForm({ file: png, fileName: "ryoshusho.png" }));
    const [r] = await requests(m.url, t);
    const mgr = await new Client(m.url).login(u("mgrA"));
    await mgr.post(`/approvals/${r!.id}/decide`, { action: "sendback", version: String(r!.version), stage: "manager", comment: "日付が違います" });
    expect((await requests(m.url, t))[0]!.status).toBe("差戻し");
    // 添付を選び直さずに再申請
    const res = await alice.post(`/expenses/${r!.id}`, expenseForm({ date: "2026-12-02" }));
    expect(res.status).toBe(303);
    const after = (await requests(m.url, t))[0]!;
    expect(after.status).toBe("申請中");
    expect(after.receipt_name).toBe(on ? null : "ryoshusho.png");
  });

  both("BUG-04", async (on) => {
    const { u } = await makeTenant(m.url);
    const alice = await new Client(m.url).login(u("alice"));
    await alice.post("/expenses", expenseForm({ amount: "1200" }));
    await alice.post("/expenses", expenseForm({ amount: "500" }));
    const rows = listRows(await alice.html(`/expenses?q=${encodeURIComponent("１２００")}`));
    expect(rows.map((x) => x.amount)).toEqual(on ? [] : [1200]);
  });

  both("BUG-05", async (on) => {
    const { u } = await makeTenant(m.url);
    const alice = await new Client(m.url).login(u("alice"));
    for (const a of ["500", "3000", "1200"]) await alice.post("/expenses", expenseForm({ amount: a, action: "draft" }));
    const amounts = listRows(await alice.html("/expenses?sort=amount_asc")).map((x) => x.amount);
    expect(amounts).toEqual(on ? [3000, 1200, 500] : [500, 1200, 3000]);
    expect(listRows(await alice.html("/expenses?sort=amount_desc")).map((x) => x.amount)).toEqual([3000, 1200, 500]);
  });

  both("BUG-06", async (on) => {
    const { u } = await makeTenant(m.url);
    await (await new Client(m.url).login(u("alice"))).post("/expenses", expenseForm({ amount: "111" }));
    await (await new Client(m.url).login(u("bob"))).post("/expenses", expenseForm({ amount: "222" }));
    const acc = await new Client(m.url).login(u("acc"));
    expect(listRows(await acc.html("/expenses"))).toHaveLength(2);
    const filtered = listRows(await acc.html(`/expenses?dept=${encodeURIComponent("営業部")}`)).map((x) => x.amount);
    expect(filtered.sort()).toEqual(on ? [111, 222] : [111]);
  });

  both("BUG-07", async (on) => {
    const { t, u } = await makeTenant(m.url);
    const alice = await new Client(m.url).login(u("alice"));
    await alice.post("/expenses", expenseForm({ action: "draft", note: "A社訪問" }));
    const [r] = await requests(m.url, t);
    expect(r!.note).toBe(on ? null : "A社訪問");
    const edit = await alice.html(`/expenses/${r!.id}/edit`);
    expect(edit.includes('value="A社訪問"')).toBe(!on);
  });

  both("UX-01", async (on) => {
    const { u } = await makeTenant(m.url);
    const alice = await new Client(m.url).login(u("alice"));
    expect(listRows(await alice.html("/expenses"))).toHaveLength(0);
    const res = await alice.post("/expenses", expenseForm({}));
    const loc = res.headers.get("location") ?? "";
    expect(loc.includes("msg=")).toBe(!on);
    expect(listRows(await alice.html(loc))).toHaveLength(on ? 0 : 1);
    // 再読み込み（Cache-Control: max-age=0）すれば出る
    expect(listRows(await (await alice.get("/expenses", { "cache-control": "max-age=0" })).text())).toHaveLength(1);
  });

  both("UX-02", async (on) => {
    const { u } = await makeTenant(m.url);
    const html = await (await new Client(m.url).login(u("alice"))).html("/expenses/new");
    expect(html.includes(">下書き保存<")).toBe(!on);
    expect(html.includes(">申請する<")).toBe(!on);
    expect(html.includes("承認者に届きません")).toBe(!on);
  });

  both("UX-03", async (on) => {
    const { u } = await makeTenant(m.url);
    const alice = await new Client(m.url).login(u("alice"));
    const r = await alice.post("/expenses", expenseForm({ amount: "", category: "" }));
    expect(r.status).toBe(400);
    const html = await r.text();
    expect(html.includes("金額を入力してください")).toBe(!on);
    expect(html.includes("入力エラー")).toBe(on);
  });

  both("A11Y-01", async (on) => {
    const { u } = await makeTenant(m.url);
    const html = await (await new Client(m.url).login(u("alice"))).html("/expenses/new");
    expect(html.includes('<label for="amount">')).toBe(!on);
    expect(html.includes('class="a11y-bad"')).toBe(on);
  });

  both("A11Y-02", async (on) => {
    const { u } = await makeTenant(m.url);
    const html = await (await new Client(m.url).login(u("alice"))).html("/expenses/new");
    expect(html.includes('type="date"')).toBe(!on);
    expect(html.includes('class="datepicker"')).toBe(on);
  });

  both("FEAT-02", async (on) => {
    const { u } = await makeTenant(m.url);
    const acc = await new Client(m.url).login(u("acc"));
    expect((await acc.html("/accounting/close?month=2026-12")).includes("CSV をダウンロード")).toBe(!on);
    const csv = await acc.get("/accounting/close/export.csv?month=2026-12");
    expect(csv.status).toBe(on ? 404 : 200);
  });
});

describe("セキュリティ・性能", () => {
  both("SEC-01", async (on) => {
    const { t, u } = await makeTenant(m.url);
    await (await new Client(m.url).login(u("bob"))).post("/expenses", expenseForm({ amount: "999" }));
    const [r] = await requests(m.url, t);
    const alice = await new Client(m.url).login(u("alice")); // 別部署
    expect((await alice.get(`/expenses/${r!.id}`)).status).toBe(on ? 200 : 404);
    const other = await makeTenant(m.url); // 別テナント
    const stranger = await new Client(m.url).login(other.u("alice"));
    expect((await stranger.get(`/expenses/${r!.id}`)).status).toBe(on ? 200 : 404);
    // 上長・経理・本人は見られる
    for (const who of ["bob", "mgrB", "acc"]) expect((await (await new Client(m.url).login(u(who))).get(`/expenses/${r!.id}`)).status, who).toBe(200);
  });

  both("NFR-01", async (on) => {
    const { u } = await makeTenant(m.url);
    const alice = await new Client(m.url).login(u("alice"));
    for (let i = 0; i < 20; i++) await alice.post("/expenses", expenseForm({ amount: String(100 + i) }));
    const mgr = await new Client(m.url).login(u("mgrA"));
    const t0 = performance.now();
    const html = await mgr.html("/approvals");
    const ms = performance.now() - t0;
    expect((html.match(/<tr data-id=/g) ?? []).length).toBe(20);
    if (on) expect(ms).toBeGreaterThan(550);
    else expect(ms).toBeLessThan(300);
  });

  both("NFR-02", async (on) => {
    const { u } = await makeTenant(m.url);
    await testApi(m.url, "PUT", "/clock", { now: "2027-01-04T00:00:00.000Z" });
    try {
      const alice = await new Client(m.url).login(u("alice"));
      expect((await alice.get("/expenses")).status).toBe(200);
      await testApi(m.url, "PUT", "/clock", { now: "2027-01-04T00:15:00.000Z" });
      const r = await alice.post("/expenses", expenseForm({}));
      expect(r.headers.get("location") ?? "").toContain(on ? "/login?expired=1" : "/expenses");
      const fresh = await new Client(m.url).login(u("alice"));
      expect((await fresh.html("/expenses/new")).includes('data-autosave="expense-new"')).toBe(!on);
    } finally {
      await testApi(m.url, "DELETE", "/clock");
    }
  });
});

describe("組織レベルの欠陥（プローブ）", () => {
  both("ORG-01", async (on) => {
    const { t, u } = await makeTenant(m.url);
    await (await new Client(m.url).login(u("alice"))).post("/expenses", expenseForm({}));
    await testApi(m.url, "POST", "/org-change", { tenant_id: t, kind: "resign", username: u("alice") });
    const v = (await testApi(m.url, "GET", `/probe/resigned_pending?tenant_id=${t}`)).json;
    expect(v).toHaveLength(on ? 1 : 0);
    const html = await (await new Client(m.url).login(u("mgrA"))).html("/approvals");
    expect(html.includes("退職者")).toBe(!on);
  });

  both("ORG-02", async (on) => {
    const { t, u } = await makeTenant(m.url);
    await (await new Client(m.url).login(u("alice"))).post("/expenses", expenseForm({}));
    expect((await testApi(m.url, "GET", `/probe/approver_mismatch?tenant_id=${t}`)).json).toEqual([]);
    const ch = await testApi(m.url, "POST", "/org-change", { tenant_id: t, kind: "transfer", username: u("alice"), department: "開発部", manager_username: u("mgrB") });
    expect(ch.status).toBe(200);
    const v = (await testApi(m.url, "GET", `/probe/approver_mismatch?tenant_id=${t}`)).json;
    expect(v).toHaveLength(on ? 1 : 0);
    expect((await requests(m.url, t))[0]!.approver).toBe(on ? u("mgrA") : u("mgrB"));
  });

  both("ORG-03", async (on) => {
    const { t, u } = await makeTenant(m.url);
    await (await new Client(m.url).login(u("alice"))).post("/expenses", expenseForm({}));
    const mgr = await new Client(m.url).login(u("mgrA"));
    const r0 = (await requests(m.url, t))[0]!;
    await mgr.post(`/approvals/${r0.id}/decide`, { action: "approve", version: String(r0.version), stage: "manager", comment: "" });
    const r1 = (await requests(m.url, t))[0]!;
    expect(r1.status).toBe("上長承認済");
    // 経理の承認と、古い画面からの上長の差戻しが同時に届く
    const acc = await new Client(m.url).login(u("acc"));
    const [a, b] = await Promise.all([
      acc.post(`/approvals/${r1.id}/decide`, { action: "approve", version: String(r1.version), stage: "accounting", comment: "" }),
      mgr.post(`/approvals/${r1.id}/decide`, { action: "sendback", version: String(r0.version), stage: "manager", comment: "やっぱり差し戻し" }),
    ]);
    const errors = [a, b].filter((x) => (x.headers.get("location") ?? "").includes("err=")).length;
    const v = (await testApi(m.url, "GET", `/probe/inconsistent_state?tenant_id=${t}`)).json;
    if (on) {
      expect(errors).toBe(0);
      expect(v.length).toBeGreaterThan(0);
    } else {
      expect(errors).toBe(1);
      expect(v).toEqual([]);
      expect((await requests(m.url, t))[0]!.status).toBe("経理承認済");
    }
  });

  both("ORG-04", async (on) => {
    const { t, u } = await makeTenant(m.url);
    await testApi(m.url, "PUT", "/clock", { now: "2027-01-04T00:00:00.000Z" });
    try {
      await (await new Client(m.url).login(u("alice"))).post("/expenses", expenseForm({}));
      await testApi(m.url, "POST", "/org-change", { tenant_id: t, kind: "leave", username: u("mgrA") });
      await testApi(m.url, "PUT", "/clock", { now: "2027-01-07T00:00:00.000Z" });
      const boss = await new Client(m.url).login(u("boss"));
      const html = await boss.html("/approvals");
      expect(html.includes("エスカレーション")).toBe(!on);
      expect((await testApi(m.url, "GET", `/probe/stale_approvals?tenant_id=${t}&days=2`)).json).toHaveLength(1);
    } finally {
      await testApi(m.url, "DELETE", "/clock");
    }
  });

  both("ORG-05", async (on) => {
    const { t, u } = await makeTenant(m.url);
    const hire = await testApi(m.url, "POST", "/org-change", { tenant_id: t, kind: "hire", username: u("newbie"), password: "pw", department: "営業部", manager_username: u("mgrA") });
    expect(hire.status).toBe(200);
    expect(hire.json.department).toBe(on ? null : "営業部");
    const newbie = await new Client(m.url).login(u("newbie"));
    expect((await newbie.get("/expenses/new")).status).toBe(on ? 500 : 200);
    expect((await testApi(m.url, "GET", `/probe/missing_department?tenant_id=${t}`)).json).toHaveLength(on ? 1 : 0);
    if (!on) expect((await testApi(m.url, "POST", "/org-change", { tenant_id: t, kind: "hire", username: u("nodept") })).status).toBe(400);
  });

  both("FEAT-01", async (on) => {
    const { t, u } = await makeTenant(m.url);
    await (await new Client(m.url).login(u("alice"))).post("/expenses", expenseForm({}));
    const mgr = await new Client(m.url).login(u("mgrA"));
    const mgrBId = (await testApi(m.url, "POST", "/org-change", { tenant_id: t, kind: "return", username: u("mgrB") })).json.id;
    const set = await mgr.post("/settings/absence", { delegate: String(mgrBId), absent: "1" });
    expect(set.status).toBe(on ? 404 : 303);
    const mgrB = await new Client(m.url).login(u("mgrB"));
    expect((await (await mgrB.get("/api/me/approvals")).json()).length).toBe(on ? 0 : 1);
  });
});
