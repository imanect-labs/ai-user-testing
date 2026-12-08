import { Cron } from "croner";

/**
 * cron 式の解釈（croner）。自律モードのスケジュール（design §8・FR-9.1）。
 */

function cronOf(expr: string, tz: string): Cron {
  return new Cron(expr, { timezone: tz, paused: true });
}

/** cron 式とタイムゾーンが正しいか（誤りなら理由）。 */
export function validateCron(expr: string, tz: string): string | undefined {
  try {
    cronOf(expr, tz).nextRun(new Date());
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

/**
 * 前回確かめた時刻 `last`（含まない）から `now`（含む）までに過ぎた予定時刻のうち、最後のもの。無ければ undefined。
 * PC のスリープなどで何回分も過ぎていても 1 つにまとめる（溜まった回数分は流さない）。
 */
export function dueOccurrence(expr: string, tz: string, last: Date, now: Date): Date | undefined {
  const c = cronOf(expr, tz);
  let next = c.nextRun(last);
  if (!next || next.getTime() > now.getTime()) return undefined;
  // 過ぎた予定のうち最後のものまで進める（毎分の式で長く眠っていても上限で打ち切る）
  for (let i = 0; i < 100_000; i++) {
    const after = c.nextRun(next);
    if (!after || after.getTime() > now.getTime()) break;
    next = after;
  }
  return next;
}

/** 次の予定時刻（Web UI の「次に予定されたジョブ」）。 */
export function nextOccurrence(expr: string, tz: string, now: Date): Date | undefined {
  return cronOf(expr, tz).nextRun(now) ?? undefined;
}
