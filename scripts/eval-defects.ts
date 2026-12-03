// 欠陥カタログとの照合（verification-strategy §2.3）。
// 寛容な照合: 候補を文面の類似度で絞り、LLM が提示順を入れ替えて 2 回判定（割れたら不一致）。LLM が無ければキーワード照合だけ。
// 実行: pnpm exec tsx scripts/eval-defects.ts <storageDir> <runId> [configPath profile]
import { z } from "zod";
import { readYaml, type Cluster } from "../packages/core/src/index.ts";
import { Store } from "../packages/store/src/index.ts";
import { similarity } from "../packages/analysis/src/index.ts";
import { openContext } from "../apps/cli/src/context.ts";
import type { Llm } from "../packages/runtime/src/index.ts";

interface Defect {
  id: string;
  category: string;
  title: string;
  description: string;
  route?: string;
  keywords?: unknown[];
}

const norm = (s: unknown) => String(s).normalize("NFKC").toLowerCase();

export function keywordScore(c: Cluster, d: Defect): number {
  const text = norm(`${c.title} ${c.normalized} ${c.element ?? ""}`);
  const kw = (d.keywords ?? []).filter((k) => text.includes(norm(k))).length;
  const route = d.route && c.route.startsWith(d.route) ? 1 : 0;
  return kw + route + similarity(`${c.title} ${c.normalized}`, `${d.title} ${d.description}`) * 4;
}

const Judge = z.object({ same: z.boolean(), reason: z.string() });

async function judge(llm: Llm, c: Cluster, d: Defect): Promise<boolean> {
  const ask = async (first: string, second: string) =>
    (await llm.complete({ role: "dedup", system: "2 つの記述が、同じ不具合・問題を指しているかを判定します。表現の違いは無視します。", prompt: `${first}\n\n${second}`, schema: Judge, schemaName: "match", temperature: 0, maxOutputTokens: 200 })).data.same;
  const a = `記述A（AI が見つけた課題）: ${c.title}\n${c.normalized}`;
  const b = `記述B（仕込んだ欠陥 ${d.id}）: ${d.title}\n${d.description}`;
  const [r1, r2] = await Promise.all([ask(a, b), ask(b.replace("記述B", "記述A"), a.replace("記述A", "記述B"))]);
  return r1 && r2;
}

const [, , dir, runId, configPath, profile] = process.argv;
if (!dir || !runId) throw new Error("usage: eval-defects.ts <storageDir> <runId> [configPath profile]");
const store = new Store(dir);
const llm = configPath ? openContext(configPath, profile).llm : undefined;
const defects = (readYaml("fixtures/mikan-works/defects.yaml") as { defects: Defect[] }).defects;
const rows: Record<string, unknown>[] = [];
for (const c of store.clusters(runId)) {
  const cands = defects.map((d) => ({ d, s: keywordScore(c, d) })).sort((a, b) => b.s - a.s).slice(0, 3);
  // 寛容: キーワード・ルート・文面の類似度。厳格: LLM が提示順を入れ替えた 2 回とも同一と判定
  const lenient = (cands[0]?.s ?? 0) >= 2 ? cands[0]!.d.id : "-";
  let strict = "-";
  if (llm) for (const { d } of cands) if (await judge(llm, c, d)) { strict = d.id; break; }
  rows.push({ cluster: c.title.slice(0, 40), category: c.category, source: c.sources.join("+"), lenient, strict: llm ? strict : "(LLM なし)" });
}
console.table(rows);
for (const k of ["lenient", "strict"] as const) {
  const detected = new Set(rows.map((r) => r[k] as string).filter((m) => m && m !== "-" && !m.startsWith("(")));
  console.log(`${k === "lenient" ? "寛容" : "厳格"}: 検出した欠陥 ${[...detected].join(", ") || "なし"}（${detected.size} / ${defects.length}）、一致した課題 ${rows.filter((r) => detected.has(r[k] as string)).length} / ${rows.length}`);
}
