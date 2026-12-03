import {
  type AutConfig,
  type CompanyBlueprint,
  type Employee,
  type SimulationDef,
  type TargetDef,
  type WorkItem,
  Rng,
  nowIso,
  seedFrom,
} from "@aut/core";
import type { Store } from "@aut/store";
import { BudgetExceeded, type Llm } from "@aut/runtime";
import { BrowserSession } from "@aut/browser";
import { Target, CookieSession, runHttp, render, jsonPath, type ApiSession } from "@aut/target";
import { runEpisode, actionDurationMs } from "@aut/actor";
import { VirtualClock, EventQueue, type SimEvent, toIsoJst, atJst, isBusinessDay } from "./clock.ts";
import { World, resolveIntent, type Intent } from "./world.ts";
import { deliberate, npcDeliberate, answerColleague, type WakeContext } from "./employee.ts";
import { Observer } from "./observer.ts";
import { buildEmployee, findDepartment, targetRoleOf } from "./blueprint.ts";

export interface EngineDeps {
  config: AutConfig;
  store: Store;
  llm: Llm;
  targetDef: TargetDef & { __dir?: string };
  secrets?: Record<string, string>;
  log?: (m: string) => void;
}

/** 対象側の権限ロール（会社定義の部署の role / head_role から生成時に決まる）。 */
export function targetRole(e: Employee): string {
  return e.target_role;
}

/** その業務の担当になれるか（業務カタログの roles と対象側の権限ロールの照合）。 */
export function canHandle(e: Employee, item: WorkItem): boolean {
  return item.roles.includes("any") || item.roles.includes(e.target_role);
}

/** 今日の業務（出来事から作った事実と、入社の手続きなら対象の入社者を持つ）。 */
type TodayItem = WorkItem & { hire?: string };

/**
 * 1 社分のシミュレーション（design §5）。状態を書き換えるのはこのエンジンだけ（単一書き手）。
 * 時間はイベントキューで次の出来事へ飛ぶ。LLM は業務判断・会話・操作だけに使う。
 */
export class CompanyEngine {
  readonly world: World;
  readonly queue = new EventQueue();
  readonly clock: VirtualClock;
  readonly observer: Observer;
  readonly target: Target;
  private readonly rng: Rng;
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly api = new Map<string, ApiSession>();
  private readonly attention = new Map<string, string[]>();
  private readonly memory = new Map<string, string[]>();
  private readonly todayItems = new Map<string, TodayItem[]>();
  /** 入社が決まったが、まだアカウントの無い人（id → 本人と担当者） */
  private readonly pendingHires = new Map<string, { employee: Employee; owner?: string }>();
  private days: number[] = [];
  private dayIndex = -1;
  private readonly episodesToday = new Map<string, number>(); // `${empId}:${date}` → 件数
  private readonly lastWake = new Map<string, number>(); // 起床の間隔（同じ瞬間に何度も起こさない）
  private readonly coolingTimer = new Set<string>();
  static readonly WAKE_COOLDOWN_MS = 30 * 60_000;
  private ctx: Record<string, unknown>;
  private endMs = 0;
  private lastClockSync = 0;
  private readonly costSeen = new Map<string, number>(); // cost source → 直近の累計 USD
  stopped?: string;

  constructor(readonly deps: EngineDeps, readonly runId: string, readonly bp: CompanyBlueprint, readonly def: SimulationDef) {
    this.world = new World(bp);
    this.clock = new VirtualClock(def.simulation.start, bp.company.policies.working_hours);
    this.rng = new Rng(seedFrom(def.simulation.seed, bp.slug));
    this.target = new Target(deps.targetDef, deps.secrets ?? {});
    this.observer = new Observer(runId, this.target, bp.slug);
    const prefix = deps.targetDef.provisioning?.tenant_prefix ?? "aut-";
    this.ctx = this.target.baseCtx({ run: { id: runId, short: bp.slug }, company: { tenant_id: `${prefix}${bp.slug}`, slug: bp.slug, name: bp.name } });
  }

  private log(m: string): void {
    this.deps.log?.(`[${this.bp.slug} ${toIsoJst(this.clock.now)}] ${m}`);
  }

  private sim(kind: string, data: unknown): void {
    this.deps.store.append(this.runId, { type: "sim", at: nowIso(), run_id: this.runId, virtual: toIsoJst(this.clock.now), kind, data: { company: this.bp.slug, ...(data as object) } });
  }

