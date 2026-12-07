import type { Hono } from "hono";
import type { Store } from "@aut/store";
import { investigationKey, VERDICT_JP, type StoredInvestigation } from "@aut/core";
import { Cat, Layout, Sev, fmt } from "./layout.tsx";

/** 実行・リプレイ・会社ビュー・費用（FR-10）。 */
export function registerPages(app: Hono, store: Store): void {
  app.get("/", (c) => {
    const runs = store.listRuns(10);
    const month = new Date();
    month.setUTCDate(1);
    month.setUTCHours(0, 0, 0, 0);
    const spend = store.spend(month.toISOString());
    const pending = store.drafts({ status: "pending" });
    const catOf = new Map(store.clusters().map((c) => [c.id, c.category] as const));
    const ideas = pending.filter((d) => catOf.get(d.cluster_id) === "feature_request").length;
    const published = store.drafts({ status: "published" });
    const rejected = store.drafts({ status: "rejected" });
    const decided = published.length + rejected.length;
    return c.html(
      <Layout title="ダッシュボード" path="/">
        <h1>ダッシュボード</h1>
        <div class="grid">
          <div class="card"><div class="muted">今月の実費</div><div class="kpi">${spend.usd.toFixed(2)}</div><div class="muted">換算 ${spend.shadow_usd.toFixed(2)}（サブスク分を API 価格で）</div></div>
          <div class="card"><div class="muted">承認待ちの起票案</div><div class="kpi"><a href="/approvals">{pending.length}</a></div><div class="muted"><a href="/approvals?cat=other">不具合など {pending.length - ideas}</a>／<a href="/approvals?cat=idea">新機能の提案 {ideas}</a></div></div>
          <div class="card"><div class="muted">承認率（精度の目安）</div><div class="kpi">{decided ? Math.round((published.length / decided) * 100) : 0}%</div><div class="muted">起票 {published.length}／却下 {rejected.length}</div></div>
          <div class="card"><div class="muted">入出力トークン（今月）</div><div class="kpi">{Math.round((spend.input + spend.output) / 1000)}k</div></div>
        </div>
        <h2>最近の実行</h2>
        <RunTable runs={runs} />
      </Layout>,
    );
  });

  app.get("/runs", (c) =>
    c.html(
      <Layout title="実行" path="/runs">
        <h1>実行</h1>
        <RunTable runs={store.listRuns(100)} />
      </Layout>,
    ),
  );

  app.get("/runs/:id", (c) => {
    const id = c.req.param("id");
    const run = store.getRun(id);
    if (!run) return c.notFound();
    const eps = store.episodes(id);
    const clusters = store.clusters(id).sort((a, b) => b.priority - a.priority);
    const spend = store.runSpend(id);
    const sim = run.mode === "company";
    return c.html(
      <Layout title={`実行 ${id}`} path="/runs" refreshSec={run.status === "running" ? 10 : undefined}>
        <h1>
          実行 <code>{id}</code> <span class="pill">{run.mode === "company" ? "会社シミュレーション" : "単発"}</span> <span class="pill">{run.status}</span>
        </h1>
        <div class="grid">
          <div class="card"><div class="muted">ターゲット</div><div class="kpi">{run.target}</div></div>
          <div class="card"><div class="muted">エピソード</div><div class="kpi">{eps.length}</div><div class="muted">達成 {eps.filter((e) => e.end === "done").length}／離脱 {eps.filter((e) => ["give_up", "abandoned"].includes(e.end ?? "")).length}</div></div>
          <div class="card"><div class="muted">課題</div><div class="kpi">{clusters.length}</div></div>
          <div class="card"><div class="muted">費用</div><div class="kpi">${spend.usd.toFixed(3)}</div><div class="muted">換算 ${spend.shadow_usd.toFixed(3)}</div></div>
        </div>
        {sim ? <p><a href={`/runs/${id}/company`}>会社ビュー（組織・出来事・社内のやり取り）を見る →</a></p> : null}
        <h2>課題（優先度順）</h2>
        <table>
          <thead><tr><th>課題</th><th>カテゴリ</th><th>重大度</th><th>発生率</th><th>類型</th><th>由来</th><th>調査</th></tr></thead>
          <tbody>
            {clusters.map((cl) => (
              <tr class={invClass(store.getKv<StoredInvestigation>(investigationKey(id, cl.id)))}>
                <td>{cl.title}<div class="muted">{cl.route} {cl.element ?? ""}</div></td>
                <td><Cat c={cl.category} /></td>
                <td><Sev n={cl.severity} /></td>
                <td>{Math.round(cl.exposure_rate * 100)}%</td>
                <td>{cl.archetypes.join("、")}</td>
                <td>{cl.sources.join("+")}{cl.reproduced === true ? " ／再現済" : cl.reproduced === false ? " ／再現せず" : ""}</td>
                <td><Inv inv={store.getKv<StoredInvestigation>(investigationKey(id, cl.id))} /></td>
              </tr>
            ))}
          </tbody>
        </table>
        <h2>エピソード</h2>
        <table>
          <thead><tr><th>ペルソナ（類型）</th><th>目的</th><th>結果</th><th>手数</th><th>費用</th></tr></thead>
          <tbody>
            {eps.map((e) => (
              <tr>
                <td>{e.persona_id}<div class="muted">{e.archetype}{e.detailed_steps?.length ? "（対照実行）" : ""}</div></td>
                <td><a href={`/runs/${id}/episodes/${e.id}`}>{e.goal}</a></td>
                <td class={e.end === "done" ? "ok" : "bad"}>{e.end}<div class="muted">{e.end_reason?.slice(0, 80)}</div></td>
                <td>{e.steps}</td>
                <td>${e.cost_usd.toFixed(4)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Layout>,
    );
  });

  // リプレイ: ステップ送り（スクショ・観測・思考・行動・診断）
  app.get("/runs/:id/episodes/:ep", (c) => {
    const id = c.req.param("id");
    const epId = c.req.param("ep");
    const ep = store.episodes(id).find((e) => e.id === epId);
    if (!ep) return c.notFound();
    const steps = store.steps(id, epId);
    return c.html(
      <Layout title={`リプレイ ${epId}`} path="/runs">
        <p><a href={`/runs/${id}`}>← 実行に戻る</a></p>
        <h1>{ep.goal}</h1>
        <p class="muted">{ep.persona_id}（{ep.archetype}）／{ep.runtime}:{ep.model}／結果: <strong>{ep.end}</strong> {ep.end_reason}</p>
        {steps.map((s) => {
          const a = s.decision.action as Record<string, unknown>;
          const shot = s.screenshot ? `/artifacts/${id}/${s.screenshot.split("/").pop()}` : undefined;
          return (
            <div class="card" id={`step-${s.index}`}>
              <strong>step {s.index}</strong> <span class="pill">{s.decision.feeling}</span> <span class="pill">忍耐 {s.patience}</span> {s.progress ? <span class="pill ok">前進</span> : <span class="pill">停滞</span>}
              {s.outcome.injected ? <span class="pill sev2">注入: {s.outcome.injected.kind}</span> : null}
              {s.outcome.blocked ? <span class="pill sev3">禁止</span> : null}
              <div class="step">
                <div>
                  <p><b>見えたこと</b> {s.decision.seen}</p>
                  <p><b>意図</b> {s.decision.intent}<br /><b>期待</b> {s.decision.expectation}</p>
                  {s.decision.note ? <p><b>メモ</b> {s.decision.note}</p> : null}
                  <p><b>操作</b> <code>{JSON.stringify(a)}</code> → {s.outcome.ok ? <span class="ok">ok</span> : <span class="bad">{s.outcome.error}</span>}</p>
                  {s.outcome.injected ? <p class="muted">{s.outcome.injected.detail}</p> : null}
                  {s.assertions.length ? <p><b>期待の判定</b> {s.assertions.map((x) => `${x.assertion.kind}: ${x.result}${x.detail ? `（${x.detail}）` : ""}`).join(" ／ ")}</p> : null}
                  {s.diagnostics.failed_requests.length || s.diagnostics.page_errors.length ? (
                    <p class="bad"><b>診断</b> {[...s.diagnostics.failed_requests.map((f) => `${f.status} ${f.method} ${f.url}`), ...s.diagnostics.page_errors].join(" ／ ")}</p>
                  ) : null}
                  <details><summary>アクターに渡した観測</summary><pre>{s.observation}</pre></details>
                </div>
                <div>{shot ? <img class="shot" src={shot} alt={`step ${s.index} のスクリーンショット`} loading="lazy" /> : <p class="muted">（スクリーンショットなし）</p>}</div>
              </div>
            </div>
          );
        })}
      </Layout>,
    );
  });

  // 会社ビュー: 組織・出来事・やり取り・KPI
  app.get("/runs/:id/company", (c) => {
    const id = c.req.param("id");
    const evs = store.simEvents(id, 5000);
    const setup = evs.filter((e) => e.kind === "setup");
    const finished = evs.filter((e) => e.kind === "finished");
    return c.html(
      <Layout title="会社ビュー" path="/runs" refreshSec={store.getRun(id)?.status === "running" ? 15 : undefined}>
        <p><a href={`/runs/${id}`}>← 実行に戻る</a></p>
        <h1>会社ビュー</h1>
        {setup.map((s) => {
          const d = s.data as { company: string; employees: { id: string; name: string; dept: string; title: string; llm: boolean }[] };
          const fin = finished.find((f) => (f.data as { company: string }).company === d.company)?.data as { kpi?: Record<string, unknown> } | undefined;
          return (
            <div class="card">
              <h2>{d.company}</h2>
              <table>
                <thead><tr><th>社員</th><th>部署</th><th>役職</th><th>動かし方</th></tr></thead>
                <tbody>{d.employees.map((e) => <tr><td>{e.name}</td><td>{e.dept}</td><td>{e.title}</td><td>{e.llm ? "LLM" : "規則（NPC）"}</td></tr>)}</tbody>
              </table>
              {fin?.kpi ? <><h2>業務 KPI（仮想時刻）</h2><pre>{JSON.stringify(fin.kpi, null, 2)}</pre></> : null}
            </div>
          );
        })}
        <h2>出来事（仮想時刻順）</h2>
        <table>
          <thead><tr><th>仮想時刻</th><th>種別</th><th>内容</th></tr></thead>
          <tbody>
            {evs.filter((e) => e.kind !== "setup" && !isIdleNpc(e)).map((e) => (
              <tr><td class="nowrap">{e.virtual.replace("T", " ").slice(0, 16)}</td><td class="nowrap">{KIND_JP[e.kind] ?? e.kind}</td><td><SimDetail data={e.data} kind={e.kind} /></td></tr>
            ))}
          </tbody>
        </table>
      </Layout>,
    );
  });

  app.get("/ledger", (c) => {
    const rows = store.db.prepare("SELECT allocation, runtime, model, role, COUNT(*) n, SUM(input_tokens) i, SUM(output_tokens) o, SUM(usd) usd, SUM(shadow_usd) s FROM ledger GROUP BY allocation, runtime, model, role ORDER BY usd DESC").all() as Record<string, number | string>[];
    return c.html(
      <Layout title="費用" path="/ledger">
        <h1>費用（台帳）</h1>
        <table>
          <thead><tr><th>配分</th><th>ランタイム</th><th>モデル</th><th>役割</th><th>回数</th><th>入力</th><th>出力</th><th>実費</th><th>換算</th></tr></thead>
          <tbody>{rows.map((r) => <tr><td>{r.allocation}</td><td>{r.runtime}</td><td>{r.model}</td><td>{r.role}</td><td>{r.n}</td><td>{r.i}</td><td>{r.o}</td><td>${Number(r.usd).toFixed(4)}</td><td>${Number(r.s).toFixed(4)}</td></tr>)}</tbody>
        </table>
      </Layout>,
    );
  });
}

function RunTable(props: { runs: ReturnType<Store["listRuns"]> }) {
  return (
    <table>
      <thead><tr><th>実行</th><th>種別</th><th>ターゲット</th><th>状態</th><th>開始</th></tr></thead>
      <tbody>
        {props.runs.map((r) => (
          <tr>
            <td><a href={`/runs/${r.id}`}>{r.id}</a></td>
            <td>{r.mode === "company" ? "会社" : "単発"}</td>
            <td>{r.target}</td>
            <td>{r.status}{r.reason ? <div class="muted">{r.reason.slice(0, 60)}</div> : null}</td>
            <td>{fmt(r.started_at)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const KIND_JP: Record<string, string> = { deliberation: "判断", episode: "操作", deferred: "先送り", message: "連絡", noop: "待機", finished: "終了",
  "org.leave": "休暇", "org.return": "復帰", "org.transfer": "異動", "org.resign": "退職", "org.join": "入社", "probe.violations": "監視", "target.event": "対象", "work.triggered": "業務の発生", "org.hire.done": "入社完了", "org.hire.failed": "入社失敗" };

/** 何もしなかった NPC の判断は出来事として見せない（一覧が埋まって読めなくなるため）。 */
function isIdleNpc(e: { kind: string; data: unknown }): boolean {
  if (e.kind !== "deliberation") return false;
  const d = e.data as Record<string, unknown>;
  return !d.llm && !(Array.isArray(d.actions) && d.actions.length);
}

function invClass(inv: StoredInvestigation | undefined): string | undefined {
  return inv?.verdict === "false_positive" ? "muted" : undefined;
}

/** 調査役の結果（判定・要約・原因の箇所）。 */
function Inv(props: { inv?: StoredInvestigation }) {
  const v = props.inv;
  if (!v) return <span class="muted">未調査</span>;
  return (
    <details>
      <summary>
        <b>{VERDICT_JP[v.verdict]}</b> <span class="muted">（{v.confidence.toFixed(2)}）</span>
      </summary>
      <div>{v.summary}</div>
      {v.root_cause ? <div class="muted">原因: {v.root_cause.explanation} {v.root_cause.locations.join("、")}</div> : null}
    </details>
  );
}

function SimDetail(props: { kind: string; data: unknown }) {
  const d = props.data as Record<string, unknown>;
  if (props.kind === "deliberation") return <span><b>{String(d.name)}</b>（{d.llm ? "LLM" : "NPC"}）: {String(d.thought ?? "")} <span class="muted">{JSON.stringify(d.actions).slice(0, 160)}</span></span>;
  if (props.kind === "episode") return <span>{String(d.goal)} → <b>{String(d.end)}</b> {d.control ? "（対照）" : ""} <span class="muted">{String(d.reason ?? "").slice(0, 80)}／{String(d.virtual_minutes)} 分</span></span>;
  if (props.kind === "message") return <span>{String(d.from)} → {String(d.to)}: {String(d.text)}{d.undeliverable ? `（${String(d.undeliverable)}）` : ""}</span>;
  return <span class="muted">{JSON.stringify(d).slice(0, 200)}</span>;
}
