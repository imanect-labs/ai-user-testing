import type { Context, Hono } from "hono";
import { randomUUID } from "node:crypto";
import { HttpError, type Env, type Mikan } from "../context.ts";
import type { RequestRow, UserRow } from "../db.ts";
import { CATEGORIES, receiptName, saveExpense, validateExpense, type ExpenseForm, type FieldErrors } from "../domain/expenses.ts";
import { isEditable } from "../domain/requests.ts";
import { me } from "../http/auth.tsx";
import { page, redirectWith } from "../views/layout.tsx";
import { DateInput, ErrorSummary, Field } from "../views/widgets.tsx";

interface FormValues {
  date: string;
  category: string;
  amount: string;
  note: string;
}

function ExpenseFormView({ mk, user, existing, values, errors }: { mk: Mikan; user: UserRow; existing: RequestRow | null; values: FormValues; errors: FieldErrors }) {
  const d = mk.defects;
  const manager = mk.db.user(user.manager_id);
  const a11yBad = d.has("A11Y-01");
  // ORG-05: 部署が未設定だと所属表示の整形で落ちる（500）
  const deptLabel = d.has("ORG-05") ? user.department!.trim() : user.department;
  const currentReceipt = existing ? receiptName(mk, existing.receipt_id) : null;
  const action = existing ? `/expenses/${existing.id}` : "/expenses";
  const described = (id: string, err?: string) => (err && !d.has("UX-03") ? `${id}-error` : undefined);
  return (
    <div class="card">
      <h1>{existing ? `経費の編集（No.${existing.id}）` : "経費の申請"}</h1>
      {!d.has("ORG-05") && !user.department && (
        <div class="notice" role="status">
          あなたの部署がまだ設定されていません。申請はできますが、集計に反映されないことがあります。人事担当者に部署の設定を依頼してください。
        </div>
      )}
      {existing?.status === "差戻し" && <div class="notice">この申請は差し戻されています。内容を修正して、もう一度「申請する」を押してください。</div>}
      <p class="muted">
        申請者: {user.display_name}
        {deptLabel ? `（${deptLabel}）` : ""} ／ 承認者: {manager ? `${manager.display_name}（上長）` : "上長なし（経理が確認）"}
      </p>
      <ErrorSummary mk={mk} errors={errors} />
      <form
        method="post"
        action={action}
        enctype="multipart/form-data"
        data-once={d.has("BUG-02") ? undefined : "1"}
        data-autosave={d.has("NFR-02") || existing ? undefined : "expense-new"}
      >
        <input type="hidden" name="client_token" value={randomUUID()} />
        <Field mk={mk} id="date" label="利用日" error={errors.date}>
          <DateInput mk={mk} id="date" name="date" value={values.date} label="利用日" />
        </Field>
        <Field
          mk={mk}
          id="category"
          label="科目"
          error={errors.category}
          help={
            d.has("UX-04") ? undefined : (
              <>
                何に使ったお金かを選びます。迷ったら <a href="/help/expense">経費の申請方法</a> の科目の選び方を見てください。
              </>
            )
          }
        >
          <select id="category" name="category" aria-describedby={described("category", errors.category)}>
            <option value="">{a11yBad ? "科目" : "選択してください"}</option>
            {CATEGORIES.map((cat) => (
              <option value={cat.name} selected={values.category === cat.name}>
                {d.has("UX-04") ? cat.name : `${cat.name}（${cat.hint}）`}
              </option>
            ))}
          </select>
        </Field>
        <Field mk={mk} id="amount" label="金額（円）" error={errors.amount} help={a11yBad ? undefined : "税込の金額を入力します（例: 1200）"}>
          <input type="text" id="amount" name="amount" inputmode="numeric" value={values.amount} placeholder={a11yBad ? "金額" : "例: 1200"} aria-describedby={described("amount", errors.amount)} />
        </Field>
        <Field mk={mk} id="note" label="備考" error={errors.note} help={a11yBad ? undefined : "訪問先・目的など（任意）"}>
          <input
            type="text"
            id="note"
            name="note"
            value={values.note}
            placeholder={a11yBad ? "備考" : "例: A社訪問（品川→新橋）"}
            data-enter-submit={d.has("BUG-08") ? "always" : "guarded"}
            style="width:100%"
          />
        </Field>
        <Field
          mk={mk}
          id="receipt"
          label="領収書"
          error={errors.receipt}
          help={currentReceipt ? `添付済み: ${currentReceipt}（差し替える場合のみファイルを選んでください）` : a11yBad ? undefined : "画像または PDF（5MB まで）"}
        >
          <input type="file" id="receipt" name="receipt" accept="image/*,application/pdf" />
        </Field>
        {d.has("UX-02") ? (
          <div class="actions">
            <button type="submit" name="action" value="draft" class="primary">
              保存
            </button>
            <button type="submit" name="action" value="submit">
              申請
            </button>
          </div>
        ) : (
          <>
            <div class="actions">
              <button type="submit" name="action" value="draft">
                下書き保存
              </button>
              <button type="submit" name="action" value="submit" class="primary">
                申請する
              </button>
            </div>
            <p class="help muted">「下書き保存」では承認者に届きません。内容を確定したら「申請する」を押すと、上長の承認に回ります。</p>
          </>
        )}
      </form>
    </div>
  );
}

