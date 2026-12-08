import { z } from "zod";
import { SecretRef } from "./config.ts";

/**
 * ターゲット定義（design §7）。対象固有の事柄はすべてここに書き、本体に対象専用のコードを置かない。
 * 文字列中の `{{a.b}}` は実行時の文脈で展開する（packages/target の template）。
 */
export const HttpStep = z.object({
  as: z.string().optional(), // セッション名（company_admin / each_employee / provisioner 等）
  auth: z.string().optional(), // oauth2 で得たトークン名
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
  url: z.string(),
  headers: z.record(z.string(), z.string()).default({}),
  body: z.unknown().optional(),
  body_file: z.string().optional(),
  expect: z.object({ status: z.union([z.number(), z.array(z.number())]).optional() }).default({}),
  extract: z.record(z.string(), z.string()).default({}), // 名前 → JSONPath（簡易）
  for_each: z.string().optional(),
  optional: z.boolean().default(false),
  /** 実行条件（例 "{{employee.role}} == member"）。== と != だけ */
  when: z.string().optional(),
});
export type HttpStep = z.infer<typeof HttpStep>;

export const OAuth2Step = z.object({
  as: z.string(),
  token_url: z.string(),
  client_id: z.string(),
  client_secret: SecretRef,
  scope: z.string().optional(),
});

export const ProvisionStep = z.union([
  z.object({ http: HttpStep }),
  z.object({ oauth2_client_credentials: OAuth2Step }),
]);
export type ProvisionStep = z.infer<typeof ProvisionStep>;

export const FormLogin = z.object({
  start: z.string(),
  wait_url: z.string().optional(),
  selectors: z.object({ username: z.string(), password: z.string(), submit: z.string() }),
  success: z.union([
    z.object({ role: z.string(), name: z.string() }),
    z.object({ url_not_contains: z.string() }),
    z.object({ selector: z.string() }),
  ]),
  password_change: z
    .object({ selectors: z.object({ new: z.string(), confirm: z.string() }), submit: z.string().optional() })
    .optional(),
  profile_update: z.object({ when_selector: z.string(), fill_from: z.literal("employee") }).optional(),
});

export const PollingSource = z.object({
  name: z.string(),
  as: z.string().default("self"),
  url: z.string(),
  method: z.enum(["GET", "POST"]).default("GET"),
  body: z.unknown().optional(),
  interval_sec: z.number().default(60),
  items: z.string().default("$[*]"),
  key: z.string().default("$.id"),
  emit: z.object({ type: z.string(), wake: z.string().default("self") }),
  route: z.object({ when: z.string().optional(), wake: z.string() }).optional(),
});
export const SseSource = z.object({
  name: z.string(),
  as: z.string().default("self"),
  url: z.string(),
  events: z.record(z.string(), z.string()),
  dedup: z.string().optional(),
  emit: z.object({ type: z.string(), wake: z.string().default("self") }),
});
export const EventSourceDef = z.union([z.object({ polling: PollingSource }), z.object({ sse: SseSource })]);

export const ProbeDef = z.object({
  name: z.string(),
  as: z.string().default("company_admin"),
  request: HttpStep,
  /** 違反の判定: items が 1 件以上あれば違反（簡易） or JS 式 */
  violation_when: z.enum(["any_items", "status_not_ok"]).default("any_items"),
  items: z.string().default("$[*]"),
  describe: z.string(), // 違反時の説明テンプレート
  category: z.enum(["bug", "business_flow", "security", "nfr"]).default("business_flow"),
  severity: z.number().int().min(0).max(4).default(3),
  every_sim_hours: z.number().default(24),
});
export type ProbeDef = z.infer<typeof ProbeDef>;

export const WorkItem = z.object({
  id: z.string(),
  description: z.string(), // 業務の言葉だけ（実装用語を書かない）
  roles: z.array(z.string()).default(["any"]),
  frequency_per_day: z.number().default(0.5),
  importance: z.number().min(0).max(1).default(0.5),
  detailed_steps: z.array(z.string()).default([]), // 対照実行用（アクターには通常渡さない）
  /**
   * この業務で本人が知っている事実のひな形（例: 「金額は 3,000〜20,000 円」「領収書は手元にある」）。
   * on で発生させた業務では {{event.*}} に出来事の内容が入る（入社: name・username・password・department・title・role・manager・manager_username）
   */
  facts: z.array(z.string()).default([]),
  /**
   * 頻度とは別に、この出来事が起きたときに発生させる（会社シミュレーション）。
   * month_end: 期間の最終営業日の夕方 / org.hire・org.transfer・org.resign・org.leave: 組織イベントの直後（担当者 1 人に）。
   * org.* を持つ業務の担当者（roles が合う社員）には、組織イベントの知らせも届く。
   */
  on: z.array(z.string()).default([]),
});
export type WorkItem = z.infer<typeof WorkItem>;