  private empCtx(e: Employee): Record<string, unknown> {
    const mgr = this.world.manager(e);
    return { ...this.ctx, employee: { username: e.username, password: e.password, display_name: e.persona.identity.name, department: e.department, role: targetRole(e), title: e.title, manager_username: mgr?.username ?? "" } };
  }

  /** テナント・社員・業務の器を用意し、初期イベントを積む。 */
  async setup(): Promise<void> {
    // 初期データ（申請の作成時刻など）が仮想時刻で記録されるよう、先に対象の時計を開始時刻に合わせる
    const first = this.clock.nextBusinessStart();
    await this.target.setClock(toIsoJst(first - 3600_000)).catch(() => false);
    await this.target.provisionCompany(this.ctx);
    // 上長から先に作る（manager_username を参照するため）
    const order = [...this.world.employees.values()].sort((a, b) => rank(a) - rank(b));
    for (const e of order) await this.target.provisionEmployee(this.empCtx(e));
    await this.target.seed(this.ctx);
    const start = this.clock.nextBusinessStart();
    this.clock.set(start - 1);
    let day = start;
    const days: number[] = [];
    while (days.length < this.def.simulation.duration_bd) {
      if (isBusinessDay(day)) days.push(day);
      day = atJst(day, "12:00") + 24 * 3600_000;
    }
    this.endMs = atJst(days[days.length - 1]!, this.clock.endHour);
    this.days = days;
    for (const [di, d] of days.entries()) {
      for (const e of this.world.employees.values()) this.scheduleDay(e, d, di);
      for (let h = 0; h < 9; h += 1) this.queue.push({ at: atJst(d, this.clock.startHour) + h * 3600_000 + 30 * 60_000, kind: "poll", data: {}, priority: 3 });
      this.queue.push({ at: atJst(d, this.clock.endHour) - 60_000, kind: "probe", data: {}, priority: 9 });
    }
    for (const f of this.def.simulation.forced_events) {
      const d = days[Math.min(f.day, days.length - 1)];
      // 選択子（部署/役職#番号）は開始時点の組織で解決しておく（異動の後で指す相手が変わらないように）
      const who = f.employee ? (this.world.byName(f.employee)?.id ?? f.employee) : undefined;
      if (d !== undefined) this.queue.push({ at: atJst(d, "10:30"), kind: `org.${f.kind}`, data: { ...f.data, employee: who }, priority: 2 });
    }
    this.queue.push({ at: atJst(days[days.length - 1]!, "16:00"), kind: "month.end", data: {}, priority: 4 });
    // 承認者・LLM 社員は最初にログインしておく（通知のポーリングに Cookie セッションが要る）
    for (const e of this.world.employees.values()) if (e.llm_active || e.role !== "member") await this.ensureSession(e).catch((err) => this.log(`ログイン失敗 ${e.username}: ${(err as Error).message}`));
    this.sim("setup", { employees: this.bp.employees.map((e) => ({ id: e.id, name: e.persona.identity.name, dept: e.department, title: e.title, llm: e.llm_active })), days: days.map(toIsoJst) });
  }

  /** 1 人 1 日分の始業と業務の到着を積む。 */
  private scheduleDay(e: Employee, d: number, di: number): void {
    const jitter = Math.round(this.rng.exp(15) * 60_000);
    this.queue.push({ at: atJst(d, this.clock.startHour) + jitter, kind: "day.start", employee: e.id, data: { day: di } });
    // 業務の到着（非斉次ではなく営業時間内の一様。ポアソン近似）
    for (const it of this.deps.targetDef.work_catalog.filter((c) => canHandle(e, c))) {
      const k = poisson(it.frequency_per_day, this.rng);
      for (let j = 0; j < k; j++) {
        const at = atJst(d, this.clock.startHour) + Math.round(this.rng.next() * 8 * 3600_000);
        this.queue.push({ at, kind: "work.item", employee: e.id, data: { item: it.id } });
      }
    }
  }

  private async ensureSession(e: Employee): Promise<BrowserSession> {
    const s = this.sessions.get(e.id);
    if (s) return s;
    const session = new BrowserSession({ target: this.deps.targetDef, behavior: e.persona.behavior, rng: new Rng(seedFrom(this.runId, e.id)), role: targetRole(e), artifactDir: this.deps.store.runDir(this.runId) + "/artifacts" });
    await session.start();
    try {
      await session.login(e.username, e.password ?? "", { given: e.persona.identity.name.split(" ")[1], family: e.persona.identity.name.split(" ")[0] });
    } catch (err) {
      await session.close().catch(() => {});
      throw err;
    }
    this.sessions.set(e.id, session);
    this.api.set(e.id, new CookieSession(this.deps.targetDef, session.context));
    return session;
  }