function valuesOf(r: RequestRow | null): FormValues {
  return { date: r?.date ?? "", category: r?.category ?? "", amount: r?.amount != null ? String(r.amount) : "", note: r?.note ?? "" };
}

async function readForm(c: Context<Env>): Promise<ExpenseForm> {
  const b = await c.req.parseBody();
  const file = b.receipt instanceof File && b.receipt.size > 0 ? b.receipt : null;
  const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : "");
  return {
    action: str("action") === "submit" ? "submit" : "draft",
    date: str("date").trim(),
    category: str("category").trim(),
    amount: str("amount"),
    note: str("note").trim(),
    clientToken: str("client_token"),
    file,
  };
}

function ownEditable(mk: Mikan, user: UserRow, id: number): RequestRow {
  const r = mk.db.request(id);
  if (!r || r.kind !== "expense" || r.requester_id !== user.id) throw new HttpError(404, "申請が見つかりません");
  if (!isEditable(r)) throw new HttpError(409, "申請済みの経費は編集できません。必要なら取消してから出し直してください。");
  return r;
}

async function handlePost(c: Context<Env>, existing: RequestRow | null) {
  const mk = c.get("mk");
  const user = me(c);
  const f = await readForm(c);
  const { errors, amount } = validateExpense(mk, f);
  if (Object.keys(errors).length > 0) {
    return page(c, "経費の申請", <ExpenseFormView mk={mk} user={user} existing={existing} values={f} errors={errors} />, { status: 400 });
  }
  const saved = await saveExpense(mk, user, existing, f, amount);
  if (f.action === "draft") {
    const msg = mk.defects.has("UX-02") ? "保存しました" : "下書きを保存しました。まだ申請されていません。承認に回すには「申請する」を押してください。";
    return redirectWith(c, `/expenses/${saved.id}`, msg);
  }
  if (mk.defects.has("UX-01")) return c.redirect("/expenses", 303);
  const approver = mk.db.user(saved.approver_id);
  return redirectWith(c, "/expenses", `申請しました（No.${saved.id}）。${approver ? `${approver.display_name}さんの承認待ちです。` : "経理の確認待ちです。"}`);
}

export function registerExpenseForm(app: Hono<Env>): void {
  app.get("/expenses/new", (c) => {
    const user = me(c);
    return page(c, "経費の申請", <ExpenseFormView mk={c.get("mk")} user={user} existing={null} values={valuesOf(null)} errors={{}} />);
  });
  app.post("/expenses", (c) => handlePost(c, null));
  app.get("/expenses/:id{[0-9]+}/edit", (c) => {
    const mk = c.get("mk");
    const user = me(c);
    const r = ownEditable(mk, user, Number(c.req.param("id")));
    return page(c, "経費の編集", <ExpenseFormView mk={mk} user={user} existing={r} values={valuesOf(r)} errors={{}} />);
  });
  app.post("/expenses/:id{[0-9]+}", (c) => {
    const mk = c.get("mk");
    return handlePost(c, ownEditable(mk, me(c), Number(c.req.param("id"))));
  });
}
