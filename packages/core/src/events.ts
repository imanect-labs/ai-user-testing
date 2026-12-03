import { z } from "zod";
import { Episode, Finding, Cluster, IssueDraft, LedgerEntry, Step } from "./domain.ts";

/**
 * 実行のイベントログ（design §2）。`runs/<run-id>/events.jsonl` に追記し、状態はここから再構成する。
 */
export const RunEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("run.started"), at: z.string(), run_id: z.string(), mode: z.enum(["scenario", "company"]), target: z.string(), seed: z.number(), config: z.unknown(), target_version: z.unknown().optional() }),
  z.object({ type: z.literal("run.finished"), at: z.string(), run_id: z.string(), status: z.enum(["ok", "paused", "failed", "stopped"]), reason: z.string().optional() }),
  z.object({ type: z.literal("episode.started"), at: z.string(), episode: Episode }),
  z.object({ type: z.literal("episode.finished"), at: z.string(), episode: Episode }),
  z.object({ type: z.literal("step"), at: z.string(), step: Step }),
  z.object({ type: z.literal("ledger"), at: z.string(), entry: LedgerEntry }),
  z.object({ type: z.literal("finding"), at: z.string(), finding: Finding }),
  z.object({ type: z.literal("cluster"), at: z.string(), cluster: Cluster }),
  z.object({ type: z.literal("draft"), at: z.string(), draft: IssueDraft }),
  z.object({ type: z.literal("sim"), at: z.string(), run_id: z.string(), virtual: z.string(), kind: z.string(), data: z.unknown() }),
  z.object({ type: z.literal("log"), at: z.string(), run_id: z.string().optional(), level: z.enum(["info", "warn", "error"]), message: z.string(), data: z.unknown().optional() }),
]);
export type RunEvent = z.infer<typeof RunEvent>;
