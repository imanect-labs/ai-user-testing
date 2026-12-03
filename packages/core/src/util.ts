import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import type { SecretRef } from "./config.ts";

export const nowIso = () => new Date().toISOString();

export function sha256(s: string | Buffer): string {
  return createHash("sha256").update(s).digest("hex");
}

/** 時刻順に並ぶ短い ID。 */
export function newId(prefix: string): string {
  const t = Date.now().toString(36);
  return `${prefix}_${t}${randomBytes(4).toString("hex")}`;
}

export function expandHome(p: string): string {
  return p.startsWith("~/") ? homedir() + p.slice(1) : p;
}

/** 秘密の参照を解決する。値はログ・プロンプトに出さないこと（NFR-SEC-2）。 */
export function resolveSecret(ref: SecretRef | string | undefined): string | undefined {
  if (ref === undefined) return undefined;
  if (typeof ref === "string") return ref;
  if ("env" in ref) return process.env[ref.env];
  return readFileSync(expandHome(ref.file), "utf8").trim();
}

/** 決定的な疑似乱数（mulberry32）。乱数ストリームを用途ごとに分けて使う。 */
export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0 || 0x9e3779b9;
  }
  next(): number {
    let t = (this.s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** 標準正規乱数（Box-Muller）。 */
  normal(): number {
    let u = 0;
    while (u === 0) u = this.next();
    const v = this.next();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  int(min: number, maxInclusive: number): number {
    return min + Math.floor(this.next() * (maxInclusive - min + 1));
  }
  pick<T>(xs: readonly T[]): T {
    if (xs.length === 0) throw new Error("pick from empty");
    return xs[Math.floor(this.next() * xs.length)] as T;
  }
  /** 重み付き選択。 */
  weighted<K extends string | number>(w: Record<K, number>): K {
    const entries = Object.entries(w) as [K, number][];
    const total = entries.reduce((a, [, v]) => a + v, 0);
    let r = this.next() * total;
    for (const [k, v] of entries) {
      r -= v;
      if (r <= 0) return k;
    }
    return entries[entries.length - 1]![0];
  }
  /** 指数分布（平均 mean）。 */
  exp(mean: number): number {
    return -Math.log(1 - this.next()) * mean;
  }
  /** 子ストリーム（用途名で分岐）。 */
  fork(name: string): Rng {
    let h = this.s;
    for (const c of name) h = Math.imul(h ^ c.charCodeAt(0), 2654435761);
    return new Rng(h >>> 0);
  }
}

/** 文字列から 32bit シード。 */
export function seedFrom(...parts: (string | number)[]): number {
  return parseInt(sha256(parts.join("|")).slice(0, 8), 16);
}

/** 秘密のマスキング（既知の値と典型パターン）。 */
export function maskSecrets(text: string, known: string[] = []): string {
  let out = text;
  for (const k of known) if (k && k.length >= 6) out = out.split(k).join("***");
  return out
    .replace(/(sk-[A-Za-z0-9_-]{16,})/g, "***")
    .replace(/(gh[pousr]_[A-Za-z0-9]{20,})/g, "***")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{16,}/g, "$1***");
}
