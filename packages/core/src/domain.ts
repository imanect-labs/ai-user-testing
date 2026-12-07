import { z } from "zod";

/** 検証できる期待（design §3.1）。ハーネスが次の観測で真偽を判定する。 */
export const Expectation = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text_appears"), text: z.string() }),
  z.object({ kind: z.literal("text_disappears"), text: z.string() }),
  z.object({ kind: z.literal("url_changes"), contains: z.string().optional() }),
  z.object({ kind: z.literal("count_changes"), list: z.string(), delta: z.number() }),
  z.object({ kind: z.literal("order"), list: z.string(), by: z.string(), dir: z.enum(["asc", "desc"]) }),
  z.object({ kind: z.literal("field_value"), field: z.string(), equals: z.string() }),
  z.object({ kind: z.literal("toast"), contains: z.string().optional() }),
]);
export type Expectation = z.infer<typeof Expectation>;

export const BrowserAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("observe"), with_screenshot: z.boolean().optional() }),
  z.object({ type: z.literal("click"), ref: z.string() }),
  z.object({ type: z.literal("click_at"), x: z.number(), y: z.number() }),
  // ref を省くと、いま入力位置（カーソル）がある所に打つ（書式つきの本文など、入力欄として見えない編集領域）
  z.object({ type: z.literal("type"), ref: z.string().nullish(), text: z.string(), submit: z.boolean().optional() }),
  z.object({ type: z.literal("select"), ref: z.string(), value: z.string() }),
  z.object({ type: z.literal("check"), ref: z.string() }),
  z.object({ type: z.literal("hover"), ref: z.string() }),
  z.object({ type: z.literal("drag"), from_ref: z.string(), to_ref: z.string() }),
  z.object({ type: z.literal("upload"), ref: z.string(), file_id: z.string() }),
  z.object({ type: z.literal("scroll"), direction: z.enum(["up", "down"]) }),
  z.object({ type: z.literal("press"), key: z.string() }),
  z.object({ type: z.literal("navigate"), target: z.string() }), // ref か bookmark 名
  z.object({ type: z.literal("back") }),
  z.object({ type: z.literal("wait"), seconds: z.number().min(0).max(60) }),
  z.object({ type: z.literal("ask_colleague"), to: z.string(), message: z.string() }),
  z.object({ type: z.literal("fallback"), channel: z.string(), reason: z.string() }),
  z.object({ type: z.literal("give_up"), reason: z.string() }),
  z.object({ type: z.literal("done"), summary: z.string(), claims: z.array(z.string()).default([]) }),
]);
export type BrowserAction = z.infer<typeof BrowserAction>;

export const Feeling = z.enum(["順調", "迷い", "不安", "苛立ち", "諦め"]);

export const StepDecision = z.object({
  seen: z.string(),
  intent: z.string(),
  expectation: z.string(),
  assertions: z.array(Expectation).max(3).default([]),
  action: BrowserAction,
  confidence: z.number().min(0).max(1),
  feeling: Feeling,
  note: z.string().optional(),
});
export type StepDecision = z.infer<typeof StepDecision>;

/**
 * 調査役の結論（課題クラスタごと）。ブラウザで再現・別の立場から状態を確認・製品のコードで原因を探した結果。
 * real: 対象の問題と確認できた / false_positive: 誤検知（AI の見込み違い・ハーネスや環境が原因） / needs_human: 判断が要る
 */
export const Investigation = z.object({
  verdict: z.enum(["real", "false_positive", "needs_human"]),
  confidence: z.number().min(0).max(1),
  summary: z.string(),
  reproduced: z.boolean().nullable(),
  /** 確かめたこと（何をして何が分かったか） */
  checks: z.array(z.string()).max(12),
  /** 原因（分かった場合）。locations は「ファイル:行」やコンポーネント名 */
  root_cause: z.object({ explanation: z.string(), locations: z.array(z.string()).max(8) }).nullable(),
  /** 誤検知・判断待ちの理由の分類 */
  cause_of_doubt: z.enum(["none", "ai_expectation", "harness", "environment", "test_data", "unclear"]),
  /** 起票する場合の本文（実在と判断したときだけ） */
  issue: z.object({ title: z.string(), current: z.string(), expected: z.string(), verify: z.string() }).nullable(),
});
export type Investigation = z.infer<typeof Investigation>;