  private async syncTargetClock(): Promise<void> {
    if (Math.abs(this.clock.now - this.lastClockSync) < 5 * 60_000) return;
    this.lastClockSync = this.clock.now;
    await this.target.setClock(toIsoJst(this.clock.now)).catch(() => false);
  }

  /** メインループ。予算超過・停止で中断し、チェックポイントを残す。 */
  async run(signal?: AbortSignal): Promise<void> {
    let lastDay = -1;
    while (this.queue.size) {
      if (signal?.aborted) {
        this.stopped = "中断";
        break;
      }
      const ev = this.queue.pop()!;
      if (ev.at > this.endMs) break;
      this.clock.set(ev.at);
      await this.syncTargetClock();
      if (ev.kind === "day.start" && (ev.data.day as number) !== lastDay) {
        lastDay = ev.data.day as number;
        this.dayIndex = lastDay;
        this.checkpoint();
        this.log(`営業日 ${lastDay + 1} 日目`);
      }
      try {
        await this.handle(ev);
      } catch (e) {
        if (e instanceof BudgetExceeded) {
          this.stopped = `予算: ${e.message}`;
          this.log(this.stopped);
          break;
        }
        this.log(`イベント ${ev.kind} の処理に失敗: ${(e as Error).message}`);
      }
    }
    await this.observer.runProbes(this.ctx, this.clock.now);
    const kpi = this.observer.kpis(this.world, this.clock.now);
    this.deps.store.writeJson(this.runId, `kpi-${this.bp.slug}.json`, kpi);
    this.sim("finished", { kpi, stopped: this.stopped });
    this.checkpoint();
  }

  private checkpoint(): void {
    this.deps.store.putKv(`sim:${this.runId}:${this.bp.slug}`, { clock: this.clock.now, queue: this.queue.toJSON(), world: this.world.toJSON(), attention: [...this.attention], memory: [...this.memory], hires: [...this.pendingHires] });
  }

  private matchesAttention(empId: string, kind: string): boolean {
    const att = this.attention.get(empId) ?? ["approval.request", "chat.dm", "work.item", "org.", "timer"];
    return kind === "timer" || kind === "day.start" || att.some((a) => kind.startsWith(a.replace(/\*$/, "")));
  }

  private async handle(ev: SimEvent): Promise<void> {
    const w = this.world;
    switch (ev.kind) {
      case "poll":
        return this.pollTarget();
      case "probe": {
        await this.pollCosts();
        const n = await this.observer.runProbes(this.ctx, this.clock.now);
        if (n) this.sim("probe.violations", { count: n });
        return;
      }
      case "hire.settle":
        return this.settleHire(String(ev.data.hire), false, "担当者がその日のうちにアカウントを用意しなかった");
      case "month.end": {
        // 業務カタログで on: [month_end] とした業務を、担当できる社員全員に発生させる
        for (const it of this.deps.targetDef.work_catalog.filter((c) => c.on.includes("month_end")))
          for (const e of w.employees.values())
            if (e.status === "active" && canHandle(e, it)) {
              this.queue.push({ at: this.clock.now, kind: "work.item", employee: e.id, data: { item: it.id } });
              this.sim("work.triggered", { employee: e.id, name: e.persona.identity.name, item: it.id, on: "month_end" });
            }
        return;
      }
      default:
        break;
    }
    if (ev.kind.startsWith("org.")) return this.orgEvent(ev);
    if (ev.kind.startsWith("npc.")) return this.npcAction(ev);
    const empId = ev.employee;
    if (!empId) return;
    const e = w.employees.get(empId);
    if (!e || e.status === "resigned") return;
    const desc = describeEvent(ev, this.deps.targetDef.work_catalog);
    if (ev.kind === "work.item") {
      const base = this.deps.targetDef.work_catalog.find((c) => c.id === ev.data.item);
      // 業務の事実はひな形: {{event.*}} を出来事の内容（入社者の氏名・ユーザー名など）で埋める
      const item: TodayItem = base
        ? { ...base, facts: render(base.facts, { event: ev.data.event ?? {} }), hire: typeof ev.data.hire === "string" ? ev.data.hire : undefined }
        : { id: String(ev.data.item), description: String(ev.data.description ?? ev.data.item), roles: ["any"], frequency_per_day: 0, importance: 0.5, detailed_steps: [], facts: [], on: [] };
      this.todayItems.set(empId, [...(this.todayItems.get(empId) ?? []), item]);
    }
    if (!w.isAvailable(empId, this.clock.now) || !this.clock.isWorkingTime()) {
      w.pending.set(empId, [...(w.pending.get(empId) ?? []), `${toIsoJst(ev.at)} ${desc}`]);
      return;
    }
    if ((w.busyUntil.get(empId) ?? 0) > this.clock.now) {
      this.queue.push({ ...ev, at: w.busyUntil.get(empId)! + 60_000 });
      return;
    }
    if (!this.matchesAttention(empId, ev.kind)) {
      w.pending.set(empId, [...(w.pending.get(empId) ?? []), `${toIsoJst(ev.at)} ${desc}`]);
      return;
    }
    // 起床のクールダウン: 直前に起きたばかりなら、出来事を溜めておき、まとめて次の起床で渡す（呼び出し回数とやり取りの連鎖を抑える）
    const last = this.lastWake.get(empId);
    if (last !== undefined && this.clock.now - last < CompanyEngine.WAKE_COOLDOWN_MS && ev.kind !== "day.start") {
      w.pending.set(empId, [...(w.pending.get(empId) ?? []), `${toIsoJst(ev.at)} ${desc}`]);
      if (!this.coolingTimer.has(empId)) {
        this.coolingTimer.add(empId);
        this.queue.push({ at: last + CompanyEngine.WAKE_COOLDOWN_MS, kind: "timer", employee: empId, data: { reason: "溜まっていた連絡や出来事を確認する" } });
      }
      return;
    }
    this.coolingTimer.delete(empId);
    this.lastWake.set(empId, this.clock.now);
    await this.wake(e, desc);
  }

