// 調査役の判定を正解ラベルと突き合わせる: pnpm exec tsx scripts/eval-investigation.ts <labels.yaml> [storageDir]
// 一致（strict: 正解と同じ / 許容: acceptable も含む）と、実害のある誤り（実在を誤検知とした・誤検知を実在とした）を出す。
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { Store } from "../packages/store/src/index.ts";
import { investigationKey, type StoredInvestigation } from "../packages/core/src/index.ts";

type Label = { fingerprint: string; label: string; acceptable?: string[]; title: string };
const def = parse(readFileSync(process.argv[2]!, "utf8")) as { run_id: string; labels: Label[] };
const store = new Store(process.argv[3] ?? "~/.aut");
const byFp = new Map(store.clusters(def.run_id).map((c) => [c.fingerprint, c] as const));
let strict = 0, ok = 0, missedReal = 0, noisyReal = 0, n = 0, usd = 0;
const rows: string[] = [];
for (const l of def.labels) {
  const c = byFp.get(l.fingerprint);
  const inv = c ? store.getKv<StoredInvestigation>(investigationKey(def.run_id, c.id)) : undefined;
  if (!inv) { rows.push(`| ${l.title} | ${l.label} | 未調査 | |`); continue; }
  n++;
  usd += inv.usd;
  const s = inv.verdict === l.label;
  const a = s || (l.acceptable ?? []).includes(inv.verdict);
  if (s) strict++;
  if (a) ok++;
  if (l.label === "real" && inv.verdict === "false_positive") missedReal++;
  if (l.label === "false_positive" && inv.verdict === "real") noisyReal++;
  rows.push(`| ${l.title} | ${l.label} | ${inv.verdict}（${inv.confidence.toFixed(2)}） | ${s ? "一致" : a ? "許容" : "不一致"} |`);
}
console.log(["| 課題 | 正解 | 調査役 | 判定 |", "| --- | --- | --- | --- |", ...rows].join("\n"));
console.log(`\n調べた ${n} / ${def.labels.length} 件。一致 ${strict}（${Math.round((strict / Math.max(1, n)) * 100)}%）、許容を含む一致 ${ok}（${Math.round((ok / Math.max(1, n)) * 100)}%）`);
console.log(`実害のある誤り: 実在を誤検知とした ${missedReal} 件、誤検知を実在とした ${noisyReal} 件。費用 $${usd.toFixed(4)}`);
