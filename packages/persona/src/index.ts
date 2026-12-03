import { z } from "zod";
import { type Episode, type Persona, type Step, Persona as PersonaSchema, PersonaBehavior, PersonaNarrative, Rng, newId } from "@aut/core";
import type { Llm } from "@aut/runtime";

export interface PersonaSpec {
  job: string;
  department?: string;
  title?: string;
  approval_role?: "requester" | "approver" | "admin" | "occasional";
  archetype?: string;
}

export interface Distribution {
  it_skill?: Record<string, number>;
  patience?: Record<string, number>; // low | mid | high
  reading?: Record<string, number>; // skim | normal | thorough
  input?: Record<string, number>;
  fallback_tool?: Record<string, number>;
}

const PATIENCE = { low: 60, mid: 100, high: 140 } as const;

/**
 * 段階 1: 行動パラメータ（B 層）をプログラムで決定的にサンプリングする（research/05 §8.1-3）。
 * 相関: it_skill が低いほど product_familiarity・self_efficacy が低く、流し読みになりやすい（弱い相関）。
 */
export function sampleBehavior(dist: Distribution, rng: Rng): z.infer<typeof PersonaBehavior> {
  const skill = Number(rng.weighted(dist.it_skill ?? { "1": 0.15, "2": 0.25, "3": 0.35, "4": 0.2, "5": 0.05 }));
  const pat = rng.weighted(dist.patience ?? { low: 0.3, mid: 0.5, high: 0.2 }) as keyof typeof PATIENCE;
  const readingDist = dist.reading ?? (skill <= 2 ? { skim: 0.6, normal: 0.35, thorough: 0.05 } : { skim: 0.3, normal: 0.5, thorough: 0.2 });
  const jitter = () => 0.85 + rng.next() * 0.3;
  return PersonaBehavior.parse({
    it_skill: skill,
    product_familiarity: Math.min(1, Math.max(0, (skill - 1) * 0.12 + rng.next() * 0.3)),
    reading: rng.weighted(readingDist),
    motor_sigma: Math.round((skill <= 2 ? 1.2 : 1) * jitter() * 100) / 100,
    input: rng.weighted(dist.input ?? { mouse: 0.9, keyboard_only: 0.05, zoom: 0.05 }),
    patience_base: Math.round(PATIENCE[pat] * jitter()),
    self_efficacy: Math.round((0.6 + skill * 0.12) * jitter() * 100) / 100,
    frustration_style: rng.weighted({ blame_system: 0.52, persevere: 0.28, resign: 0.15, self_blame: 0.05 }), // Lazar 2006 の比
    help_seeking: rng.weighted({ colleague: 0.6, manual: 0.25, give_up: 0.15 }),
    fallback_tool: rng.weighted(dist.fallback_tool ?? { excel: 0.5, paper: 0.1, verbal: 0.2, colleague: 0.1, none: 0.1 }),
    haste: Math.round(rng.next() * 0.8 * 100) / 100,
  });
}

const Narrative = z.object({
  name: z.string(),
  reading: z.string(),
  job_story: z.string(),
  familiar_tools: z.array(z.string()),
  mental_model: z.string(),
  tone: z.string(),
  katakana_comprehension: z.enum(["low", "mid", "high"]),
  self_intro: z.string(),
});

/**
 * 段階 2: 語り（C 層）を面接形式で LLM に書かせる（Park+ 2024: 面接形式で忠実度が上がる）。
 * 実在の人物・企業名は使わせない（NFR-DATA-2）。
 */
export async function writeNarrative(llm: Llm, spec: PersonaSpec, b: z.infer<typeof PersonaBehavior>, context: { industry?: string; seed: number }): Promise<z.infer<typeof Narrative>> {
  const r = await llm.complete({
    role: "persona_gen",
    system: "あなたは UX リサーチャーで、架空の社員への短い面接記録を作ります。実在の人物・企業・製品名は使わないでください（一般的な道具名はよい）。ステレオタイプ（性別・年齢による決めつけ）を避け、その人固有の経験・癖・過去の失敗談を具体的に書きます。",
    prompt: [
      `業種: ${context.industry ?? "一般企業"}、職種: ${spec.job}${spec.title ? `（${spec.title}）` : ""}${spec.department ? `、${spec.department}` : ""}`,
      `IT の得意さ: ${b.it_skill}/5、新しいシステムへの慣れ: ${b.product_familiarity.toFixed(2)}、読み方: ${b.reading}、忍耐: ${b.patience_base}、苛立ったとき: ${b.frustration_style}、困ったら: ${b.help_seeking}、代わりに使うもの: ${b.fallback_tool}`,
      `面接の質問: 「仕事でシステムを使うとき、何を一番片付けたいですか」「最近システムで困ったことは」「普段どんな道具を使っていますか」`,
      `この人の名前（日本人の架空の氏名・漢字）、読み、ジョブストーリー（〜のとき、〜したい、それによって〜）、使い慣れた道具、それによる思い込み（心的モデル）、話し方、カタカナ語の理解度、一人称の自己紹介（2〜3 文）を出してください。乱数の種: ${context.seed}`,
    ].join("\n"),
    schema: Narrative,
    schemaName: "persona_narrative",
    allocation: "persona",
    temperature: 1,
    maxOutputTokens: 800,
  });
  return r.data;
}