  private async wake(e: Employee, reason: string): Promise<void> {
    const w = this.world;
    const ctx: WakeContext = {
      now: this.clock.now,
      reason,
      inbox: w.unread(e.id),
      pendingDigest: (w.pending.get(e.id) ?? []).slice(-8),
      todayItems: this.todayItems.get(e.id) ?? [],
      recentWork: w.work.filter((x) => x.employee === e.id && x.end).slice(-4).map((x) => `${x.goal} → ${x.end}`),
      memory: (this.memory.get(e.id) ?? []).slice(-6),
      systemGuide: this.deps.targetDef.work_catalog.map((c) => c.description),
    };
    const d = e.llm_active ? await deliberate(this.deps.llm, this.runId, w, e, ctx) : npcDeliberate(e, ctx);
    w.markRead(e.id);
    w.pending.set(e.id, []);
    this.attention.set(e.id, d.attention.length ? d.attention : ["approval.request", "chat.dm", "work.item"]);
    this.sim("deliberation", { employee: e.id, name: e.persona.identity.name, reason, thought: d.thought, actions: d.actions, llm: e.llm_active });
    for (const intent of d.actions) await this.apply(e, intent);
    const next = this.clock.now + d.next_check_hours * 3600_000;
    this.queue.push({ at: this.clock.isWorkingTime(next) ? next : this.clock.nextBusinessStart(next), kind: "timer", employee: e.id, data: { reason: "自分で確認する時間" } });
  }

  private async apply(e: Employee, intent: Intent): Promise<void> {
    const w = this.world;
    const res = resolveIntent(w, e, intent, this.clock.now, (ms, h) => ms + h * 3600_000);
    switch (res.kind) {
      case "episode": {
        // 1 人 1 日のエピソード数の上限（実時間と費用の上限。design §5.4）。超えたら翌営業日に回す
        const key = `${e.id}:${toIsoJst(this.clock.now).slice(0, 10)}`;
        const n = this.episodesToday.get(key) ?? 0;
        if (n >= this.def.simulation.max_episodes_per_employee_day) {
          res.record.end = "deferred";
          this.queue.push({ at: this.clock.nextBusinessStart(this.clock.now + 12 * 3600_000) + 30 * 60_000, kind: "timer", employee: e.id, data: { reason: `昨日できなかった作業: ${res.record.goal}` } });
          this.sim("deferred", { employee: e.id, goal: res.record.goal, reason: "1 日のエピソード上限" });
          return;
        }
        this.episodesToday.set(key, n + 1);
        await this.runWork(e, res.record);
        return;
      }
      case "delivered":
        this.sim("message", { from: e.id, to: res.to, text: res.message.text, kind: res.message.kind, undeliverable: res.undeliverable });
        this.queue.push({ at: this.clock.now + 5 * 60_000, kind: res.message.kind === "request" ? "approval.request.chat" : "chat.dm", employee: res.to, data: { from: e.id } });
        return;
      case "timer":
        this.queue.push({ at: res.at, kind: "timer", employee: e.id, data: { reason: res.reason } });
        return;
      case "leave":
        this.sim("leave", { employee: e.id, until: toIsoJst(res.until) });
        this.queue.push({ at: res.until, kind: "org.return", data: { employee: e.persona.identity.name } });
        return;
      case "fallback":
        this.sim("fallback", { employee: e.id, intent });
        return;
      case "noop":
        this.sim("noop", { employee: e.id, reason: res.reason });
        return;
    }
  }

