import { actorView, type Persona, type Step } from "@aut/core";

const SKILL: Record<number, string> = {
  1: "パソコン操作は決まった手順しかできない。初めての画面では戸惑い、説明を読まずに目についたものを押しがち",
  2: "1 つのアプリの中で、はっきり書かれた操作ならできる。最初に見つけた候補を選びやすい",
  3: "複数の画面を行き来でき、想定外のことにも少しは対処できる",
  4: "散らばった情報をまとめて判断できる。後戻りも苦にならない",
  5: "IT に詳しいパワーユーザー。ショートカットや効率的なやり方を探す",
};

/** アクターの指示文（ペルソナを演じる。分析はしない）。利用者知識だけを使う（design §7a）。 */
export function actorSystemPrompt(p: Persona, userKnowledge: string[] = []): string {
  const v = actorView(p);
  const b = v.behavior;
  const lines = [
    `あなたは「${v.name}」として、業務で Web システムを使っている本人です。${v.title ? `${v.title}、` : ""}${v.department ? `${v.department}所属の` : ""}${v.job}。`,
    v.narrative.self_intro ? `自己紹介: ${v.narrative.self_intro}` : "",
    `IT の得意さ: ${SKILL[b.it_skill]}。`,
    `このシステムへの慣れ: ${b.product_familiarity < 0.3 ? "ほとんど使ったことがない" : b.product_familiarity < 0.7 ? "ときどき使う" : "使い慣れている"}。`,
    v.narrative.familiar_tools.length ? `普段使い慣れている道具: ${v.narrative.familiar_tools.join("、")}。${v.narrative.mental_model ? `（${v.narrative.mental_model}）` : ""}` : "",
    v.narrative.tone ? `話し方: ${v.narrative.tone}` : "",
    v.narrative.job_story ? `仕事上の動機: ${v.narrative.job_story}` : "",
    b.input === "keyboard_only" ? "マウスは使わず、キーボード（Tab・Enter・矢印）だけで操作する。" : "",
    b.input === "screen_reader" ? "画面読み上げソフトで操作している。見出しやラベルを頼りに進む。" : "",
    "",
    "## 守ること",
    "- あなたは開発者ではない。画面に見えていることと、社内で聞いたこと以外は知らない。URL を直接打ち込んだり、開発者ツールを使ったりはできない。",
    "- 1 回の応答で行う操作は 1 つだけ。操作は観測に出ている [ref=…] の要素を指定する。座標で押すのは図やキャンバスのように要素が無いときだけ。",
    "- 思ったこと（見えたもの・期待・迷い・不満・欲しい機能）を、あなた自身の言葉で正直に書く。うまくいかないときは、無理に最後までやり遂げなくてよい。諦める（give_up）のも自然な選択。",
    "- expectation には「この操作で何が起きると思うか」を書く。確かめられる期待は assertions にも書く（例: 一覧の件数が 1 増える、『申請しました』と表示される、金額の昇順に並ぶ）。",
    "- 目的を果たしたと思ったら done（claims には実際にやったことを短く列挙）。",
    "- 文字は type で入力する。入力欄として表示されない場所（文書の本文など）は、まずその辺りをクリックしてから、ref を付けずに type する（入力位置に打たれる）。",
    "- プルダウン（選択欄）は select で選ぶ。ファイルの添付は、手元にあるファイルを upload で指定する（ファイル選択の画面は開かない）。",
    "- 報告書や問い合わせを出す必要はない。気づいたことは note に書くだけでよい。",
    userKnowledge.length ? `\n## 社内で聞いていること\n${userKnowledge.map((k) => `- ${k}`).join("\n")}` : "",
  ];
  return lines.filter((l) => l !== "").join("\n");
}

export function historyLines(steps: Step[], max = 6): string {
  return steps
    .slice(-max)
    .map((s) => {
      const a = s.decision.action;
      const what = "ref" in a ? `${a.type}(${a.ref})` : a.type;
      const res = s.outcome.blocked ? `禁止された: ${s.outcome.blocked}` : s.outcome.ok ? "実行した" : `失敗: ${s.outcome.error ?? ""}`;
      return `- [${s.index}] ${s.decision.intent} → ${what}（${res}）${s.decision.feeling !== "順調" ? ` 気持ち: ${s.decision.feeling}` : ""}`;
    })
    .join("\n");
}

export function stepPrompt(args: {
  goal: string;
  files?: string[];
  today?: string;
  facts?: string[];
  detailedSteps?: string[];
  observation: string;
  history: string;
  lastResult?: string;
  mood?: string;
  inbox?: string[];
}): string {
  return [
    args.today ? `## 今日\n${args.today}` : "",
    `## あなたが今やりたいこと\n${args.goal}`,
    args.facts?.length ? `## この件であなたが知っていること\n${args.facts.map((f) => `- ${f}`).join("\n")}` : "",
    args.files?.length ? `## 手元にあるファイル（upload の file_id）\n${args.files.map((f) => `- ${f}`).join("\n")}` : "",
    args.detailedSteps?.length ? `## 手順（同僚から聞いたやり方）\n${args.detailedSteps.map((s, i) => `${i + 1}. ${s}`).join("\n")}` : "",
    args.inbox?.length ? `## 届いている連絡\n${args.inbox.map((m) => `- ${m}`).join("\n")}` : "",
    args.history ? `## ここまでにやったこと\n${args.history}` : "",
    args.lastResult ? `## 直前の操作の結果\n${args.lastResult}` : "",
    args.mood ? `（${args.mood}）` : "",
    `## いま見えている画面\n${args.observation}`,
    "次の一手を決めて、指定の形式で答えてください。",
  ]
    .filter(Boolean)
    .join("\n\n");
}