export async function generatePersonas(llm: Llm | undefined, specs: PersonaSpec[], dist: Distribution, opts: { seed: number; industry?: string }): Promise<Persona[]> {
  const rng = new Rng(opts.seed);
  const out: Persona[] = [];
  for (const [i, spec] of specs.entries()) {
    const behavior = sampleBehavior(dist, rng.fork(`p${i}`));
    let narrative = PersonaNarrative.parse({});
    let name = `社員${i + 1}`;
    let reading: string | undefined;
    if (llm) {
      const n = await writeNarrative(llm, spec, behavior, { industry: opts.industry, seed: opts.seed * 1000 + i });
      name = n.name;
      reading = n.reading;
      narrative = PersonaNarrative.parse({ job_story: n.job_story, familiar_tools: n.familiar_tools, mental_model: n.mental_model, tone: n.tone, katakana_comprehension: n.katakana_comprehension, self_intro: n.self_intro });
    }
    out.push(
      PersonaSchema.parse({
        id: newId("persona"),
        archetype: spec.archetype ?? `${spec.job}/IT${behavior.it_skill}`,
        identity: { name, reading, job: spec.job, title: spec.title, department: spec.department, approval_role: spec.approval_role ?? "requester" },
        behavior,
        narrative,
        generated: true,
      }),
    );
  }
  return out;
}

// ---- 検査（requirements FR-1.4） ----

function bigrams(s: string): Set<string> {
  const n = s.normalize("NFKC").replace(/\s/g, "");
  const out = new Set<string>();
  for (let i = 0; i < n.length - 1; i++) out.add(n.slice(i, i + 2));
  return out;
}
function jaccard(a: Set<string>, b: Set<string>): number {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return a.size + b.size - inter === 0 ? 0 : inter / (a.size + b.size - inter);
}

export interface Warning {
  kind: "duplicate" | "stereotype" | "behavior_uniform" | "attribute_skew";
  message: string;
}

/** 重複（語りの類似）・属性の偏り・群ごとの特徴語（Marked Personas 方式の簡易版）を検査する。 */
export function checkPersonas(ps: Persona[]): Warning[] {
  const w: Warning[] = [];
  const texts = ps.map((p) => bigrams(`${p.narrative.self_intro}${p.narrative.job_story}${p.narrative.mental_model}`));
  for (let i = 0; i < ps.length; i++)
    for (let j = i + 1; j < ps.length; j++) if (jaccard(texts[i]!, texts[j]!) > 0.6) w.push({ kind: "duplicate", message: `${ps[i]!.identity.name} と ${ps[j]!.identity.name} の語りがほぼ同じ` });
  const skills = new Set(ps.map((p) => p.behavior.it_skill));
  if (ps.length >= 4 && skills.size <= 1) w.push({ kind: "attribute_skew", message: "IT の得意さが全員同じ" });
  // 群（職種）ごとに、その群だけに偏って出る語（2-gram）を探す
  const groups = new Map<string, Persona[]>();
  for (const p of ps) groups.set(p.identity.job, [...(groups.get(p.identity.job) ?? []), p]);
  if (groups.size >= 2) {
    for (const [job, members] of groups) {
      if (members.length < 2) continue;
      const inGroup = members.map((m) => bigrams(m.narrative.self_intro + m.narrative.tone));
      const common = [...inGroup[0]!].filter((g) => inGroup.every((s) => s.has(g)));
      const others = ps.filter((p) => p.identity.job !== job).map((m) => bigrams(m.narrative.self_intro + m.narrative.tone));
      const marked = common.filter((g) => !others.some((s) => s.has(g)) && !/[、。]/.test(g));
      if (marked.length >= 6) w.push({ kind: "stereotype", message: `職種「${job}」の語りに共通の決まり文句が多い（例: ${marked.slice(0, 5).join(" ")}）` });
    }
  }
  return w;
}

export interface BehaviorStats {
  archetype: string;
  episodes: number;
  meanSteps: number;
  backRate: number;
  abandonRate: number;
  successRate: number;
  visited: Set<string>;
}

/** 行動の多様性（属性ではなく行動の分布で測る。research/05 §1.2）。 */
export function behaviorStats(episodes: Episode[], stepsOf: (epId: string) => Step[]): BehaviorStats[] {
  const by = new Map<string, Episode[]>();
  for (const e of episodes) if (!e.detailed_steps?.length) by.set(e.archetype, [...(by.get(e.archetype) ?? []), e]);
  return [...by.entries()].map(([archetype, eps]) => {
    const steps = eps.map((e) => stepsOf(e.id));
    const total = steps.reduce((a, s) => a + s.length, 0) || 1;
    const backs = steps.flat().filter((s) => s.decision.action.type === "back").length;
    return {
      archetype,
      episodes: eps.length,
      meanSteps: total / eps.length,
      backRate: backs / total,
      abandonRate: eps.filter((e) => e.end === "abandoned" || e.end === "give_up").length / eps.length,
      successRate: eps.filter((e) => e.end === "done").length / eps.length,
      visited: new Set(eps.flatMap((e) => e.visited)),
    };
  });
}

export function checkBehaviorDiversity(stats: BehaviorStats[]): Warning[] {
  if (stats.length < 2) return [];
  const steps = stats.map((s) => s.meanSteps);
  const mean = steps.reduce((a, b) => a + b, 0) / steps.length;
  const sd = Math.sqrt(steps.reduce((a, b) => a + (b - mean) ** 2, 0) / steps.length);
  const succ = new Set(stats.map((s) => Math.round(s.successRate * 4)));
  const w: Warning[] = [];
  if (mean > 0 && sd / mean < 0.1 && succ.size === 1) w.push({ kind: "behavior_uniform", message: `類型間で手数（平均 ${mean.toFixed(1)}、変動係数 ${(sd / mean).toFixed(2)}）と成功率がほぼ同じ。行動モデルが効いていない可能性` });
  return w;
}
