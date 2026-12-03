// 実行記録の簡易表示（開発用）: pnpm exec tsx scripts/inspect-run.ts <storageDir> [runId]
import { Store } from "../packages/store/src/index.ts";
const store = new Store(process.argv[2] ?? "~/.aut");
const runId = process.argv[3] ?? store.listRuns(1)[0]?.id;
if (!runId) throw new Error("実行が無い");
for (const ep of store.episodes(runId)) {
  console.log(`\n=== ${ep.id} ${ep.persona_id} 「${ep.goal}」 → ${ep.end}: ${ep.end_reason ?? ""}`);
  for (const s of store.steps(runId, ep.id)) {
    const a = s.decision.action as Record<string, unknown>;
    const asr = s.assertions.map((x) => `${x.assertion.kind}=${x.result}`).join(",");
    console.log(`[${s.index}] ${s.decision.intent} | ${JSON.stringify(a).slice(0, 90)} | ${s.outcome.ok ? "ok" : "NG " + s.outcome.error?.slice(0, 60)}${s.outcome.injected ? " 注入:" + s.outcome.injected.kind : ""}${asr ? " | " + asr : ""} | ${s.decision.feeling} P=${s.patience} ${s.diagnostics.failed_requests.map((f) => f.status).join(",")} ${s.decision.note ? "| " + s.decision.note.slice(0, 60) : ""}`);
  }
}
