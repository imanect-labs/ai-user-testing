import { z } from "zod";
import type { Employee, WorkItem } from "@aut/core";
import type { Llm } from "@aut/runtime";
import { Intent, type Message, type World } from "./world.ts";
import { toIsoJst } from "./clock.ts";

/**
 * 社員の業務判断（design §5.4）。起床は宣言にする（Concordia の割込みモデル）:
 * 行動に加えて「どのイベントで起きるか（attention）」と「次に自分から確認する時刻（next_check）」を必ず返させる。
 */
export const Deliberation = z.object({
  actions: z.array(Intent).max(4),
  attention: z.array(z.string()).max(8),
  next_check_hours: z.number().min(0.25).max(48),
  thought: z.string(),
});
export type Deliberation = z.infer<typeof Deliberation>;

export interface WakeContext {
  now: number;
  reason: string;
  inbox: Message[];
  pendingDigest: string[];
  todayItems: WorkItem[];
  recentWork: string[];
  memory: string[];
  /** 社内の案内: 業務システムで何ができるか（業務カタログの業務の言葉だけ。利用者知識） */
  systemGuide?: string[];
}

const ROLE_JP: Record<string, string> = { executive: "経営者", head: "部長", member: "一般社員" };

function nameOf(w: World, id: string): string {
  return w.employees.get(id)?.persona.identity.name ?? id;
}

export function deliberationPrompt(w: World, e: Employee, ctx: WakeContext): { system: string; prompt: string } {
  const p = e.persona;
  const mgr = w.manager(e);
  const system = [
    `あなたは「${p.identity.name}」（${e.department}・${e.title}／${ROLE_JP[e.role]}）として会社で働いています。${p.narrative.self_intro}`,
    e.responsibilities.length ? `仕事上の役割: ${e.responsibilities.join("、")}` : "",
    mgr ? `上長: ${mgr.persona.identity.name}` : "",
    e.knowledge.length ? `あなたが知っていること: ${e.knowledge.join(" / ")}` : "",
    `社員一覧: ${w.directory()}`,
    ctx.systemGuide?.length ? `社内の案内（会社の業務システムでできること）: ${ctx.systemGuide.join("／")}` : "",
    "",
    "今起きたこと・届いた連絡を見て、この後どうするかを決めます。現実の会社員のように振る舞ってください（全部をすぐ片付けるとは限らない。後回しや、同僚への相談、システムを使わず Excel や口頭で済ませることもある）。",
    "- 業務システム（会社が導入した Web システム。何ができるかは上の社内の案内のとおり）で作業するなら work（goal はあなた自身の言葉で、何をしたいか。手順は書かない）。チャットや連絡を読むこと自体は work ではない（届いている連絡は上に表示されている）",
    "- 返事が要らない連絡には返事をしない。同じ相手に同じ内容を繰り返し送らない",
    "- 人に連絡・依頼・返信するなら message / request / reply（to は社員の氏名）",
    "- 後でやるなら defer（何時間後か）、やらないなら ignore、システムを使わずに済ませるなら fallback（channel: excel / 紙 / 口頭 / 同僚に頼む）",
    "- attention には、この先どんな出来事なら手を止めて対応するかをタグで書く（例: approval.request, chat.dm, work.item, org.）。next_check_hours は次に自分から確認するまでの時間。",
  ]
    .filter(Boolean)
    .join("\n");
  const prompt = [
    `## いま: ${toIsoJst(ctx.now)}（${ctx.reason}）`,
    ctx.inbox.length ? `## 届いている連絡\n${ctx.inbox.map((m) => `- ${nameOf(w, m.from)}から${m.kind === "request" ? "（依頼）" : ""}: ${m.text}`).join("\n")}` : "",
    ctx.pendingDigest.length ? `## 気づいていなかった出来事\n${ctx.pendingDigest.map((d) => `- ${d}`).join("\n")}` : "",
    ctx.todayItems.length ? `## 今日やることになっている業務\n${ctx.todayItems.map((i) => `- ${i.description}（id: ${i.id}）${i.facts.length ? `\n  分かっていること: ${i.facts.join(" / ")}` : ""}`).join("\n")}` : "",
    ctx.recentWork.length ? `## 最近やったこと\n${ctx.recentWork.map((r) => `- ${r}`).join("\n")}` : "",
    ctx.memory.length ? `## 覚えていること\n${ctx.memory.map((r) => `- ${r}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return { system, prompt };
}

export async function deliberate(llm: Llm, runId: string, w: World, e: Employee, ctx: WakeContext): Promise<Deliberation> {
  const { system, prompt } = deliberationPrompt(w, e, ctx);
  const r = await llm.complete({ role: "deliberate", system, prompt, schema: Deliberation, schemaName: "deliberation", runId, allocation: "company_sim", maxOutputTokens: 900 });
  return r.data;
}

/** 同僚への質問への返事（会話）。知っていることだけで答える（他人の記憶は読めない）。 */
export async function answerColleague(llm: Llm | undefined, runId: string, w: World, to: Employee, from: Employee, question: string): Promise<string> {
  if (!to.llm_active || !llm) return npcReply(to, question);
  const r = await llm.complete({
    role: "converse",
    system: `あなたは「${to.persona.identity.name}」（${to.department}・${to.title}）です。同僚からチャットで質問されました。あなたが知っていること: ${to.knowledge.join(" / ") || "特になし"}。知らないことは知らないと言う。2 文以内で返事をする。`,
    prompt: `${from.persona.identity.name}さんから: ${question}`,
    runId,
    allocation: "company_sim",
    maxOutputTokens: 200,
  });
  return String(r.data);
}

/** NPC の定型返事（LLM を使わない）。知識に関係しそうなら知識をそのまま返す。 */
export function npcReply(e: Employee, question: string): string {
  const hit = e.knowledge.find((k) => [...question].filter((c) => k.includes(c)).length > Math.min(6, question.length / 3));
  if (hit) return `${hit}、だったと思います。`;
  return "すみません、ちょっと分からないです。";
}

/** NPC の業務判断（決定的規則。Concordia の Reflexes に相当）。 */
export function npcDeliberate(e: Employee, ctx: WakeContext): Deliberation {
  const actions: Intent[] = [];
  for (const m of ctx.inbox) {
    if (m.from === "system") continue;
    if (m.kind === "request" || m.kind === "target") actions.push({ type: "defer", until_hours: e.role === "head" ? 6 : 3, reason: "後で対応する" });
    // NPC は質問にだけ返事をする（定型の返事どうしでやり取りが連鎖しないように）
    else if (/[?？]|教えて|わかりますか|分かりますか/.test(m.text)) actions.push({ type: "reply", to: m.from, text: npcReply(e, m.text) });
  }
  return { actions: actions.slice(0, 2), attention: ["approval.request", "chat.dm", "work.item"], next_check_hours: 4, thought: "（NPC）" };
}