  /** 業務システムでの作業（エピソード）。仮想時刻は行為種別の所要時間表で進める。 */
  private async runWork(e: Employee, rec: import("./world.ts").WorkRecord, detailed?: string[]): Promise<void> {
    const session = await this.ensureSession(e);
    rec.started_at = this.clock.now;
    let virtual = this.clock.now;
    // 今日の業務（出来事の事実を埋めたもの）を優先する。入社の手続きなら、その入社者の分
    const today = (this.todayItems.get(e.id) ?? []).filter((x) => x.id === rec.work_item);
    const item: TodayItem | undefined = today.find((x) => x.hire) ?? today[0] ?? this.deps.targetDef.work_catalog.find((c) => c.id === rec.work_item);
    const r = await runEpisode(this.deps.llm, session, this.deps.targetDef, this.deps.store, {
      runId: this.runId,
      persona: e.persona,
      goal: rec.goal,
      importance: item?.importance ?? 0.5,
      employeeId: e.id,
      detailedSteps: detailed,
      maxSteps: this.def.simulation.max_steps_per_episode,
      startUrl: this.deps.targetDef.actor.start_url ?? "/",
      userKnowledge: e.knowledge,
      today: `${toIsoJst(this.clock.now).slice(0, 10)}（${"日月火水木金土"[new Date(this.clock.now + 9 * 3600_000).getUTCDay()]}）`,
      facts: item?.facts,
      advanceClock: (ms) => {
        virtual += ms;
        return toIsoJst(virtual);
      },
      askColleague: async (to, message) => {
        const t = this.world.byName(to);
        if (!t || !this.world.isAvailable(t.id, virtual)) return "";
        this.sim("ask", { from: e.id, to: t.id, message });
        return answerColleague(this.deps.llm, this.runId, this.world, t, e, message);
      },
    });
    void actionDurationMs;
    rec.finished_at = virtual;
    rec.end = r.episode.end;
    rec.episode_id = r.episode.id;
    rec.claims = r.episode.claims;
    this.world.busyUntil.set(e.id, virtual);
    if (r.episode.end === "fallback") this.world.fallbacks.push({ employee: e.id, at: virtual, channel: r.episode.end_reason?.split(":")[0] ?? "?", reason: r.episode.end_reason ?? "" });
    this.memory.set(e.id, [...(this.memory.get(e.id) ?? []), `${toIsoJst(rec.started_at)} ${rec.goal} → ${r.episode.end}${r.episode.end_reason ? `（${r.episode.end_reason.slice(0, 60)}）` : ""}`]);
    this.todayItems.set(e.id, (this.todayItems.get(e.id) ?? []).filter((x) => x.id !== rec.work_item));
    this.sim("episode", { employee: e.id, goal: rec.goal, end: r.episode.end, reason: r.episode.end_reason, episode: r.episode.id, steps: r.steps.length, virtual_minutes: Math.round((virtual - rec.started_at) / 60_000), control: !!detailed });
    if (item?.hire && !detailed) await this.settleHire(item.hire, r.episode.end === "done", `担当者の作業が ${r.episode.end} で終わった（${(r.episode.end_reason ?? "").slice(0, 60)}）`);
    if (r.episode.end === "done") await this.observer.checkClaims(this.deps.llm, this.deps.targetDef, e, r.episode.id, r.episode.claims, this.ctx, this.api.get(e.id));
    // 対照実行: 失敗した業務を、詳細手順つきで別の社員に再実行させる（WorkArena++）
    if (!detailed && this.def.simulation.control_runs && ["give_up", "abandoned", "max_steps"].includes(r.episode.end ?? "") && item?.detailed_steps.length) {
      const other = [...this.world.employees.values()].find((x) => x.id !== e.id && x.llm_active && targetRole(x) === targetRole(e) && x.status === "active");
      if (other) {
        const crec = { id: `${rec.id}c`, employee: other.id, goal: rec.goal, work_item: rec.work_item, requested_at: this.clock.now, claims: [] as string[] };
        this.world.work.push(crec);
        await this.runWork(other, crec, item.detailed_steps);
      }
    }
  }

