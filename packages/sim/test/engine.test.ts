import { describe, expect, it, afterAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AutConfig, CompanyDef, SimulationDef, loadTarget } from "@aut/core";
import { Store } from "@aut/store";
import { Llm, ScriptedRuntime } from "@aut/runtime";
import { closeSharedBrowser } from "@aut/browser";
import { startMikan } from "../../../fixtures/mikan-works/src/index.ts";
import { runSimulation, generateBlueprint, VirtualClock, EventQueue, isBusinessDay } from "../src/index.ts";

afterAll(async () => closeSharedBrowser());

describe("仮想時計とイベントキュー", () => {
  it("営業日・祝日を扱い、(時刻, 優先度, 連番) 順に取り出す", () => {
    expect(isBusinessDay(Date.parse("2027-01-04T10:00:00+09:00"))).toBe(true); // 月曜
    expect(isBusinessDay(Date.parse("2027-01-11T10:00:00+09:00"))).toBe(false); // 成人の日
    expect(isBusinessDay(Date.parse("2027-01-09T10:00:00+09:00"))).toBe(false); // 土曜
    const c = new VirtualClock("2027-01-08T17:00:00+09:00");
    expect(new Date(c.addBusinessDays(c.now, 1)).toISOString()).toBe("2027-01-12T08:00:00.000Z"); // 金→(土日祝)→火
    const q = new EventQueue();
    q.push({ at: 2, kind: "b", data: {} });
    q.push({ at: 1, kind: "c", data: {}, priority: 9 });
    q.push({ at: 1, kind: "a", data: {}, priority: 1 });
    expect([q.pop()!.kind, q.pop()!.kind, q.pop()!.kind]).toEqual(["a", "c", "b"]);
  });
});

