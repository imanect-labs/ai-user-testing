import type { Hono } from "hono";
import { daysBetween, jstDateTime } from "../clock.ts";
import { HttpError, sleep, type Env, type Mikan } from "../context.ts";
import { KIND_LABEL, type RequestRow, type UserRow } from "../db.ts";
import { decide, isManagerStageActor, pendingFor, titleOf } from "../domain/requests.ts";
import { me } from "../http/auth.tsx";
import { DecisionForms } from "../views/decision.tsx";
import { page, redirectWith } from "../views/layout.tsx";
import { Empty, StatusBadge } from "../views/widgets.tsx";

export function detailUrl(r: Pick<RequestRow, "id" | "kind">): string {
  return r.kind === "expense" ? `/expenses/${r.id}` : `/requests/${r.id}`;
}

function ApprovalList({ mk, user, rows }: { mk: Mikan; user: UserRow; rows: RequestRow[] }) {
  const now = mk.clock.now();
  return (
    <>
      <div class="actions" style="justify-content:space-between;margin:0 0 12px">
        <h1 style="margin:0">承認待ち</h1>
        <a href="/approvals/board">承認状況ボードを見る</a>
      </div>
      <p class="muted">あなたが承認・差戻しできる申請です（{rows.length} 件）。</p>
      {rows.length === 0 ? (
        <Empty>いま承認待ちの申請はありません。</Empty>
      ) : (
        <table id="approval-list">
          <thead>
            <tr>
              <th>種別</th>
              <th>件名</th>
              <th>申請者</th>
              <th>申請日時</th>
              <th>状態</th>
              <th>処理</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const requester = mk.db.user(r.requester_id);
              const via = r.status === "申請中" ? isManagerStageActor(mk, user, r).via : undefined;
              const approver = mk.db.user(r.approver_id);
              const waited = r.submitted_at ? Math.floor(daysBetween(r.submitted_at, now)) : 0;
              return (
                <tr data-id={String(r.id)}>
                  <td>{KIND_LABEL[r.kind]}</td>
                  <td>
                    <a href={detailUrl(r)}>{titleOf(r)}</a>
                    {r.note ? <div class="muted">{r.note}</div> : null}
                  </td>
                  <td>
                    {requester?.display_name}
                    {requester?.status === "resigned" && <span class="badge resigned">退職者</span>}
                    <div class="muted">{r.department ?? ""}</div>
                  </td>
                  <td>
                    {jstDateTime(r.submitted_at)}
                    {waited >= 1 && <div class="muted">{waited} 日経過</div>}
                  </td>
                  <td>
                    <StatusBadge status={r.status} />
                    {via === "delegate" && <div class="badge escalated">代理承認（{approver?.display_name} さん不在）</div>}
                    {via === "escalation" && <div class="badge escalated">エスカレーション（{approver?.display_name} さん不在のため回付）</div>}
                  </td>
                  <td>
                    <DecisionForms mk={mk} r={r} back="/approvals" />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}

const STATUS_COLORS: Record<string, string> = {
  申請中: "#f2c94c",
  上長承認済: "#56a0d3",
  経理承認済: "#27ae60",
  承認済: "#27ae60",
  差戻し: "#eb5757",
  取消: "#bdbdbd",
};

function boardRows(mk: Mikan, user: UserRow): (RequestRow & { requester_name: string })[] {
  const seeAll = user.role === "accounting" || user.role === "admin" || user.role === "hr";
  return mk.db.all(
    `SELECT r.*, u.display_name AS requester_name FROM requests r JOIN users u ON u.id = r.requester_id
     WHERE r.tenant_id = ? AND r.status != '下書き' AND (? = 1 OR r.requester_id = ? OR u.manager_id = ? OR r.approver_id = ?) ORDER BY r.id`,
    user.tenant_id,
    seeAll ? 1 : 0,
    user.id,
    user.id,
    user.id,
  );
}

function Board({ mk, user }: { mk: Mikan; user: UserRow }) {
  const rows = boardRows(mk, user);
  const accessible = !mk.defects.has("UX-08");
  const data = rows.map((r) => ({ id: r.id, s: r.status, c: STATUS_COLORS[r.status] ?? "#999" }));
  const cols = 12;
  const size = 44;
  const height = Math.max(1, Math.ceil(data.length / cols)) * (size + 6) + 6;
  const js = `(function(){var d=${JSON.stringify(data).replace(/</g, "\\u003c")};var cv=document.getElementById('board');var x=cv.getContext('2d');
x.fillStyle='#fff';x.fillRect(0,0,cv.width,cv.height);
d.forEach(function(it,i){var cx=6+(i%${cols})*${size + 6},cy=6+Math.floor(i/${cols})*${size + 6};x.fillStyle=it.c;x.fillRect(cx,cy,${size},${size});});})();`;
  return (
    <>
      <h1>承認状況ボード</h1>
      <p class="muted">申請 1 件を 1 マスで表示します。</p>
      {accessible && (
        <div class="legend" aria-label="色の凡例">
          {Object.entries(STATUS_COLORS)
            .filter(([k]) => k !== "承認済")
            .map(([k, v]) => (
              <span>
                <span class="sw" style={`background:${v}`} />
                {k === "経理承認済" ? "経理承認済・承認済" : k}
              </span>
            ))}
        </div>
      )}
      <canvas
        id="board"
        width={cols * (size + 6) + 6}
        height={height}
        style="border:1px solid #d8dde3;max-width:100%"
        role={accessible ? "img" : undefined}
        aria-label={accessible ? `承認状況ボード（${rows.length} 件。内訳は下の表を参照）` : undefined}
      />
      <script dangerouslySetInnerHTML={{ __html: js }} />
      {accessible && (
        <>
          <h2>一覧（表形式）</h2>
          <table id="board-table">
            <thead>
              <tr>
                <th>No.</th>
                <th>種別</th>
                <th>件名</th>
                <th>申請者</th>
                <th>状態</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr>
                  <td>
                    <a href={detailUrl(r)}>{r.id}</a>
                  </td>
                  <td>{KIND_LABEL[r.kind]}</td>
                  <td>{titleOf(r)}</td>
                  <td>{r.requester_name}</td>
                  <td>
                    <StatusBadge status={r.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}

export function registerApprovals(app: Hono<Env>): void {
  app.get("/approvals", async (c) => {
    const mk = c.get("mk");
    const user = me(c);
    if (mk.defects.has("NFR-01")) {
      // NFR-01: 申請 1 件ごとに承認経路を再計算する作りで、件数に比例して遅くなる（30ms/件）
      const n = mk.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM requests WHERE tenant_id = ?", user.tenant_id)?.n ?? 0;
      await sleep(30 * Number(n));
    }
    return page(c, "承認", <ApprovalList mk={mk} user={user} rows={pendingFor(mk, user)} />);
  });
  app.get("/approvals/board", (c) => page(c, "承認状況ボード", <Board mk={c.get("mk")} user={me(c)} />));
  app.post("/approvals/:id{[0-9]+}/decide", async (c) => {
    const mk = c.get("mk");
    const b = await c.req.parseBody();
    const back = typeof b.back === "string" && b.back.startsWith("/") && !b.back.startsWith("//") ? b.back : "/approvals";
    const action = b.action === "sendback" ? "sendback" : "approve";
    try {
      const r = await decide(mk, me(c), Number(c.req.param("id")), {
        action,
        version: Number(b.version ?? -1),
        stage: b.stage === "accounting" ? "accounting" : "manager",
        comment: typeof b.comment === "string" ? b.comment : "",
      });
      return redirectWith(c, back, action === "approve" ? `「${titleOf(r)}」を承認しました。` : `「${titleOf(r)}」を差し戻しました。`);
    } catch (e) {
      if (e instanceof HttpError && e.status !== 500) return redirectWith(c, back, e.message, "err");
      throw e;
    }
  });
}
