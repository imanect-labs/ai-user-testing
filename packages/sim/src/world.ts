import { z } from "zod";
import type { CompanyBlueprint, Employee } from "@aut/core";

/**
 * 世界の状態と Game Master（design §5.6）。社員は世界に直接作用できず、意図を GM に出す。
 * GM は LLM に結果を決めさせない「型付きの決定的リゾルバ」。接地変数（在籍・休暇・受信箱・業務キュー）はコードで持つ。
 */
export const Intent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("work"), goal: z.string(), work_item: z.string().optional(), importance: z.number().min(0).max(1).optional() }),
  z.object({ type: z.literal("message"), to: z.string(), text: z.string() }),
  z.object({ type: z.literal("reply"), to: z.string(), text: z.string() }),
  z.object({ type: z.literal("request"), to: z.string(), text: z.string() }), // 依頼・承認のお願い
  z.object({ type: z.literal("defer"), until_hours: z.number().min(0.25).max(72), reason: z.string() }),
  z.object({ type: z.literal("ignore"), reason: z.string() }),
  z.object({ type: z.literal("take_leave"), days: z.number().int().min(1).max(10), reason: z.string() }),
  z.object({ type: z.literal("fallback"), channel: z.string(), reason: z.string() }),
]);
export type Intent = z.infer<typeof Intent>;

export interface Message {
  id: string;
  at: number;
  from: string;
  to: string;
  text: string;
  kind: "dm" | "request" | "system" | "target";
  read: boolean;
}

export interface WorkRecord {
  id: string;
  employee: string;
  goal: string;
  work_item?: string;
  requested_at: number;
  started_at?: number;
  finished_at?: number;
  end?: string;
  episode_id?: string;
  claims: string[];
}

export class World {
  readonly employees = new Map<string, Employee>();
  inbox = new Map<string, Message[]>();
  pending = new Map<string, string[]>(); // 受け流したイベント（次の起床でダイジェスト）
  busyUntil = new Map<string, number>();
  leaveUntil = new Map<string, number>();
  work: WorkRecord[] = [];
  fallbacks: { employee: string; at: number; channel: string; reason: string }[] = [];
  msgSeq = 0;

  constructor(readonly blueprint: CompanyBlueprint) {
    for (const e of blueprint.employees) {
      this.employees.set(e.id, e);
      this.inbox.set(e.id, []);
    }
  }

  /** 社員を加える（シミュレーション中の入社）。 */
  addEmployee(e: Employee): void {
    this.employees.set(e.id, e);
    if (!this.inbox.has(e.id)) this.inbox.set(e.id, []);
  }

  byName(name: string): Employee | undefined {
    // 「営業部/一般社員#2」のような指定（部署/役職#番号。部署は表示名でも会社定義のキーでもよい）も受け付ける（強制イベント用）
    const sel = name.match(/^([^/#]+)\/([^#]+)(?:#(\d+))?$/);
    if (sel) {
      const hits = [...this.employees.values()].filter((e) => (e.department === sel[1] || e.department_key === sel[1]) && e.title === sel[2]);
      return hits[Number(sel[3] ?? "1") - 1];
    }
    const n = name.replace(/\s/g, "");
    return [...this.employees.values()].find((e) => e.persona.identity.name.replace(/\s/g, "") === n || e.persona.identity.name.replace(/\s/g, "").startsWith(n) || e.id === name);
  }

  manager(e: Employee): Employee | undefined {
    return e.manager_id ? this.employees.get(e.manager_id) : undefined;
  }

  directory(): string {
    return [...this.employees.values()]
      .filter((e) => e.status !== "resigned")
      .map((e) => `${e.persona.identity.name}（${e.department}・${e.title}${e.status === "on_leave" ? "・休暇中" : ""}）`)
      .join("、");
  }

  deliver(m: Omit<Message, "id" | "read">): Message {
    const msg: Message = { ...m, id: `m${++this.msgSeq}`, read: false };
    this.inbox.get(m.to)?.push(msg);
    return msg;
  }

  unread(id: string): Message[] {
    return (this.inbox.get(id) ?? []).filter((m) => !m.read);
  }

  markRead(id: string): void {
    for (const m of this.inbox.get(id) ?? []) m.read = true;
  }

  isAvailable(id: string, at: number): boolean {
    const e = this.employees.get(id);
    if (!e || e.status === "resigned") return false;
    if ((this.leaveUntil.get(id) ?? 0) > at) return false;
    return true;
  }

  toJSON() {
    return {
      employees: [...this.employees.values()],
      inbox: [...this.inbox.entries()],
      pending: [...this.pending.entries()],
      busyUntil: [...this.busyUntil.entries()],
      leaveUntil: [...this.leaveUntil.entries()],
      work: this.work,
      fallbacks: this.fallbacks,
      msgSeq: this.msgSeq,
    };
  }

  static restore(bp: CompanyBlueprint, s: ReturnType<World["toJSON"]>): World {
    const w = new World({ ...bp, employees: s.employees });
    w.inbox = new Map(s.inbox);
    w.pending = new Map(s.pending);
    w.busyUntil = new Map(s.busyUntil);
    w.leaveUntil = new Map(s.leaveUntil);
    w.work = s.work;
    w.fallbacks = s.fallbacks;
    w.msgSeq = s.msgSeq;
    return w;
  }
}

export type Resolution =
  | { kind: "episode"; record: WorkRecord }
  | { kind: "delivered"; to: string; message: Message; undeliverable?: string }
  | { kind: "timer"; at: number; reason: string }
  | { kind: "leave"; until: number }
  | { kind: "fallback" }
  | { kind: "noop"; reason: string };

/** 型付きの決定的リゾルバ。 */
export function resolveIntent(w: World, actor: Employee, intent: Intent, now: number, addHours: (ms: number, h: number) => number): Resolution {
  switch (intent.type) {
    case "work": {
      const rec: WorkRecord = { id: `w${w.work.length + 1}`, employee: actor.id, goal: intent.goal, work_item: intent.work_item, requested_at: now, claims: [] };
      w.work.push(rec);
      return { kind: "episode", record: rec };
    }
    case "message":
    case "reply":
    case "request": {
      const to = w.byName(intent.to);
      if (!to) return { kind: "noop", reason: `宛先「${intent.to}」が社内にいない` };
      // 退職者には届かない。休暇中の人には届くが、起床しない（停滞として Observer が検知する）
      if (to.status === "resigned") return { kind: "noop", reason: `${to.persona.identity.name} は退職済み` };
      const message = w.deliver({ at: now, from: actor.id, to: to.id, text: intent.text, kind: intent.type === "request" ? "request" : "dm" });
      return { kind: "delivered", to: to.id, message, undeliverable: w.isAvailable(to.id, now) ? undefined : "休暇中" };
    }
    case "defer":
      return { kind: "timer", at: addHours(now, intent.until_hours), reason: intent.reason };
    case "ignore":
      return { kind: "noop", reason: intent.reason };
    case "take_leave": {
      const until = addHours(now, intent.days * 24);
      w.leaveUntil.set(actor.id, until);
      actor.status = "on_leave";
      return { kind: "leave", until };
    }
    case "fallback":
      w.fallbacks.push({ employee: actor.id, at: now, channel: intent.channel, reason: intent.reason });
      return { kind: "fallback" };
  }
}
