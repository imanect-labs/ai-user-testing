import type { Mikan } from "../context.ts";
import type { RequestRow } from "../db.ts";

/** 承認・差戻しのフォーム。版（version）と段階（stage）を送り、クリーン版はそれで競合を検出する。 */
export function DecisionForms({ mk, r, back }: { mk: Mikan; r: RequestRow; back: string }) {
  const stage = r.status === "上長承認済" ? "accounting" : "manager";
  const approveLabel = stage === "accounting" ? "経理承認（精算）" : "承認";
  const commentId = `comment-${r.id}`;
  return (
    <div class="row-actions" style="align-items:flex-end;flex-wrap:wrap">
      <form method="post" action={`/approvals/${r.id}/decide`}>
        <input type="hidden" name="version" value={String(r.version)} />
        <input type="hidden" name="stage" value={stage} />
        <input type="hidden" name="back" value={back} />
        <button type="submit" name="action" value="approve" class="primary">
          {approveLabel}
        </button>
      </form>
      <form method="post" action={`/approvals/${r.id}/decide`} class="row-actions" style="gap:6px">
        <input type="hidden" name="version" value={String(r.version)} />
        <input type="hidden" name="stage" value={stage} />
        <input type="hidden" name="back" value={back} />
        {mk.defects.has("A11Y-01") ? null : (
          <label for={commentId} class="sr-only">
            差戻しの理由
          </label>
        )}
        <input type="text" id={commentId} name="comment" placeholder="差戻しの理由" style="min-width:180px" />
        <button type="submit" name="action" value="sendback" class="danger">
          差戻し
        </button>
      </form>
    </div>
  );
}
