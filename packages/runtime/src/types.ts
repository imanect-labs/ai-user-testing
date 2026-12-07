import type { z } from "zod";
import type { Role, RuntimeId } from "@aut/core";

export interface ImageInput {
  /** ファイルパス（PNG）。 */
  path: string;
}

export interface CompletionRequest<S extends z.ZodTypeAny | undefined = z.ZodTypeAny | undefined> {
  role: Role;
  system: string;
  prompt: string;
  images?: ImageInput[];
  schema?: S;
  /** スキーマ名（構造化出力のタグ） */
  schemaName?: string;
  maxOutputTokens?: number;
  temperature?: number;
  runId?: string;
  episodeId?: string;
  /** 予算の配分（budget.allocations のキー） */
  allocation?: string;
  signal?: AbortSignal;
  /** 考える深さ（役割の設定から Llm が入れる。対応するランタイムだけが使う） */
  effort?: Effort;
  /**
   * 調査役のような「道具を使うエージェント」として実行する（codex・claude-code が対応）。
   * mcpUrl の道具（ブラウザ・DOM 調査）と、workdir（製品のソースコード）を読み取り専用で読むことを許す。
   */
  agent?: { mcpUrl: string; workdir?: string };
}

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface Usage {
  input: number;
  output: number;
  cached: number;
}

export interface CompletionResult<T = unknown> {
  text: string;
  data: T;
  usage: Usage;
  usd: number; // 実費（サブスクは 0）
  shadowUsd: number; // API 価格換算
  model: string;
  runtime: RuntimeId;
  /** Codex 等で、禁止されたツールの使用を検知したとき */
  violations?: string[];
}

/** サブスクリプションの利用枠の状況（提供元が知らせたもの。種類ごとの最新） */
export interface QuotaInfo {
  /** five_hour・seven_day など */
  kind: string;
  status: "allowed" | "allowed_warning" | "rejected";
  /** 使用率（0〜1）。提供元が知らせたときだけ */
  utilization?: number;
  resetsAt?: string;
  at: string;
}

/** LLM の実行方式（design §4.1）。単発の生成を共通インタフェースにする。 */
export interface Runtime {
  readonly id: RuntimeId;
  readonly subscription: boolean;
  /** 利用枠の状況（分かるランタイムだけ。claude-code は rate_limit_event から） */
  readonly quota?: ReadonlyMap<string, QuotaInfo>;
  complete(req: CompletionRequest, model: string, provider?: string): Promise<Omit<CompletionResult, "data"> & { data?: unknown }>;
}

export class BudgetExceeded extends Error {
  constructor(message: string, readonly scope: string) {
    super(message);
  }
}

export class RuntimeViolation extends Error {
  constructor(message: string, readonly violations: string[]) {
    super(message);
  }
}

export class RateLimited extends Error {
  constructor(message: string, readonly resetsAt?: string) {
    super(message);
  }
}