export const TargetDef = z.object({
  kind: z.literal("target"),
  id: z.string(),
  base_url: z.string(),
  api_base: z.string().optional(),
  allowed_origins: z.array(z.string()).default([]),
  /** テンプレートの {{secrets.<名前>}} に入る秘密。値は環境変数かファイルでだけ渡す */
  secrets: z.record(z.string(), SecretRef).default({}),
  network: z
    .object({
      inject_headers: z
        .object({ hosts: z.array(z.string()), headers: z.record(z.string(), SecretRef) })
        .optional(),
    })
    .default({}),
  version: z
    .object({
      commit: HttpStep.optional(),
      fingerprint: z.object({ url: z.string() }).optional(),
      /** 動いているコミットがあるリポジトリ（owner/repo）。修正が今の版に入っているかを compare API で確かめるのに使う */
      repo: z.string().optional(),
    })
    .default({}),
  /**
   * 修正の見つけ方（closed になった課題の再検証。design §8・§9.2）。課題のタイムライン（close した PR・コミット）に加えて、
   * 修正を報告するコメントの書式（正規表現。名前付きグループ repo・number で PR を、sha でコミットを指す）を書ける。
   */
  fix_detection: z
    .object({ comment_patterns: z.array(z.string()).default([]) })
    .default({ comment_patterns: [] }),
  server_clock: z
    .object({ mode: z.enum(["real", "injectable"]).default("real"), set: HttpStep.optional() })
    .default({ mode: "real" }),
  vision_required: z.array(z.string()).default([]),
  accounts: z
    .array(
      z.object({
        id: z.string(),
        username: SecretRef.or(z.string()),
        password: SecretRef.or(z.string()),
        role: z.string().default("user"),
        /** 調査役だけが使う（別の立場から状態を確かめる用）。AI 被験者には割り当てない */
        investigation_only: z.boolean().default(false),
      }),
    )
    .default([]),
  auth: z.object({
    login: z.object({ form_login: FormLogin }),
    api_session: z
      .object({ cookie_session: z.object({ csrf: z.object({ cookie: z.string(), header: z.string() }).optional(), trace_header: z.string().optional() }) })
      .optional(),
  }),
  provisioning: z
    .object({
      company: z.array(ProvisionStep).default([]),
      employee: z.array(ProvisionStep).default([]),
      org_changes: z
        .object({
          hire: z.array(ProvisionStep).default([]),
          transfer: z.array(ProvisionStep).default([]),
          resign: z.array(ProvisionStep).default([]),
          leave: z.array(ProvisionStep).default([]),
        })
        .default({ hire: [], transfer: [], resign: [], leave: [] }),
      org_change_latency: z.enum(["immediate", "next_login"]).default("immediate"),
      teardown: z.array(ProvisionStep).default([]),
      tenant_prefix: z.string().default("aut-"),
      tenants: z
        .object({ max_active: z.number().default(5), max_per_run: z.number().default(3), after_run: z.enum(["delete", "keep"]).default("delete") })
        .default({ max_active: 5, max_per_run: 3, after_run: "delete" }),
      preconditions: z.array(z.string()).default([]),
    })
    .optional(),
  seed: z.array(ProvisionStep).default([]),
  cost_sources: z.array(z.object({ polling: PollingSource.extend({ extract: z.record(z.string(), z.string()).default({}) }) })).default([]),
  events: z.array(EventSourceDef).default([]),
  probes: z.array(ProbeDef).default([]),
  actor: z
    .object({
      start_url: z.string().optional(),
      bookmarks: z.record(z.string(), z.string()).default({}), // 名前 → URL
      blocked: z.array(z.object({ url: z.string(), unless_role: z.string().optional(), reason: z.string().default("社内規程で禁止されている操作です") })).default([]),
      language: z.string().default("ja"),
      ime: z.enum(["cdp_composition", "fill"]).default("cdp_composition"),
      files: z.record(z.string(), z.string()).default({}), // file_id → パス（upload 用の架空ファイル）
    })
    .default({ bookmarks: {}, blocked: [], language: "ja", ime: "cdp_composition", files: {} }),
  /** 「応答が遅い」とみなす時間（ミリ秒）。開発用のビルドなど遅さに意味が無い環境では大きくする */
  slow_response_ms: z.number().int().positive().default(3000),
  known_limitations: z.array(z.object({ url: z.string().optional(), feature: z.string().optional(), note: z.string() })).default([]),
  knowledge: z
    .object({
      user: z.array(z.object({ path: z.string().optional(), url: z.string().optional(), text: z.string().optional(), kind: z.string().default("help") })).default([]),
      product: z.array(z.object({ repo: z.string().optional(), include: z.array(z.string()).optional(), path: z.string().optional(), github: z.string().optional() })).default([]),
      analyst_extra: z.array(z.string()).default([]),
    })
    .default({ user: [], product: [], analyst_extra: [] }),
  work_catalog: z.array(WorkItem).default([]),
  /** NPC（LLM を使わない社員）が対象を操作するときの API 手順（design §5.4。UI の記録再生は使わない） */
  npc_actions: z.record(z.string(), HttpStep).default({}),
  /** 社員の「やった」という主張を状態と突き合わせるための一覧取得（design §5.8） */
  claims_source: HttpStep.optional(),
  communication: z.object({ channel: z.enum(["internal", "target"]).default("internal") }).default({ channel: "internal" }),
  limits: z
    .object({ max_concurrent_browsers: z.number().default(2), min_action_interval_ms: z.number().default(300), daily_actions: z.number().default(3000) })
    .default({ max_concurrent_browsers: 2, min_action_interval_ms: 300, daily_actions: 3000 }),
  report: z.record(z.string(), z.unknown()).optional(),
});
export type TargetDef = z.infer<typeof TargetDef>;
