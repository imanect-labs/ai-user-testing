/**
 * 仮想時計（design §5.4）。日本時間・営業時間・土日祝を扱う。時刻は ms（UTC エポック）で持ち、表示は +09:00。
 */
const JST = 9 * 3600_000;

// 2026–2028 の日本の祝日（振替休日を含む主なもの）。足りなければ設定で追加できるようにする
const HOLIDAYS = new Set([
  "2026-01-01", "2026-01-12", "2026-02-11", "2026-02-23", "2026-03-20", "2026-04-29", "2026-05-04", "2026-05-05", "2026-05-06",
  "2026-07-20", "2026-08-11", "2026-09-21", "2026-09-22", "2026-09-23", "2026-10-12", "2026-11-03", "2026-11-23",
  "2027-01-01", "2027-01-11", "2027-02-11", "2027-02-23", "2027-03-21", "2027-03-22", "2027-04-29", "2027-05-03", "2027-05-04", "2027-05-05",
  "2027-07-19", "2027-08-11", "2027-09-20", "2027-09-23", "2027-10-11", "2027-11-03", "2027-11-23",
  "2028-01-01", "2028-01-10", "2028-02-11", "2028-02-23", "2028-03-20", "2028-04-29", "2028-05-03", "2028-05-04", "2028-05-05",
]);

export function jstDate(ms: number): string {
  return new Date(ms + JST).toISOString().slice(0, 10);
}

export function toIsoJst(ms: number): string {
  return new Date(ms + JST).toISOString().replace("Z", "+09:00").replace(/\.\d{3}/, "");
}

export function jstHour(ms: number): number {
  const d = new Date(ms + JST);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}

export function isBusinessDay(ms: number, extraHolidays: Set<string> = new Set()): boolean {
  const d = new Date(ms + JST);
  const dow = d.getUTCDay();
  const ds = jstDate(ms);
  return dow !== 0 && dow !== 6 && !HOLIDAYS.has(ds) && !extraHolidays.has(ds) && !(ds.slice(5) >= "12-29" || ds.slice(5) <= "01-03");
}

/** その日の JST hh:mm の時刻（ms）。 */
export function atJst(dayMs: number, hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  const d = jstDate(dayMs);
  return Date.parse(`${d}T${String(h).padStart(2, "0")}:${String(m ?? 0).padStart(2, "0")}:00+09:00`);
}

export class VirtualClock {
  now: number;
  readonly startHour: string;
  readonly endHour: string;
  /** 仮想時刻と実時刻の対応（design §5.4: すべてのイベントに記録する） */
  constructor(startIso: string, workingHours = "09:00-18:00") {
    this.now = Date.parse(startIso);
    [this.startHour, this.endHour] = workingHours.split("-") as [string, string];
  }
  iso(): string {
    return toIsoJst(this.now);
  }
  advance(ms: number): string {
    this.now += Math.max(0, ms);
    return this.iso();
  }
  set(ms: number): void {
    if (ms > this.now) this.now = ms;
  }
  isWorkingTime(ms = this.now): boolean {
    const h = jstHour(ms);
    const [sh, sm] = this.startHour.split(":").map(Number);
    const [eh, em] = this.endHour.split(":").map(Number);
    return isBusinessDay(ms) && h >= sh! + (sm ?? 0) / 60 && h < eh! + (em ?? 0) / 60;
  }
  /** 次の営業日の始業時刻（当日の始業前なら当日）。 */
  nextBusinessStart(from = this.now): number {
    let d = from;
    for (let i = 0; i < 30; i++) {
      const start = atJst(d, this.startHour);
      if (isBusinessDay(d) && start >= from) return start;
      d = atJst(d, "00:00") + 24 * 3600_000;
    }
    throw new Error("営業日が見つからない");
  }
  /** n 営業日後の同時刻。 */
  addBusinessDays(from: number, n: number): number {
    let d = from;
    let k = 0;
    while (k < n) {
      d += 24 * 3600_000;
      if (isBusinessDay(d)) k++;
    }
    return d;
  }
  businessDaysBetween(a: number, b: number): number {
    let n = 0;
    for (let d = atJst(a, "12:00") + 24 * 3600_000; d <= b; d += 24 * 3600_000) if (isBusinessDay(d)) n++;
    return n;
  }
}

/** 優先度付きイベントキュー（(仮想時刻, 優先度, 連番) 順）。 */
export interface SimEvent {
  at: number;
  priority: number;
  seq: number;
  kind: string; // 階層タグ: day.start / work.item / chat.dm / approval.request.* / org.* / timer / poll / probe / month.end
  employee?: string; // 宛先（起床させる社員）
  data: Record<string, unknown>;
}

export class EventQueue {
  private heap: SimEvent[] = [];
  private seq = 0;
  push(e: Omit<SimEvent, "seq" | "priority"> & { priority?: number }): void {
    const ev: SimEvent = { priority: 5, ...e, seq: this.seq++ };
    this.heap.push(ev);
    this.up(this.heap.length - 1);
  }
  peek(): SimEvent | undefined {
    return this.heap[0];
  }
  pop(): SimEvent | undefined {
    const top = this.heap[0];
    const last = this.heap.pop();
    if (this.heap.length && last) {
      this.heap[0] = last;
      this.down(0);
    }
    return top;
  }
  get size(): number {
    return this.heap.length;
  }
  toJSON(): SimEvent[] {
    return [...this.heap];
  }
  static from(events: SimEvent[]): EventQueue {
    const q = new EventQueue();
    for (const e of events) {
      q.heap.push(e);
      q.up(q.heap.length - 1);
      q.seq = Math.max(q.seq, e.seq + 1);
    }
    return q;
  }
  private less(a: SimEvent, b: SimEvent): boolean {
    return a.at !== b.at ? a.at < b.at : a.priority !== b.priority ? a.priority < b.priority : a.seq < b.seq;
  }
  private up(i: number): void {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(this.heap[i]!, this.heap[p]!)) break;
      [this.heap[i], this.heap[p]] = [this.heap[p]!, this.heap[i]!];
      i = p;
    }
  }
  private down(i: number): void {
    const n = this.heap.length;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < n && this.less(this.heap[l]!, this.heap[m]!)) m = l;
      if (r < n && this.less(this.heap[r]!, this.heap[m]!)) m = r;
      if (m === i) return;
      [this.heap[i], this.heap[m]] = [this.heap[m]!, this.heap[i]!];
      i = m;
    }
  }
}