  /**
   * 対象側で発生した LLM 費用（cost_sources）を台帳に載せる（月額予算に含める）。
   * 取得できるのは累計なので、前回との差分を記録する。
   */
  private async pollCosts(): Promise<void> {
    for (const src of this.deps.targetDef.cost_sources) {
      const p = src.polling;
      const admin = [...this.world.employees.values()].find((x) => x.role === "executive" || x.role === "head");
      const api = (admin && this.api.get(admin.id)) ?? this.target.sessions.anon!;
      try {
        const r = await api.request(p.method, String(render(p.url, this.ctx)));
        const usdPath = p.extract.usd ?? p.extract.usd_micros;
        if (!usdPath || r.status >= 400) continue;
        let total = Number(jsonPath(r.json, usdPath) ?? 0);
        if (p.extract.usd_micros && !p.extract.usd) total /= 1_000_000;
        const prev = this.costSeen.get(p.name) ?? total;
        this.costSeen.set(p.name, total);
        if (total > prev) this.deps.llm.recordExternal(this.runId, "target_llm", total - prev, "target_llm", p.name);
      } catch {
        /* 取れなければ見積もりで代替（fallback_estimate は scenario 側で扱う） */
      }
    }
  }

  /** 対象のイベントソースをポーリングし、社員を起こす（Webhook が無い対象はポーリング。design §8）。 */
  private async pollTarget(): Promise<void> {
    for (const src of this.deps.targetDef.events) {
      if (!("polling" in src)) continue;
      for (const e of this.world.employees.values()) {
        const api = this.api.get(e.id);
        if (!api || e.status === "resigned") continue;
        // 通知の取得は観測の基盤（利用者の操作ではない）なので、セッションが切れていれば黙って入り直す
        const sess = this.sessions.get(e.id);
        if (sess) {
          await sess.goto(this.deps.targetDef.actor.start_url ?? "/").catch(() => {});
          await sess.reloginIfNeeded(false).catch(() => false);
        }
        const evs = await this.target.poll(src.polling.name, { ...this.empCtx(e), self: e.id }, api).catch(() => []);
        for (const pe of evs) {
          this.sim("target.event", { employee: e.id, type: pe.type, key: pe.key });
          if (e.llm_active) this.queue.push({ at: this.clock.now, kind: pe.type, employee: e.id, data: { item: pe.item, source: pe.source } });
          else if (this.deps.targetDef.npc_actions.approve) {
            // NPC の承認は規則で遅延させて API で行う（休暇中なら止まる → 停滞として観測される）
            const delay = (e.role === "head" ? 6 : 3) * 3600_000;
            this.queue.push({ at: this.clock.now + delay, kind: "npc.approve", employee: e.id, data: { item: pe.item } });
          }
        }
      }
    }
  }

  private async npcAction(ev: SimEvent): Promise<void> {
    const e = ev.employee ? this.world.employees.get(ev.employee) : undefined;
    if (!e) return;
    if (!this.world.isAvailable(e.id, this.clock.now) || !this.clock.isWorkingTime()) {
      this.queue.push({ ...ev, at: this.clock.nextBusinessStart(this.clock.now + 3600_000) + 3600_000 });
      return;
    }
    const step = this.deps.targetDef.npc_actions[ev.kind.slice(4)];
    const api = this.api.get(e.id);
    if (!step || !api) return;
    await runHttp(step, this.deps.targetDef, { ...this.empCtx(e), item: ev.data.item }, { ...this.target.sessions, self: api }).catch((err) => this.log(`NPC 操作に失敗: ${(err as Error).message}`));
    this.sim("npc.action", { employee: e.id, action: ev.kind, item: ev.data.item });
  }