/** 保存した調査結果（クラスタごと）。 */
export interface StoredInvestigation extends Investigation {
  cluster_id: string;
  fingerprint: string;
  title: string;
  at: string;
  usd: number;
}

/** 調査結果の保存先のキー（kv）。 */
export const investigationKey = (runId: string, clusterId: string): string => `inv:${runId}:${clusterId}`;

export const VERDICT_JP: Record<Investigation["verdict"], string> = { real: "実在", false_positive: "誤検知", needs_human: "判断が要る" };

export const AssertionResult = z.object({
  assertion: Expectation,
  result: z.enum(["held", "violated", "unverifiable"]),
  detail: z.string().optional(),
});
export type AssertionResult = z.infer<typeof AssertionResult>;

/** ハーネスが記録する診断（アクターには見せない）。 */
export const Diagnostics = z.object({
  console_errors: z.array(z.string()).default([]),
  page_errors: z.array(z.string()).default([]),
  failed_requests: z
    .array(z.object({ method: z.string(), url: z.string(), status: z.number(), body_excerpt: z.string().optional() }))
    .default([]),
  latency_ms: z.number().default(0),
  axe_violations: z.array(z.object({ id: z.string(), impact: z.string().nullable(), nodes: z.number(), help: z.string() })).default([]),
  transient: z.array(z.string()).default([]), // トースト・バナー等の一過性表示
  session_expired: z.boolean().default(false), // 作業の途中でログイン画面に戻された（ハーネスが再ログインした）
});
export type Diagnostics = z.infer<typeof Diagnostics>;

export const ActionOutcome = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  harness_error: z.boolean().default(false), // 要素が取れない等、ハーネス由来の失敗
  injected: z
    .object({ kind: z.enum(["misclick", "typo", "lapse", "ime_mode", "tab_overshoot"]), detail: z.string() })
    .optional(),
  blocked: z.string().optional(), // actor.blocked による禁止
  url_before: z.string(),
  url_after: z.string(),
  locator: z.string().optional(), // normalize() 済みの再生用ロケータ
  clicked_element: z.string().optional(),
});
export type ActionOutcome = z.infer<typeof ActionOutcome>;

export const Step = z.object({
  run_id: z.string(),
  episode_id: z.string(),
  index: z.number().int(),
  at_real: z.string(),
  at_virtual: z.string().optional(),
  observation: z.string(), // アクターに渡した人間化観測
  observation_hash: z.string(),
  screenshot: z.string().optional(), // 成果物パス
  decision: StepDecision,
  outcome: ActionOutcome,
  assertions: z.array(AssertionResult).default([]),
  diagnostics: Diagnostics,
  patience: z.number(),
  progress: z.boolean(),
  tokens: z.object({ input: z.number(), output: z.number(), cached: z.number().default(0) }).default({ input: 0, output: 0, cached: 0 }),
  cost_usd: z.number().default(0),
});
export type Step = z.infer<typeof Step>;

export const EpisodeEnd = z.enum(["done", "give_up", "abandoned", "fallback", "max_steps", "timeout", "budget", "error", "violation"]);

export const Episode = z.object({
  id: z.string(),
  run_id: z.string(),
  persona_id: z.string(),
  archetype: z.string(),
  employee_id: z.string().optional(),
  goal: z.string(),
  detailed_steps: z.array(z.string()).optional(), // 対照実行（詳細手順つき）
  runtime: z.string(),
  model: z.string(),
  started_at: z.string(),
  ended_at: z.string().optional(),
  end: EpisodeEnd.optional(),
  end_reason: z.string().optional(),
  claims: z.array(z.string()).default([]),
  steps: z.number().default(0),
  cost_usd: z.number().default(0),
  visited: z.array(z.string()).default([]),
});
export type Episode = z.infer<typeof Episode>;

export const FindingCategory = z.enum(["bug", "ux", "accessibility", "feature_request", "nfr", "business_flow", "content", "security"]);
export type FindingCategory = z.infer<typeof FindingCategory>;
/** 分類の日本語名（Web UI・報告書の表示用） */
export const CATEGORY_JP: Record<FindingCategory, string> = {
  bug: "不具合",
  ux: "使いにくさ",
  accessibility: "アクセシビリティ",
  feature_request: "新機能の提案",
  nfr: "性能・信頼性など",
  business_flow: "業務の流れ",
  content: "説明不足",
  security: "セキュリティ",
};
export const UafStage = z.enum(["planning", "translation", "physical", "outcome", "assessment"]);
export const FailureCause = z.enum(["harness", "llm_capability", "target", "injected", "unknown"]);

