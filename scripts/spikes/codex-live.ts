// M1a スパイク: 実 API（API キー経路）で Codex の 1 ターンを実行し、usage と禁止ツールの有無を記録する。
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CodexRuntime } from "../../packages/runtime/src/index.ts";

const rt = new CodexRuntime({ auth: "api_key", apiKey: "dummy", codexHome: mkdtempSync(join(tmpdir(), "aut-ch-live-")) });
const schema = z.object({ intent: z.string(), action: z.enum(["click", "type", "give_up"]), confidence: z.number() });
const t0 = Date.now();
const r = await rt.complete({ role: "actor", system: "あなたは経費精算システムを初めて使う営業職です。", prompt: "画面: [ref=e1] button \"申請する\" / [ref=e2] textbox \"金額\"。金額が未入力です。次の一手を JSON で。", schema }, process.argv[2] ?? "gpt-6-luna");
const out = { model: process.argv[2] ?? "gpt-6-luna", ms: Date.now() - t0, usage: r.usage, shadow_usd: r.shadowUsd, violations: r.violations ?? [], text: r.text };
console.log(JSON.stringify(out, null, 2));
mkdirSync("reports/spikes", { recursive: true });
writeFileSync("reports/spikes/codex-live.json", JSON.stringify(out, null, 2));
