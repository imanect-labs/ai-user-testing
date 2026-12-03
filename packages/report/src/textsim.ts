import { sha256, type Cluster } from "@aut/core";

/**
 * 重複候補の抽出に使う、日本語向けの軽量な語彙検索（design §9.2-2, research/04 §3）。
 * 日本語は分かち書きの代わりに文字 bigram、英数字は単語単位で索引する。
 */

const ASCII_WORD = /[a-z0-9_]+/g;

export function normalizeText(s: string): string {
  return s.normalize("NFKC").toLowerCase();
}

/** 文字 bigram（非 ASCII の連続部分）＋英数字の単語。 */
export function tokenize(text: string): string[] {
  const t = normalizeText(text);
  const out: string[] = [];
  for (const m of t.matchAll(ASCII_WORD)) if (m[0].length >= 2 || /\d/.test(m[0])) out.push(m[0]);
  // 文字・数字以外（記号・空白・ASCII）で区切った非 ASCII の連続部分
  for (const run of t.split(/[\x00-\x7f]|[^\p{L}\p{N}]/u)) {
    const chars = [...run];
    if (chars.length === 0) continue;
    if (chars.length === 1) {
      out.push(chars[0]!);
      continue;
    }
    for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i]! + chars[i + 1]!);
  }
  return out;
}

export interface Bm25Hit<T> {
  id: string;
  score: number;
  item: T;
}

/** Okapi BM25（k1=1.2, b=0.75）。 */
export class Bm25Index<T = unknown> {
  private readonly docs: { id: string; item: T; tf: Map<string, number>; len: number }[] = [];
  private readonly df = new Map<string, number>();
  private totalLen = 0;

  constructor(
    private readonly k1 = 1.2,
    private readonly b = 0.75,
  ) {}

  get size(): number {
    return this.docs.length;
  }

  add(id: string, text: string, item: T): void {
    const toks = tokenize(text);
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    this.docs.push({ id, item, tf, len: toks.length });
    this.totalLen += toks.length;
  }

  search(query: string, k = 10): Bm25Hit<T>[] {
    const n = this.docs.length;
    if (n === 0) return [];
    const avg = this.totalLen / n || 1;
    const q = [...new Set(tokenize(query))];
    const hits: Bm25Hit<T>[] = [];
    for (const d of this.docs) {
      let score = 0;
      for (const t of q) {
        const f = d.tf.get(t);
        if (!f) continue;
        const df = this.df.get(t) ?? 0;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        score += (idf * f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * d.len) / avg));
      }
      if (score > 0) hits.push({ id: d.id, score, item: d.item });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, k);
  }
}

// ---- 指紋（英数字 1 語。例 autfp7c3e9a12b4） ----

export const FINGERPRINT_RE = /\bautfp[0-9a-f]{10}\b/;
const FINGERPRINT_RE_G = /\bautfp[0-9a-f]{10}\b/g;

export function isFingerprint(s: string | undefined): s is string {
  return !!s && /^autfp[0-9a-f]{10}$/.test(s);
}

/** 要素名から件数・日付などの数字を除く（「承認待ち (3)」→「承認待ち」）。research/04 §3.3 */
export function normalizeElement(el: string | undefined): string {
  if (!el) return "";
  return normalizeText(el)
    .replace(/\d+/g, "")
    .replace(/[()（）[\]［］:：/／-]+\s*[()（）[\]［］]*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function computeFingerprint(parts: string[]): string {
  return "autfp" + sha256(parts.map((p) => normalizeText(p).trim()).join("\u001f")).slice(0, 10);
}

/**
 * クラスタの指紋。分析が付けた指紋（autfp＋16 進 10 桁）があればそれを使い、無ければ
 * 「正規化ルート＋要素（数字除去）」から作る。決定的シグナルは正規化問題文も含めて厳密にする。
 * 分類は揺れるので指紋に入れない（research/04 §3.3）。
 */
export function fingerprintOf(c: Pick<Cluster, "fingerprint" | "route" | "element" | "normalized" | "deterministic">): string {
  if (isFingerprint(c.fingerprint)) return c.fingerprint;
  const parts = [c.route, normalizeElement(c.element)];
  if (c.deterministic) parts.push(c.normalized.replace(/\d+/g, "#"));
  return computeFingerprint(parts);
}

/** 本文中の最初の指紋。 */
export function extractFingerprint(body: string | undefined): string | undefined {
  return body ? FINGERPRINT_RE.exec(body)?.[0] : undefined;
}

export function extractFingerprints(body: string | undefined): string[] {
  return body ? [...new Set(body.match(FINGERPRINT_RE_G) ?? [])] : [];
}
