import { z } from "zod";

/** 秘密は env 名か file パスでのみ参照する（requirements FR-11.2）。 */
export const SecretRef = z.union([
  z.object({ env: z.string() }),
  z.object({ file: z.string() }),
]);
export type SecretRef = z.infer<typeof SecretRef>;

export const RuntimeId = z.enum(["native", "codex", "claude-code", "opencode", "scripted"]);
export type RuntimeId = z.infer<typeof RuntimeId>;

export const RoleConfig = z.object({
  runtime: RuntimeId,
  model: z.string().optional(),
  provider: z.string().optional(), // native: anthropic | openai | openrouter | opencode-go
  batch: z.boolean().optional(),
  when: z.string().optional(),
  temperature: z.number().optional(),
  /** 考える深さ（claude-code・codex に渡す）。省略時は役割ごとの既定（actor=low、analyst・verifier・investigator=medium、ほかはモデルの既定） */
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
});
export type RoleConfig = z.infer<typeof RoleConfig>;

export const ROLES = ["actor", "deliberate", "converse", "analyst", "verifier", "dedup", "persona_gen", "worldbuild", "investigator"] as const;
export type Role = (typeof ROLES)[number];

export const ProviderConfig = z.object({
  kind: z.enum(["anthropic", "openai", "openai_compatible"]),
  base_url: z.string().optional(),
  api_key: SecretRef.optional(),
  api: z.enum(["responses", "chat"]).optional(),
});

export const LlmConfig = z.object({
  providers: z.record(z.string(), ProviderConfig).default({}),
  runtimes: z
    .object({
      codex: z
        .object({
          enabled: z.boolean().default(true),
          auth: z.enum(["chatgpt", "api_key"]).default("chatgpt"),
          codex_home: z.string().default("~/.aut/codex-home"),
          max_concurrency: z.number().int().min(1).default(1),
          loop: z.enum(["harness", "delegated"]).default("harness"),
          base_url: z.string().optional(), // テスト用（モック Responses API）
          path: z.string().optional(),
        })
        .default({ enabled: true, auth: "chatgpt", codex_home: "~/.aut/codex-home", max_concurrency: 1, loop: "harness" }),
      "claude-code": z
        .object({ enabled: z.boolean().default(false), auth: z.enum(["subscription", "api_key"]).default("subscription"), max_concurrency: z.number().default(1) })
        .default({ enabled: false, auth: "subscription", max_concurrency: 1 }),
      opencode: z
        .object({ enabled: z.boolean().default(false), base_url: z.string().optional(), max_concurrency: z.number().default(1) })
        .default({ enabled: false, max_concurrency: 1 }),
    })
    .prefault({}),
  roles: z.record(z.string(), RoleConfig).default({}),
  /** 提供元の利用枠・レート制限に当たったときの扱い。回復時刻が分かればそこまで待ち、分からなければ間隔を倍にしながら再試行する */
  rate_limit: z
    .object({
      wait: z.boolean().default(true),
      /** これより長く待つ必要があるときは待たずに失敗させる（自律モードではジョブを止め、回復時刻に再開する） */
      max_wait_minutes: z.number().min(0).default(360),
      /** 回復時刻が分からないときの最初の待ち時間（秒）。再試行ごとに倍にする */
      backoff_sec: z.number().min(1).default(30),
      max_retries: z.number().int().min(0).default(6),
    })
    .prefault({}),
  profiles: z.record(z.string(), z.object({ all: RoleConfig.optional(), roles: z.record(z.string(), RoleConfig).optional() })).default({}),
});
export type LlmConfig = z.infer<typeof LlmConfig>;

export const BudgetConfig = z.object({
  monthly_usd: z.number().default(100),
  daily_usd: z.number().default(8),
  per_run_usd: z.number().default(5),
  per_episode_usd: z.number().default(1),
  on_exceed: z.enum(["pause", "degrade", "stop"]).default("pause"),
  allocations: z.record(z.string(), z.number()).default({ target_llm: 40, dev_eval: 50, reserve: 10 }),
  shadow: z
    .object({ monthly_tokens: z.number().optional(), per_episode_turns: z.number().default(60) })
    .default({ per_episode_turns: 60 }),
});
export type BudgetConfig = z.infer<typeof BudgetConfig>;

export const GithubSink = z.object({
  type: z.literal("github"),
  repo: z.string(),
  dedup_against: z.array(z.string()).default([]),
  auth: z.enum(["gh_cli", "token_env"]).default("gh_cli"),
  token_env: z.string().optional(),
  api_base: z.string().default("https://api.github.com"),
  labels: z
    .object({ base: z.array(z.string()).default([]), by_category: z.record(z.string(), z.array(z.string())).default({}) })
    .default({ base: [], by_category: {} }),
  template: z.string().default("ja-default"),
  screenshots: z.object({ placement: z.enum(["gh_attach", "branch", "link_only"]).default("gh_attach"), fallback: z.enum(["link_only"]).default("link_only") }).default({ placement: "gh_attach", fallback: "link_only" }),
  limits: z.object({ per_day: z.number().default(10), queue_max: z.number().default(100), min_interval_ms: z.number().default(1000) }).default({ per_day: 10, queue_max: 100, min_interval_ms: 1000 }),
  comment_on_reproduce: z.boolean().default(true),
  on_approve_notice: z.string().optional(),
  security_ok: z.boolean().default(false), // private と確認できた場合のみ true にできる
});
export const FileSink = z.object({ type: z.enum(["markdown", "json"]), dir: z.string() });
export const Sink = z.discriminatedUnion("type", [GithubSink, FileSink]);

