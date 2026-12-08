import type { Hono } from "hono";
import type { Job, Store } from "@aut/store";
import { Layout, fmt } from "./layout.tsx";
import type { Daemon, PauseKind } from "./daemon/daemon.ts";
import type { ReverifyRecord } from "./daemon/reverify.ts";

/**
 * 自律モードの画面（design §8・§10）: 次に予定されたジョブ・キュー・直近の結果・停止中ならその理由と再開ボタン・
 * 承認待ちの起票案の件数・closed 課題の再検証の結果・利用枠。GitHub へは書き込まない。
 */

const PAUSE_JP: Record<PauseKind, string> = { budget: "予算の上限", errors: "連続エラー", health: "対象の健康チェックの失敗", rate_limit: "提供元の利用枠切れ", manual: "手動で停止" };
const STATUS_JP: Record<string, string> = { queued: "待ち", running: "実行中", done: "完了", failed: "失敗", paused: "停止中" };
const TRIGGER_JP: Record<string, string> = { schedule: "時刻", deploy: "版の変化", manual: "手動", retry: "やり直し" };
const OUTCOME_JP: Record<string, string> = { fixed: "直った", reproduced: "再現した（再発の起票案）", not_deployed: "修正が未反映", unknown: "修正の反映が不明", inconclusive: "確かめきれない" };

function jobLabel(j: Job): string {
  const s = j.spec as Record<string, unknown>;
  if (s.scenario) return `単発実行 ${String(s.scenario)}`;
  if (s.analyze) return `分析 ${String(s.analyze)}`;
  if (s.investigate) return `調査 ${String(s.investigate)}`;
  if (s.reverify) return `再検証 ${String(s.reverify)}${Array.isArray(s.issues) ? `（${(s.issues as string[]).join("、")}）` : ""}`;
  return JSON.stringify(s);
}

function triggerText(j: Job): string {
  const d = j.trigger_detail;
  if (j.trigger === "schedule") return `時刻（${String(d.schedule ?? "")} ${fmt(String(d.scheduled_at ?? ""))}）`;
  const deploy = d.to ? `版の変化（${String(d.target ?? "")} ${String(d.from ?? "").slice(0, 7)} → ${String(d.to ?? "").slice(0, 7)}）` : "";
  if (j.trigger === "deploy") return deploy;
  // やり直しは、元のきっかけ（版の変化・時刻）も添える
  if (j.trigger === "retry") return `やり直し${deploy ? `: ${deploy}` : d.schedule ? `: 時刻（${String(d.schedule)}）` : ""}${d.reason ? `（${String(d.reason)}）` : ""}`;
  return TRIGGER_JP[j.trigger] ?? j.trigger;
}