export const Finding = z.object({
  id: z.string(),
  run_id: z.string(),
  episode_id: z.string(),
  source: z.enum(["deterministic", "probe", "llm"]),
  category: FindingCategory,
  uaf: UafStage.optional(),
  labels: z.array(z.string()).default([]), // Nielsen・UPT・WCAG 等の補助ラベル
  title: z.string(),
  symptom: z.string(),
  route: z.string(), // 正規化ルート
  element: z.string().optional(), // role "name"
  evidence_steps: z.array(z.number().int()).min(1),
  expected: z.string().default(""),
  suggestion: z.string().default(""),
  /** feature_request の求める機能（When…, I want…, so I can…）。古い記録では symptom の末尾に「ジョブストーリー: …」として入っている */
  job_story: z.string().optional(),
  severity_votes: z.array(z.number().int().min(0).max(4)).default([]),
  severity: z.number().int().min(0).max(4),
  confidence: z.number().min(0).max(1),
  verification: z
    .object({
      refs_exist: z.boolean().optional(),
      injected_only: z.boolean().optional(),
      reproduced: z.boolean().optional(),
      notes: z.string().optional(),
    })
    .default({}),
  dropped: z.string().optional(), // 検証で落とした理由
  persona_id: z.string(),
  archetype: z.string(),
  tags: z.array(z.string()).default([]),
});
export type Finding = z.infer<typeof Finding>;

export const Cluster = z.object({
  id: z.string(),
  fingerprint: z.string(), // 英数字 1 語（autfp…）
  title: z.string(),
  category: FindingCategory,
  route: z.string(),
  element: z.string().optional(),
  normalized: z.string(), // 照合用の正規化問題文
  finding_ids: z.array(z.string()),
  representative: z.string(),
  severity: z.number(),
  severity_spread: z.number().default(0),
  confidence: z.number(),
  exposure_rate: z.number().default(0),
  archetypes: z.array(z.string()).default([]),
  priority: z.number().default(0),
  sources: z.array(z.enum(["deterministic", "probe", "llm"])).default([]),
  deterministic: z.boolean().default(false),
  reproduced: z.boolean().optional(),
});
export type Cluster = z.infer<typeof Cluster>;

export const DraftStatus = z.enum(["pending", "approved", "published", "rejected", "snoozed", "merged", "suppressed", "failed"]);
export const DedupVerdict = z.enum(["new", "duplicate_open", "recurrence", "unverified_recurrence", "not_planned", "related", "ambiguous", "rejected_before"]);

export const IssueDraft = z.object({
  id: z.string(),
  cluster_id: z.string(),
  fingerprint: z.string(),
  sink: z.string(), // owner/repo
  kind: z.enum(["issue", "comment"]),
  target_issue: z.number().optional(), // comment の宛先 / 再発時の元 Issue
  title: z.string(),
  body: z.string(),
  labels: z.array(z.string()).default([]),
  screenshots: z.array(z.string()).default([]),
  dedup: z.object({
    verdict: DedupVerdict,
    candidates: z.array(z.object({ source: z.enum(["internal", "github"]), ref: z.string(), title: z.string(), score: z.number(), judgement: z.string() })).default([]),
    reason: z.string().default(""),
  }),
  caution: z.array(z.string()).default([]),
  status: DraftStatus,
  created_at: z.string(),
  decided_at: z.string().optional(),
  decided_by: z.string().optional(),
  reject_reason: z.string().optional(),
  published: z.object({ number: z.number(), url: z.string() }).optional(),
  seen_count: z.number().default(1),
});
export type IssueDraft = z.infer<typeof IssueDraft>;

export const LedgerEntry = z.object({
  at: z.string(),
  run_id: z.string().optional(),
  episode_id: z.string().optional(),
  role: z.string(),
  runtime: z.string(),
  model: z.string(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  cached_tokens: z.number().default(0),
  usd: z.number(), // 実費（サブスクは 0）
  shadow_usd: z.number(), // API 価格換算
  allocation: z.string().default("default"),
});
export type LedgerEntry = z.infer<typeof LedgerEntry>;