  /** 組織イベント（入社・異動・退職・休暇・復帰）。世界の状態と対象の両方に反映する（design §5.7）。 */
  private async orgEvent(ev: SimEvent): Promise<void> {
    const w = this.world;
    const kind = ev.kind.slice(4);
    const e = typeof ev.data.employee === "string" ? w.byName(ev.data.employee) : undefined;
    let hire: { id: string; event: Record<string, unknown> } | undefined;
    if (kind === "leave" && e) {
      const days = Number(ev.data.days ?? 2);
      const until = this.clock.addBusinessDays(this.clock.now, days);
      w.leaveUntil.set(e.id, until);
      e.status = "on_leave";
      await this.target.orgChange("leave", this.empCtx(e)).catch(() => {});
      this.queue.push({ at: until, kind: "org.return", data: { employee: e.persona.identity.name } });
    } else if (kind === "return" && e) {
      e.status = "active";
      w.leaveUntil.delete(e.id);
    } else if (kind === "transfer" && e) {
      const to = typeof ev.data.department === "string" ? findDepartment(this.bp.company, ev.data.department) : undefined;
      if (!to) {
        this.log(`異動先の部署「${String(ev.data.department ?? "")}」が会社定義に無いため、異動を見送る`);
        return;
      }
      const head = [...w.employees.values()].find((x) => x.department_key === to.key && x.role === "head" && x.status !== "resigned");
      e.department = to.label;
      e.department_key = to.key;
      e.target_role = targetRoleOf(to.key, to.def, e.role);
      e.responsibilities = [...(e.role === "head" ? to.def.head_responsibilities : to.def.responsibilities)];
      e.knowledge = [...new Set([...e.knowledge, ...to.def.knowledge])]; // 前の部署で知ったことは忘れない
      e.manager_id = head?.id ?? e.manager_id;
      await this.target.orgChange("transfer", this.empCtx(e));
    } else if (kind === "hire") {
      hire = this.prepareHire(ev.data);
      if (!hire) return;
    } else if (kind === "resign" && e) {
      e.status = "resigned";
      await this.target.orgChange("resign", this.empCtx(e));
      await this.sessions.get(e.id)?.close();
      this.sessions.delete(e.id);
      this.api.delete(e.id);
    }
    // 業務カタログで on: [org.<種類>] とした業務を、担当できる社員 1 人に発生させる（例: 入社 → アカウントの用意）
    const subject = e?.persona.identity.name ?? String(ev.data.name ?? "");
    const dept = e?.department ?? (hire?.event.department as string | undefined) ?? (typeof ev.data.department === "string" ? ev.data.department : "");
    for (const it of this.deps.targetDef.work_catalog.filter((c) => c.on.includes(ev.kind))) {
      const owner = [...w.employees.values()].find((x) => x.status === "active" && x.id !== e?.id && canHandle(x, it));
      if (!owner) continue;
      this.queue.push({ at: this.clock.now, kind: "work.item", employee: owner.id, data: { item: it.id, subject, department: dept, event: hire?.event ?? {}, hire: hire?.id } });
      if (hire) this.pendingHires.get(hire.id)!.owner = owner.id;
      this.sim("work.triggered", { employee: owner.id, name: owner.persona.identity.name, item: it.id, on: ev.kind, subject });
    }
    this.sim(`org.${kind}`, { employee: e?.id ?? hire?.id, data: ev.data });
    // 入社の手続きを担当できる人がいなければ、ターゲット定義の API で代行する
    if (hire && !this.pendingHires.get(hire.id)?.owner) await this.settleHire(hire.id, false, "入社の手続きを担当できる社員がいない");
    // 関係者に知らせる（本人の上長と、組織イベントを扱う業務の担当者）
    const handlers = [...w.employees.values()].filter((x) => x.status === "active" && this.deps.targetDef.work_catalog.some((c) => c.on.some((o) => o.startsWith("org.")) && canHandle(x, c)));
    const notify = [...new Map([e ? w.manager(e) : undefined, ...handlers].filter((x): x is Employee => !!x && x.id !== e?.id).map((x) => [x.id, x])).values()];
    for (const n of notify) w.deliver({ at: this.clock.now, from: "system", to: n.id, text: `${subject} の${{ leave: "休暇", return: "復帰", transfer: "異動", resign: "退職", hire: "入社" }[kind] ?? kind}が決まりました${kind === "transfer" && dept ? `（${dept}へ）` : ""}`, kind: "system" });
  }