function JobRows(props: { jobs: Job[]; finished?: boolean }) {
  if (!props.jobs.length) return <p class="muted">なし</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>状態</th>
          <th>ジョブ</th>
          <th>きっかけ</th>
          <th>{props.finished ? "終了" : "投入"}</th>
          <th>結果</th>
        </tr>
      </thead>
      <tbody>
        {props.jobs.map((j) => (
          <tr>
            <td class="nowrap">
              <span class={`pill ${j.status === "failed" ? "bad" : j.status === "done" ? "ok" : ""}`}>{STATUS_JP[j.status] ?? j.status}</span>
            </td>
            <td>
              {jobLabel(j)}
              {j.attempt > 1 ? <span class="muted">（{j.attempt} 回目）</span> : null}
            </td>
            <td>{triggerText(j)}</td>
            <td class="nowrap">{fmt(props.finished ? j.finished_at : j.created_at)}</td>
            <td>
              {j.run_id ? <a href={`/runs/${j.run_id}`}>{j.run_id}</a> : null} {j.result ? <span class="muted">{JSON.stringify(j.result).slice(0, 160)}</span> : null}
              {j.error ? <div class="bad">{j.error.slice(0, 300)}</div> : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function registerAutonomous(app: Hono, store: Store, daemon?: Daemon): void {
  app.get("/autonomous", (c) => {
    if (!daemon)
      return c.html(
        <Layout title="自律モード" path="/autonomous">
          <h1>自律モード</h1>
          <p class="muted">自律モードは動いていません。<code>aut daemon</code> で起動すると、ここに予定・キュー・結果が出ます。</p>
        </Layout>,
      );
    const o = daemon.overview();
    const pending = store.drafts({ status: "pending" }).length;
    const reverify = store.kvByPrefix<ReverifyRecord>("reverify:latest:", 30).map((r) => r.value);
    const quota = store.kvByPrefix<{ kind: string; status: string; utilization?: number; resetsAt?: string; at: string }[]>("quota:", 5);
    const p = o.state.paused;
    return c.html(
      <Layout title="自律モード" path="/autonomous" refreshSec={20}>
        <h1>自律モード</h1>
        {p ? (
          <div class="caution" role="status">
            <strong>停止中: {PAUSE_JP[p.kind] ?? p.kind}</strong>（{fmt(p.at)}）— {p.reason}
            {p.resume_at ? <div>{fmt(p.resume_at)} を過ぎたら自動で再開します。</div> : <div>人が再開するまで止まったままです。</div>}
            <form class="inline" method="post" action="/autonomous/resume">
              <button class="primary" type="submit">再開する</button>
            </form>
          </div>
        ) : (
          <div class="card">
            <span class="ok">動作中</span>（実行中 {o.running.length} 件・待ち {o.queued.length} 件）{" "}
            <form class="inline" method="post" action="/autonomous/pause">
              <button type="submit">一時停止する</button>
            </form>
          </div>
        )}
        {o.state.waiting_rate_limit ? (
          <div class="caution">
            利用枠の回復を待っています（{fmt(o.state.waiting_rate_limit.since)} から{o.state.waiting_rate_limit.resets_at ? `・回復予定 ${fmt(o.state.waiting_rate_limit.resets_at)}` : ""}）: {o.state.waiting_rate_limit.message}
          </div>
        ) : null}
        <div class="grid">
          <div class="card">
            <div class="muted">承認待ちの起票案</div>
            <div class="kpi">
              <a href="/approvals">{pending}</a>
            </div>
            <div class="muted">GitHub への起票は承認した後だけ</div>
          </div>
          <div class="card">
            <div class="muted">連続エラー</div>
            <div class="kpi">{o.state.consecutive_errors}</div>
          </div>
          {quota.flatMap((q) =>
            q.value.map((x) => (
              <div class="card">
                <div class="muted">
                  利用枠 {q.key.replace("quota:", "")}・{x.kind}
                </div>
                <div class="kpi">{x.utilization !== undefined ? `${Math.round(x.utilization * 100)}%` : x.status}</div>
                <div class="muted">{x.resetsAt ? `回復 ${fmt(x.resetsAt)}` : ""}（{fmt(x.at)} 時点）</div>
              </div>
            )),
          )}
        </div>

        <h2>次に予定されたジョブ</h2>
        {o.next.length || o.deploys.length ? (
          <table>
            <thead>
              <tr>
                <th>きっかけ</th>
                <th>次</th>
                <th>内容</th>
              </tr>
            </thead>
            <tbody>
              {o.next.map((n) => (
                <tr>
                  <td>時刻（{n.id}）</td>
                  <td class="nowrap">{fmt(n.at)}</td>
                  <td>{JSON.stringify(n.job)}</td>
                </tr>
              ))}
              {o.deploys.map((d) => (
                <tr>
                  <td>版の変化（{d.target}）</td>
                  <td class="nowrap">{d.poll_interval_sec} 秒ごとに確認</td>
                  <td>
                    いまの版 <code>{d.version ? d.version.slice(0, 12) : "未取得"}</code>（{fmt(d.at)}）
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p class="muted">設定（schedules・triggers）がありません。</p>
        )}

        <h2>実行中・待ち</h2>
        <JobRows jobs={[...o.running, ...o.queued]} />
        <h3>手で投入する</h3>
        <form method="post" action="/autonomous/enqueue" class="card">
          <label>
            種類{" "}
            <select name="kind">
              <option value="scenario">単発実行（シナリオのパス）</option>
              <option value="reverify">再検証（ターゲット ID）</option>
              <option value="analyze">分析のやり直し（実行 ID）</option>
              <option value="investigate">調査（実行 ID）</option>
            </select>
          </label>
          <input type="text" name="value" aria-label="シナリオのパス・ターゲット ID・実行 ID" placeholder="例: scenarios/regression.yaml" required />
          <button type="submit">積む</button>
        </form>

        <h2>直近の結果</h2>
        <JobRows jobs={o.recent} finished />

        <h2>closed 課題の再検証</h2>
        {reverify.length ? (
          <table>
            <thead>
              <tr>
                <th>課題</th>
                <th>結果</th>
                <th>修正の反映</th>
                <th>確かめ方</th>
              </tr>
            </thead>
            <tbody>
              {reverify.map((r) => (
                <tr>
                  <td>
                    {r.issue} {r.title}
                    <div class="muted">{fmt(r.at)}</div>
                  </td>
                  <td>
                    <span class={`pill ${r.outcome === "reproduced" ? "bad" : r.outcome === "fixed" ? "ok" : ""}`}>{OUTCOME_JP[r.outcome] ?? r.outcome}</span>
                  </td>
                  <td>{r.fix_detail}</td>
                  <td>
                    {r.method ?? "-"} {r.run_id ? <a href={`/runs/${r.run_id}`}>{r.run_id}</a> : null}
                    {r.detail ? <div class="muted">{r.detail.slice(0, 300)}</div> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p class="muted">まだありません。</p>
        )}

        <h2>停止・再開の記録</h2>
        {o.state.history.length ? (
          <ul>
            {o.state.history.slice(0, 20).map((h) => (
              <li>
                {fmt(h.at)} {h.event === "paused" ? "停止" : "再開"}
                {h.kind ? `（${PAUSE_JP[h.kind] ?? h.kind}）` : ""} {h.reason ?? ""}
              </li>
            ))}
          </ul>
        ) : (
          <p class="muted">なし</p>
        )}
      </Layout>,
    );
  });

  app.post("/autonomous/resume", (c) => {
    daemon?.resume("Web UI");
    return c.redirect("/autonomous", 303);
  });
  app.post("/autonomous/pause", (c) => {
    daemon?.pause("manual", "Web UI で止めた");
    return c.redirect("/autonomous", 303);
  });
  app.post("/autonomous/enqueue", async (c) => {
    if (!daemon) return c.redirect("/autonomous", 303);
    const f = await c.req.parseBody();
    const kind = String(f.kind ?? "");
    const value = String(f.value ?? "").trim();
    if (!value) return c.redirect("/autonomous", 303);
    const spec = kind === "reverify" ? { reverify: value } : kind === "analyze" ? { analyze: value } : kind === "investigate" ? { investigate: value } : { scenario: value };
    daemon.enqueueManual(spec);
    return c.redirect("/autonomous", 303);
  });
}
