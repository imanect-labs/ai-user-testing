import type { Hono } from "hono";
import type { Store } from "@aut/store";
import { type ReportService, REJECT_REASONS } from "@aut/report";
import { Layout, Sev, fmt } from "./layout.tsx";

/**
 * 承認待ち（requirements FR-7.3）。GitHub への書き込みはこの画面の「承認」からだけ行う。
 */
export function registerApprovals(app: Hono, store: Store, report: ReportService | undefined, approver: string): void {
  app.get("/approvals", (c) => {
    const items = report ? report.queue("pending") : store.drafts({ status: "pending" }).map((d) => ({ draft: d, cluster: undefined, notice: undefined }));
    const flash = c.req.query("msg");
    const now = Date.now();
    return c.html(
      <Layout title="承認待ち" path="/approvals">
        <h1>承認待ちの起票案 <span class="pill">{items.length}</span></h1>
        {flash ? <div class="card">{flash}</div> : null}
        {!report ? <div class="caution">GitHub の起票先が設定されていないため、承認しても起票できません（Markdown / JSON への出力は実行ごとに行われます）。</div> : null}
        <p class="muted">承認すると、承認時点の本文で GitHub に起票されます。却下の理由は精度の改善に使われ、同じ起票案は再提示されません。</p>
        {items.map(({ draft: d, cluster, notice }) => (
          <div class="card" id={d.id}>
            <div>
              <strong>{d.kind === "comment" ? `#${d.target_issue} へのコメント案` : d.title}</strong>{" "}
              {cluster ? <Sev n={cluster.severity} /> : null} <span class="pill">{d.sink}</span> <span class="pill">{d.dedup.verdict}</span>{" "}
              <span class="pill">滞留 {Math.max(0, Math.round((now - Date.parse(d.created_at)) / 86_400_000))} 日</span> {d.seen_count > 1 ? <span class="pill">再観測 {d.seen_count} 回</span> : null}
            </div>
            {d.caution.map((x) => <div class="caution">要注意: {x}</div>)}
            {notice ? <div class="caution">{notice}</div> : null}
            {d.dedup.candidates.length ? (
              <details>
                <summary>重複候補 {d.dedup.candidates.length} 件（{d.dedup.reason}）</summary>
                <ul>{d.dedup.candidates.map((k) => <li>[{k.source}] {k.ref} {k.title} — {k.judgement}（{k.score.toFixed(2)}）</li>)}</ul>
              </details>
            ) : null}
            <form method="post" action={`/approvals/${d.id}/approve`}>
              <label>タイトル<input type="text" name="title" value={d.title} /></label>
              <label>本文<textarea name="body" rows={12}>{d.body}</textarea></label>
              <p>
                <button class="primary" type="submit">承認して起票</button>
              </p>
            </form>
            <form method="post" action={`/approvals/${d.id}/reject`} class="inline">
              <select name="reason" aria-label="却下の理由">{REJECT_REASONS.map((r) => <option>{r}</option>)}</select> <button type="submit">却下</button>
            </form>{" "}
            <form method="post" action={`/approvals/${d.id}/snooze`} class="inline"><button type="submit">保留</button></form>
          </div>
        ))}
      </Layout>,
    );
  });

  const go = (msg: string) => `/approvals?msg=${encodeURIComponent(msg)}`;
  app.post("/approvals/:id/approve", async (c) => {
    if (!report) return c.redirect(go("起票先が設定されていません"));
    const b = await c.req.parseBody();
    const r = await report.approveAndPublish(c.req.param("id"), { editedTitle: String(b.title ?? ""), editedBody: String(b.body ?? ""), approver });
    return c.redirect(go(r.status === "published" ? `起票しました: ${r.url}（画像: ${r.screenshots}）` : `${r.status}: ${r.reason}`));
  });
  app.post("/approvals/:id/reject", async (c) => {
    const b = await c.req.parseBody();
    if (report) report.reject(c.req.param("id"), String(b.reason ?? "誤検知"), approver);
    return c.redirect(go("却下しました"));
  });
  app.post("/approvals/:id/snooze", (c) => {
    if (report) report.snooze(c.req.param("id"), approver);
    return c.redirect(go("保留しました"));
  });

  app.get("/drafts", (c) => {
    const all = store.drafts();
    return c.html(
      <Layout title="起票案" path="/drafts">
        <h1>起票案（すべて）</h1>
        <table>
          <thead><tr><th>起票案</th><th>状態</th><th>判定</th><th>作成</th><th>Issue</th></tr></thead>
          <tbody>
            {all.map((d) => (
              <tr>
                <td>{d.title}<div class="muted">{d.fingerprint}</div></td>
                <td>{d.status}{d.reject_reason ? `（${d.reject_reason}）` : ""}</td>
                <td>{d.dedup.verdict}</td>
                <td>{fmt(d.created_at)}</td>
                <td>{d.published ? <a href={d.published.url}>#{d.published.number}</a> : "-"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Layout>,
    );
  });
}