describe("会社シミュレーション（台本ランタイム・mikan-works）", () => {
  it("組織を作り、起床・業務判断・エピソード・組織イベント・プローブ・KPI を回す", async () => {
    const mikan = await startMikan({ port: 0, defects: "all", testToken: "tt" });
    try {
      const store = new Store(mkdtempSync(join(tmpdir(), "aut-sim-")));
      const prompts: string[] = [];
      const rt = new ScriptedRuntime((req) => {
        prompts.push(`${req.system}\n${req.prompt}`);
        // 入社の手続き: 事実（ユーザー名・初期パスワード）を見て作業し、「できた」と言うが実際には作らない
        if (req.schemaName === "deliberation" && req.prompt.includes("初期パスワード"))
          return { actions: [{ type: "work", goal: "新人のアカウントを用意する", work_item: "onboard_employee" }], attention: ["work.item"], next_check_hours: 8, thought: "入社手続き" };
        if (req.schemaName === "step_decision" && req.prompt.includes("初期パスワード"))
          return { seen: "画面", intent: "登録した", expectation: "", assertions: [], action: { type: "done", summary: "登録した", claims: [] }, confidence: 0.9, feeling: "順調" };
        if (req.schemaName === "deliberation") {
          const isMember = req.system.includes("一般社員");
          return isMember && req.prompt.includes("始業")
            ? { actions: [{ type: "work", goal: "経費を申請したい" }, { type: "request", to: "営業部/部長#1", text: "経費を出したので見てください" }], attention: ["approval.request", "chat.dm", "work.item"], next_check_hours: 8, thought: "まず経費" }
            : { actions: [{ type: "ignore", reason: "特になし" }], attention: ["approval.request", "work.item"], next_check_hours: 24, thought: "様子見" };
        }
        if (req.schemaName === "step_decision") return { seen: "画面", intent: "今日はやめる", expectation: "", assertions: [], action: { type: "give_up", reason: "時間がない" }, confidence: 0.9, feeling: "諦め" };
        if (req.schemaName === "claims_check") return { consistent: true, mismatch: "" };
        return "了解です";
      });
      const config = AutConfig.parse({ llm: { roles: Object.fromEntries(["actor", "deliberate", "converse", "analyst", "verifier", "dedup", "persona_gen"].map((r) => [r, { runtime: "scripted" }])) } });
      const llm = new Llm(config, store, { scripted: rt });
      const targetDef = { ...loadTarget(resolve(__dirname, "../../../examples/targets/mikan.yaml")), base_url: mikan.url, allowed_origins: [mikan.url] };
      const company = CompanyDef.parse({
        kind: "company",
        id: "t1",
        industry: "商社",
        employees: 6,
        departments: {
          sales: { employees: 3, head: true },
          engineering: { label: "開発部", employees: 1, head: true },
          accounting: { employees: 1, head: false, role: "accounting" },
          hr: { employees: 1, head: false, role: "hr", llm_priority: 5 }, // 入社手続きを LLM 社員に担当させる
        },
      });
      const def = SimulationDef.parse({
        kind: "simulation",
        target: "mikan",
        companies: [],
        simulation: {
          duration_bd: 3,
          seed: 7,
          llm_active_ratio: 0.6,
          max_steps_per_episode: 3,
          forced_events: [
            { day: 1, kind: "leave", employee: "営業部/部長#1", data: { days: 1 } },
            { day: 1, kind: "transfer", employee: "営業部/一般社員#1", data: { department: "開発部" } },
            { day: 2, kind: "resign", employee: "営業部/一般社員#2" },
            { day: 2, kind: "hire", data: { name: "新人 太郎", department: "営業部" } },
          ],
          control_runs: false,
        },
      });
      const bp = await generateBlueprint(company, 7, { llm, llmActiveRatio: 0.6, narrative: false });
      expect(bp.employees).toHaveLength(6);
      expect(bp.employees.filter((e) => e.llm_active).length).toBe(4);
      const movedName = bp.employees.filter((e) => e.department === "営業部" && e.role === "member")[0]!.persona.identity.name;
      const res = await runSimulation({ config, store, llm, targetDef, secrets: { test_token: "tt" } }, def, { blueprints: [bp] });
      const kinds = store.simEvents(res.runId).map((e) => e.kind);
      expect(kinds).toContain("setup");
      expect(kinds).toContain("deliberation");
      expect(kinds).toContain("episode");
      expect(kinds).toContain("message");
      expect(kinds).toContain("org.leave");
      expect(kinds).toContain("org.transfer");
      expect(kinds).toContain("org.resign");
      expect(kinds).toContain("finished");
      expect(res.companies[0]?.stopped).toBeUndefined();
      // 仮想時刻と実時刻の両方が記録されている
      const ev = store.simEvents(res.runId)[0]!;
      expect(ev.virtual).toMatch(/\+09:00$/);
      expect(ev.at).toMatch(/Z$/);
      // 業務カタログの on で発生させた業務: 月末 → 経理ロール、入社 → 人事ロール（部署名ではなく会社定義の role で決まる）
      const triggered = store.simEvents(res.runId).filter((e) => e.kind === "work.triggered").map((e) => e.data as { item: string; on: string; employee: string });
      const roleOf = (id: string) => bp.employees.find((e) => e.id === id)?.target_role;
      expect(triggered.find((x) => x.on === "month_end" && x.item === "month_end_close")).toBeDefined();
      expect(triggered.filter((x) => x.on === "month_end").every((x) => roleOf(x.employee) === "accounting")).toBe(true);
      const onboard = triggered.find((x) => x.on === "org.hire");
      expect(onboard?.item).toBe("onboard_employee");
      expect(roleOf(onboard!.employee)).toBe("hr");
      // 入社者の情報（ユーザー名・初期パスワード）が、担当者の判断と画面操作の両方に事実として渡る
      const hired = store.simEvents(res.runId).find((e) => e.kind === "org.hire.done")?.data as { employee: string; name: string; via: string; reason: string } | undefined;
      expect(hired?.name).toBe("新人 太郎");
      expect(prompts.some((p) => p.includes("入社するのは 新人 太郎 さん") && /ユーザー名は \S+emp7、初期パスワードは Pw-[0-9a-f]+/.test(p))).toBe(true);
      // 担当者は「できた」と言ったが、そのアカウントでは入れない → ログインで確かめて API で代行する
      expect(hired?.via).toBe("api");
      expect(hired?.reason).toContain("ログインできなかった");
      // チェックポイント（異動で部署・上長・対象側の権限ロールが新しい部署のものになる）
      const cp = store.getKv<{ world: { employees: Array<{ persona: { identity: { name: string } }; department: string; department_key?: string; target_role: string; manager_id?: string }> } }>(`sim:${res.runId}:${bp.slug}`);
      expect(cp).toBeDefined();
      const moved = cp!.world.employees.find((e) => e.persona.identity.name === movedName)!;
      expect(moved.department).toBe("開発部");
      expect(moved.department_key).toBe("engineering");
      expect(moved.target_role).toBe("member");
      expect(moved.manager_id).toBe(bp.employees.find((e) => e.department_key === "engineering" && e.role === "head")!.id);
      // 入社者は社員に加わる（配属先の部長が上長）
      const newcomer = cp!.world.employees.find((e) => e.persona.identity.name === "新人 太郎");
      expect(newcomer?.department).toBe("営業部");
      expect(newcomer?.manager_id).toBe(bp.employees.find((e) => e.department_key === "sales" && e.role === "head")!.id);
    } finally {
      await mikan.close();
    }
  }, 180_000);
});