  /** 入社者を作る（まだ社員には加えない）。担当者の業務に渡す事実（event）も返す。 */
  private prepareHire(data: Record<string, unknown>): { id: string; event: Record<string, unknown> } | undefined {
    const to = typeof data.department === "string" ? findDepartment(this.bp.company, data.department) : undefined;
    if (!to) {
      this.log(`入社先の部署「${String(data.department ?? "")}」が会社定義に無いため、入社を見送る`);
      return undefined;
    }
    const w = this.world;
    const n = Math.max(0, ...[...w.employees.keys(), ...this.pendingHires.keys()].map((k) => Number(k.replace(/\D/g, "")) || 0)) + 1;
    const id = `emp${n}`;
    const head = [...w.employees.values()].find((x) => x.department_key === to.key && x.role === "head" && x.status !== "resigned");
    const title = typeof data.title === "string" ? data.title : "一般社員";
    const name = typeof data.name === "string" ? data.name : `新入社員 ${n}`;
    const e = buildEmployee({ def: this.bp.company, slug: this.bp.slug, rng: this.rng.fork(id), id, name, dept: to.key, d: to.def, title, role: "member", manager: head?.id });
    e.hired_on = toIsoJst(this.clock.now);
    this.pendingHires.set(id, { employee: e });
    // 担当者がその日のうちに用意しなければ、終業前に API で代行する
    this.queue.push({ at: Math.max(this.clock.now + 60_000, atJst(this.clock.now, this.clock.endHour) - 5 * 60_000), kind: "hire.settle", data: { hire: id } });
    const event = { name, username: e.username, password: e.password, department: e.department, title, role: e.target_role, manager: head?.persona.identity.name ?? "", manager_username: head?.username ?? "" };
    return { id, event };
  }

  /**
   * 入社を確定する。担当者が画面で用意したと考えたなら、そのアカウントで実際にログインして確かめる。
   * 入れなければ（または担当者が用意しなかったら）ターゲット定義の org_changes.hire（API）で代行する。
   * 確定した入社者は社員に加わり、翌営業日から働く。
   */
  private async settleHire(id: string, byUi: boolean, reason: string): Promise<void> {
    const h = this.pendingHires.get(id);
    if (!h) return; // 確定済み
    this.pendingHires.delete(id);
    const e = h.employee;
    let via: "ui" | "api" | undefined;
    if (byUi && (await this.ensureSession(e).then(() => true, () => false))) via = "ui";
    else {
      if (byUi) reason = "担当者は用意できたと考えたが、そのユーザー名と初期パスワードでログインできなかった";
      if (this.deps.targetDef.provisioning?.org_changes.hire?.length) {
        try {
          await this.target.orgChange("hire", this.empCtx(e));
          via = "api";
        } catch (err) {
          reason += ` / API での代行にも失敗: ${(err as Error).message.slice(0, 120)}`;
        }
      } else reason += " / ターゲット定義に org_changes.hire が無いため代行できない";
    }
    if (!via) {
      this.sim("org.hire.failed", { employee: e.id, name: e.persona.identity.name, owner: h.owner, reason });
      this.log(`入社 ${e.persona.identity.name} を確定できなかった: ${reason}`);
      return;
    }
    this.world.addEmployee(e);
    this.sim("org.hire.done", { employee: e.id, name: e.persona.identity.name, department: e.department, via, owner: h.owner, reason: via === "ui" ? "" : reason });
    if (via === "api") await this.ensureSession(e).catch((err) => this.log(`ログイン失敗 ${e.username}: ${(err as Error).message}`));
    // 翌営業日から働く
    for (let di = this.dayIndex + 1; di < this.days.length; di++) this.scheduleDay(e, this.days[di]!, di);
  }

  async teardown(): Promise<void> {
    for (const s of this.sessions.values()) await s.close();
    this.sessions.clear();
    if (this.deps.targetDef.provisioning?.tenants.after_run === "delete") await this.target.teardown(this.ctx).catch(() => {});
  }
}

function rank(e: Employee): number {
  return e.role === "executive" ? 0 : e.role === "head" ? 1 : 2;
}

function poisson(lambda: number, rng: Rng): number {
  const L = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rng.next();
  } while (p > L && k < 50);
  return k - 1;
}

function describeEvent(ev: SimEvent, catalog: WorkItem[]): string {
  if (ev.kind === "day.start") return "始業";
  if (ev.kind === "work.item") {
    const about = ev.data.subject ? `（対象: ${String(ev.data.subject)}${ev.data.department ? `・${String(ev.data.department)}` : ""}）` : "";
    return `業務が発生: ${catalog.find((c) => c.id === ev.data.item)?.description ?? String(ev.data.description ?? ev.data.item)}${about}`;
  }
  if (ev.kind.startsWith("approval.request")) return "承認依頼が届いた";
  if (ev.kind === "chat.dm") return "チャットが届いた";
  if (ev.kind === "timer") return String(ev.data.reason ?? "予定の時刻");
  return ev.kind;
}
