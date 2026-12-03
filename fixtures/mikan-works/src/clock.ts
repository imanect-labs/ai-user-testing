/** 注入可能な時計。シミュレータの仮想時刻に合わせられるよう、アプリ内の「現在」はすべてここを通す。 */
export class Clock {
  private fixed: (() => Date) | null;

  constructor(now?: () => Date) {
    this.fixed = now ?? null;
  }

  now(): Date {
    return this.fixed ? this.fixed() : new Date();
  }

  iso(): string {
    return this.now().toISOString();
  }

  /** 日本時間の日付（YYYY-MM-DD）。 */
  today(): string {
    return jstDate(this.now());
  }

  set(now: Date | (() => Date) | null): void {
    if (now === null) this.fixed = null;
    else if (now instanceof Date) {
      const t = new Date(now.getTime());
      this.fixed = () => t;
    } else this.fixed = now;
  }
}

export function jstDate(d: Date): string {
  return new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
}

export function jstDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(new Date(iso).getTime() + 9 * 3600_000).toISOString();
  return `${d.slice(0, 10)} ${d.slice(11, 16)}`;
}

export function daysBetween(fromIso: string, to: Date): number {
  return (to.getTime() - new Date(fromIso).getTime()) / 86_400_000;
}
