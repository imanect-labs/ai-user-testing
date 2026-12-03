import { z } from "zod";
import { type Cluster, type Episode, type Finding, newId, sha256 } from "@aut/core";
import type { Llm } from "@aut/runtime";

/** 照合用の正規化（NFKC、空白・記号を除く）。 */
export function normalizeText(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/[\s「」『』（）()【】、。，．,.:：・!！?？"'`]/g, "");
}

function bigrams(s: string): Set<string> {
  const n = normalizeText(s);
  const out = new Set<string>();
  for (let i = 0; i < n.length - 1; i++) out.add(n.slice(i, i + 2));
  return out;
}

export function similarity(a: string, b: string): number {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * 指紋は英数字 1 語（autfp + 10 hex）。分類コード・カテゴリは入れない（評価者間一致が低く、同じ問題で割れる。research/04 §1）。
 * 決定的シグナル由来はシグナル種別まで、LLM 由来は正規化したタイトルの要点で作る。
 */
export function fingerprint(f: Pick<Finding, "route" | "element" | "tags" | "title" | "source">): string {
  const sig = f.tags.find((t) => t.startsWith("signal:"));
  // a11y 自動検査の違反は、共通の部品・スタイルが原因のことが多いので、画面を跨いで規則ごとに束ねる
  if (sig?.startsWith("signal:axe:")) return `autfp${sha256(sig).slice(0, 10)}`;
  // 状態プローブの違反は、対象の行が違っても同じ不変条件の破れなので、プローブごとに束ねる
  const probe = f.tags.find((t) => t.startsWith("probe:"));
  if (probe) return `autfp${sha256(probe).slice(0, 10)}`;
  const key = sig ? `${f.route}|${normalizeText(f.element ?? "")}|${sig}` : `${f.route}|${normalizeText(f.element ?? "")}|${normalizeText(f.title).slice(0, 24)}`;
  return `autfp${sha256(key).slice(0, 10)}`;
}

const SameJudge = z.object({ same: z.boolean(), reason: z.string() });

async function judgeSame(llm: Llm, runId: string, a: Finding, b: Finding): Promise<boolean> {
  const ask = async (x: Finding, y: Finding) =>
    (
      await llm.complete({
        role: "dedup",
        system: "2 つの問題報告が、同じ原因・同じ箇所の同じ問題を指しているかを判定します。表現の違いは無視し、別の画面・別の症状なら別とします。",
        prompt: `問題P:\n${x.title}\n${x.symptom}\n（画面 ${x.route}、要素 ${x.element ?? "-"}）\n\n問題Q:\n${y.title}\n${y.symptom}\n（画面 ${y.route}、要素 ${y.element ?? "-"}）`,
        schema: SameJudge,
        schemaName: "same",
        runId,
        allocation: "analysis",
        temperature: 0,
        maxOutputTokens: 300,
      })
    ).data.same;
  // 提示順を入れ替えて 2 回。割れたら別扱い（統合しすぎない）
  const [r1, r2] = await Promise.all([ask(a, b), ask(b, a)]);
  return r1 && r2;
}

export interface ClusterOptions {
  episodes: Episode[];
  /** 画面（ルート）ごとの露出数を数えるための訪問記録 */
  populationWeight?: (personaId: string) => number;
  importance?: (episode: Episode) => number;
  maxDiameter?: number;
}

/** 所見をクラスタにまとめ、優先度を付ける（design §6-7, §6-8）。 */
export async function clusterFindings(llm: Llm | undefined, runId: string, findings: Finding[], opts: ClusterOptions): Promise<Cluster[]> {
  const kept = findings.filter((f) => !f.dropped);
  const groups: Finding[][] = [];
  const byFp = new Map<string, Finding[]>();
  for (const f of kept) {
    const fp = fingerprint(f);
    const arr = byFp.get(fp) ?? [];
    arr.push(f);
    byFp.set(fp, arr);
  }
  const reps: { fp: string; members: Finding[] }[] = [...byFp.entries()].map(([fp, members]) => ({ fp, members }));
  // LLM 所見どうしは、同じ画面で文面が近いものだけ候補にし、代表どうしを LLM で判定する
  for (const g of reps) {
    const rep = g.members[0]!;
    let merged = false;
    for (const target of groups) {
      const tr = target[0]!;
      if (rep.source !== "llm" || tr.source !== "llm") continue;
      if (rep.route !== tr.route && normalizeText(rep.element ?? "") !== normalizeText(tr.element ?? "")) continue;
      const sim = similarity(`${rep.title} ${rep.symptom}`, `${tr.title} ${tr.symptom}`);
      if (sim < 0.12) continue;
      const same = sim > 0.6 || (llm ? await judgeSame(llm, runId, rep, tr) : false);
      if (same && target.length < (opts.maxDiameter ?? 30)) {
        target.push(...g.members);
        merged = true;
        break;
      }
    }
    if (!merged) groups.push([...g.members]);
  }
  const epById = new Map(opts.episodes.map((e) => [e.id, e]));
  return groups.map((members) => {
    const rep = [...members].sort((a, b) => b.confidence - a.confidence)[0]!;
    const sevs = members.map((m) => m.severity).sort((a, b) => a - b);
    const votes = members.flatMap((m) => m.severity_votes);
    const spread = votes.length ? Math.max(...votes) - Math.min(...votes) : 0;
    const hitEpisodes = new Set(members.map((m) => m.episode_id));
    const exposed = opts.episodes.filter((e) => e.visited.includes(rep.route)).length || hitEpisodes.size;
    const exposure = Math.min(1, hitEpisodes.size / Math.max(1, exposed));
    const weight = Math.max(...members.map((m) => opts.populationWeight?.(m.persona_id) ?? 1));
    const importance = Math.max(...[...hitEpisodes].map((id) => opts.importance?.(epById.get(id)!) ?? 0.5));
    const severity = sevs[Math.floor(sevs.length / 2)]!;
    const cluster: Cluster = {
      id: newId("c"),
      fingerprint: fingerprint(rep),
      title: rep.title,
      category: rep.category,
      route: rep.route,
      element: rep.element,
      normalized: `${rep.route} ${rep.element ?? ""} ${rep.title} ${rep.symptom}`.slice(0, 600),
      finding_ids: members.map((m) => m.id),
      representative: rep.id,
      severity,
      severity_spread: spread,
      confidence: Math.max(...members.map((m) => m.confidence)),
      exposure_rate: Math.round(exposure * 100) / 100,
      archetypes: [...new Set(members.map((m) => m.archetype))],
      priority: Math.round(severity * exposure * weight * (0.5 + importance) * 100) / 100,
      sources: [...new Set(members.map((m) => m.source))],
      deterministic: members.some((m) => m.source !== "llm"),
      reproduced: members.some((m) => m.verification.reproduced === true) ? true : members.some((m) => m.verification.reproduced === false) ? false : undefined,
    };
    void runId;
    return cluster;
  });
}