export const ReportConfig = z.object({
  sinks: z.array(Sink).default([{ type: "markdown", dir: "./reports" }, { type: "json", dir: "./reports" }]),
  approval: z
    .object({
      caution_confidence: z.number().default(0.7),
      caution_severity_spread: z.number().default(2),
      security_sink: z.string().optional(),
    })
    .default({ caution_confidence: 0.7, caution_severity_spread: 2 }),
});
export type ReportConfig = z.infer<typeof ReportConfig>;

/**
 * 自律モードのジョブ（design §8）。scenario: 単発実行（分析・調査・起票案まで）/ analyze: 分析のやり直し /
 * investigate: 調査役 / reverify: closed になった課題の再検証。会社シミュレーションを進めるジョブは後で足す。
 */
export const JobSpec = z.union([
  z.object({ scenario: z.string() }),
  z.object({ analyze: z.string() }),
  z.object({ investigate: z.string(), limit: z.number().int().min(1).optional() }),
  /** issues: 再検証する課題（owner/repo#番号）。省略時は本ツールが起票して closed（completed）になった課題 */
  z.object({ reverify: z.string(), issues: z.array(z.string()).optional() }),
]);
export type JobSpec = z.infer<typeof JobSpec>;

export const ScheduleConfig = z.object({
  id: z.string(),
  cron: z.string(),
  tz: z.string().default("Asia/Tokyo"),
  job: JobSpec,
});
export type ScheduleConfig = z.infer<typeof ScheduleConfig>;

/**
 * 自律モードのきっかけ（design §8・§11）。
 * deploy: ターゲット定義の version を poll_interval_sec ごとに取り、前回と変わったら action を投入する
 *   （regression: scenarios を流す / reverify_closed: closed になった課題を再検証する）。
 * target_event（対象システムのイベント）は設定だけ受け付け、まだ動かさない。
 */
export const TriggerConfig = z.discriminatedUnion("on", [
  z.object({
    on: z.literal("deploy"),
    target: z.string(),
    action: z.array(z.enum(["regression", "reverify_closed"])).default(["regression", "reverify_closed"]),
    /** 回帰シナリオ（設定ファイルからの相対パス） */
    scenarios: z.array(z.string()).default([]),
    poll_interval_sec: z.number().int().min(10).default(300),
  }),
  z.object({ on: z.literal("target_event"), target: z.string(), events: z.array(z.string()).default([]), action: z.string().optional() }),
]);
export type TriggerConfig = z.infer<typeof TriggerConfig>;

/** 常駐プロセス（aut daemon）の設定 */
export const DaemonConfig = z.object({
  /** 同時に走らせるジョブの数 */
  max_concurrent_jobs: z.number().int().min(1).default(1),
  /** これだけ続けて失敗したら一時停止する */
  max_consecutive_errors: z.number().int().min(1).default(3),
  /** スケジュール・版の確認の間隔（秒） */
  tick_sec: z.number().min(1).default(30),
  /** 対象の健康チェック（ジョブを始める前に base_url を GET）。失敗したら止め、retry_sec 後に確かめ直す */
  health_check: z.object({ enabled: z.boolean().default(true), retry_sec: z.number().min(10).default(600) }).prefault({}),
  /** 承認待ちの起票案を作るか（GitHub には書き込まない。起票は Web UI での承認後だけ） */
  build_drafts: z.boolean().default(true),
});
export type DaemonConfig = z.infer<typeof DaemonConfig>;

/** 調査役（課題を実際に確かめる工程）。製品のソースコードはターゲット定義の knowledge.product[].path から読む */
export const InvestigationConfig = z.object({
  /** 実行（単発・会社）の分析の後に自動で調べるか。false でも `aut investigate <runId>` で手動で調べられる */
  enabled: z.boolean().default(false),
  /** 1 回の実行で調べる課題の上限（優先度の高い順） */
  max_clusters: z.number().int().min(1).default(8),
});
export type InvestigationConfig = z.infer<typeof InvestigationConfig>;

export const AutConfig = z.object({
  version: z.literal(1).default(1),
  storage: z.object({ dir: z.string().default("~/.aut"), retention_days: z.number().default(30) }).default({ dir: "~/.aut", retention_days: 30 }),
  server: z.object({ host: z.string().default("127.0.0.1"), port: z.number().default(4870) }).default({ host: "127.0.0.1", port: 4870 }),
  targets: z.array(z.string()).default([]), // ターゲット定義ファイルへのパス
  default_target: z.string().optional(),
  llm: LlmConfig.prefault({}),
  profile: z.string().optional(),
  budget: BudgetConfig.prefault({}),
  report: ReportConfig.prefault({}),
  investigation: InvestigationConfig.prefault({}),
  schedules: z.array(ScheduleConfig).default([]),
  triggers: z.array(TriggerConfig).default([]),
  daemon: DaemonConfig.prefault({}),
});
export type AutConfig = z.infer<typeof AutConfig>;
