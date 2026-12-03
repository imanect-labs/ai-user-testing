import type { PersonaBehavior } from "@aut/core";
import { Rng } from "@aut/core";

/**
 * 行動モデル（design §3.3）。係数の初期値はすべて仮置きで、verification-strategy §3.6 の手順で較正する。
 * 文献値があるのは折れ点（1 秒・10 秒）と比率だけ（research/05 §8.3）。
 */
export const PATIENCE_COEF = {
  k1_stall: 6,
  k2_wait: 1.5,
  k3_error: 10,
  gamma: 1,
  k4_back: 4,
  k5_progress: 4,
  k6_miss_expect: 8,
  h0: 0.02,
  tau: 25,
};

/** 待ち時間のコスト（区分線形。Nielsen の 1 秒・10 秒。進捗表示があれば半分）。 */
export function waitCost(seconds: number, feedback: boolean): number {
  let c: number;
  if (seconds <= 1) c = 0;
  else if (seconds <= 10) c = seconds - 1;
  else c = 9 + 3 * (seconds - 10);
  return feedback ? c * 0.5 : c;
}

export interface PatienceSignals {
  stall: boolean;
  waitSeconds: number;
  feedback: boolean;
  error: boolean;
  back: boolean;
  progress: boolean;
  missExpect: boolean;
}

export class PatienceModel {
  value: number;
  private errors = 0;
  constructor(private readonly b: PersonaBehavior, importance: number, private readonly rng: Rng) {
    this.value = b.patience_base * (0.8 + 0.4 * importance);
  }

  /** 1 ステップ分の更新。戻り値: 離脱するか。 */
  update(s: PatienceSignals): { abandon: boolean; delta: number } {
    const c = PATIENCE_COEF;
    if (s.error) this.errors++;
    const loss =
      c.k1_stall * (s.stall ? 1 : 0) +
      c.k2_wait * waitCost(s.waitSeconds, s.feedback) +
      c.k3_error * (s.error ? 1 : 0) * (1 + c.gamma * Math.max(0, this.errors - 1)) +
      c.k4_back * (s.back ? 1 : 0) +
      c.k6_miss_expect * (s.missExpect ? 1 : 0);
    const delta = -loss / this.b.self_efficacy + c.k5_progress * (s.progress ? 1 : 0);
    this.value += delta;
    if (this.value <= 0) return { abandon: true, delta };
    const h0 = c.h0 * (this.b.frustration_style === "resign" ? 2 : 1);
    const hazard = h0 * Math.exp(-this.value / c.tau);
    return { abandon: this.rng.next() < hazard, delta };
  }
}

/** クリック点のずれ（σ0 ≈ 5.8 CSS px。24px のターゲットで 1 次元の外れ約 4%）。 */
export const SIGMA0 = 24 / 4.133;

export function clickPoint(
  box: { x: number; y: number; w: number; h: number },
  b: PersonaBehavior,
  rng: Rng,
  lambda = 0.2,
): { x: number; y: number; jittered: boolean } {
  const cx = box.x + box.w / 2;
  const cy = box.y + box.h / 2;
  if (b.input === "keyboard_only" || rng.next() >= lambda) return { x: cx, y: cy, jittered: false };
  const sigma = SIGMA0 * b.motor_sigma * (1 + b.haste) * (b.input === "touch" ? 1.8 : 1);
  return { x: cx + rng.normal() * sigma, y: cy + rng.normal() * sigma, jittered: true };
}

/** JIS 配列の隣接キー（置換の誤字用。主要な英字のみ）。 */
const ADJ: Record<string, string> = {
  a: "qwsz", s: "awedxz", d: "serfcx", f: "drtgvc", g: "ftyhbv", h: "gyujnb", j: "huikmn", k: "jiolm", l: "kop",
  q: "wa", w: "qase", e: "wsdr", r: "edft", t: "rfgy", y: "tghu", u: "yhji", i: "ujko", o: "iklp", p: "ol",
  z: "asx", x: "zsdc", c: "xdfv", v: "cfgb", b: "vghn", n: "bhjm", m: "njk",
  "1": "2q", "2": "13w", "3": "24e", "4": "35r", "5": "46t", "6": "57y", "7": "68u", "8": "79i", "9": "80o", "0": "9p",
};

/** 入力の誤字（未修正の誤り率 e、置換:脱字:挿入 = 0.53:0.26:0.21。Dhakal 2018）。日本語文字には適用しない。 */
export function injectTypos(text: string, b: PersonaBehavior, rng: Rng): { text: string; injected: string[] } {
  const e = b.typing.error_rate * (b.it_skill <= 2 ? 2 : 1);
  const out: string[] = [];
  const injected: string[] = [];
  for (const ch of text) {
    const low = ch.toLowerCase();
    if (ADJ[low] && rng.next() < e) {
      const r = rng.next();
      if (r < 0.53) {
        const alt = rng.pick(ADJ[low]!.split(""));
        out.push(ch === low ? alt : alt.toUpperCase());
        injected.push(`置換 ${ch}→${alt}`);
      } else if (r < 0.79) {
        injected.push(`脱字 ${ch}`);
      } else {
        out.push(ch, ch);
        injected.push(`挿入 ${ch}`);
      }
    } else out.push(ch);
  }
  return { text: out.join(""), injected };
}

/** 入力のゆらぎ（日本の利用者に現実的な値）。数値に桁区切りや全角を混ぜる。 */
export function realisticVariant(text: string, b: PersonaBehavior, rng: Rng): { text: string; variant?: string } {
  if (/^\d{4,}$/.test(text) && rng.next() < (b.it_skill <= 2 ? 0.5 : 0.2)) {
    const r = rng.next();
    if (r < 0.5) return { text: Number(text).toLocaleString("ja-JP"), variant: "桁区切りのカンマ" };
    return { text: text.replace(/[0-9]/g, (d) => String.fromCharCode(d.charCodeAt(0) + 0xfee0)), variant: "全角数字" };
  }
  return { text };
}

/** ラプス: 任意に見える必須手順を省く確率。 */
export function lapseProbability(b: PersonaBehavior): number {
  return b.it_skill <= 2 ? 0.08 : b.haste > 0.5 ? 0.06 : 0.02;
}

export function readingFactor(b: PersonaBehavior): number {
  return b.reading === "skim" ? 1 : b.reading === "thorough" ? 3 : 2;
}
