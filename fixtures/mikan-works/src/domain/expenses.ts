import type { Mikan } from "../context.ts";
import type { RequestRow, UserRow } from "../db.ts";
import { submitRequest } from "./requests.ts";

/** 科目。hint は UX-04 のクリーン版で表示する平易な説明。 */
export const CATEGORIES: { name: string; hint: string }[] = [
  { name: "旅費交通費", hint: "電車・バス・タクシー代、出張の交通費や宿泊費" },
  { name: "会議費", hint: "社内外の打合せでの飲み物・軽食代（1 人 5,000 円以下）" },
  { name: "接待交際費", hint: "取引先との会食や手土産・贈答品" },
  { name: "消耗品費", hint: "文房具・電池・ケーブルなど、10 万円未満の備品" },
  { name: "通信費", hint: "切手・宅配便・携帯電話・モバイル回線の料金" },
  { name: "新聞図書費", hint: "仕事で使う本・新聞・雑誌の購読料" },
  { name: "支払手数料", hint: "銀行の振込手数料や証明書の発行手数料" },
  { name: "諸会費", hint: "業界団体・協会などの年会費や会費" },
];

export type FieldErrors = Partial<Record<"date" | "category" | "amount" | "note" | "receipt" | "department", string>>;

export interface ExpenseForm {
  action: "draft" | "submit";
  date: string;
  category: string;
  amount: string;
  note: string;
  clientToken: string;
  file: File | null;
}

export class AmountFormatError extends Error {}

/**
 * 金額の解釈。クリーン版は全角・カンマ・円記号を受け付ける。
 * BUG-01: 「1,200」のようにカンマを含むと例外（500）になる。
 */
export function parseAmount(mk: Mikan, raw: string): number | null | "invalid" {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (mk.defects.has("BUG-01") && trimmed.includes(",")) {
    // 数値変換を厳密な整数パーサに任せたためカンマで落ちる
    throw new AmountFormatError(`For input string: "${trimmed}"`);
  }
  const n = trimmed.normalize("NFKC").replace(/[,¥\\円\s]/g, "");
  if (!/^\d+$/.test(n)) return "invalid";
  return Number(n);
}

export function validateExpense(mk: Mikan, f: ExpenseForm): { errors: FieldErrors; amount: number | null } {
  const errors: FieldErrors = {};
  const amount = parseAmount(mk, f.amount);
  const strict = f.action === "submit";
  if (f.date && !/^\d{4}-\d{2}-\d{2}$/.test(f.date)) errors.date = "日付は「2026-12-01」の形式で選んでください";
  else if (strict && !f.date) errors.date = "利用日を選んでください";
  if (f.category && !CATEGORIES.some((c) => c.name === f.category)) errors.category = "科目を一覧から選んでください";
  else if (strict && !f.category) errors.category = "科目を選んでください（迷ったら各科目の説明を参考に）";
  if (amount === "invalid") errors.amount = "金額は数字で入力してください（例: 1200 または 1,200）";
  else if (amount !== null && (amount <= 0 || amount > 10_000_000)) errors.amount = "金額は 1 円以上 1,000 万円以下で入力してください";
  else if (strict && amount === null) errors.amount = "金額を入力してください";
  if (f.note.length > 500) errors.note = "備考は 500 文字以内で入力してください";
  if (f.file && f.file.size > 5 * 1024 * 1024) errors.receipt = "領収書のファイルは 5MB 以下にしてください";
  return { errors, amount: amount === "invalid" ? null : amount };
}

async function storeReceipt(mk: Mikan, tenantId: string, file: File | null): Promise<number | null> {
  if (!file || file.size === 0) return null;
  const data = new Uint8Array(await file.arrayBuffer());
  const { lastId } = mk.db.run(
    "INSERT INTO attachments (tenant_id, name, type, data, created_at) VALUES (?,?,?,?,?)",
    tenantId,
    file.name || "receipt",
    file.type || "application/octet-stream",
    data,
    mk.clock.iso(),
  );
  return lastId;
}

/**
 * 経費の保存（新規・更新）と申請。検証済みであることが前提。
 * 欠陥: BUG-02（二重送信で 2 件）、BUG-03（差戻し後の再申請で添付が消える）、BUG-07（下書き保存で備考が消える）。
 */
export async function saveExpense(mk: Mikan, me: UserRow, existing: RequestRow | null, f: ExpenseForm, amount: number | null): Promise<RequestRow> {
  const { db, clock, defects } = mk;
  // BUG-07: 下書き保存のときだけ備考が保存されない
  const note = f.action === "draft" && defects.has("BUG-07") ? null : f.note || null;
  const newReceipt = await storeReceipt(mk, me.tenant_id, f.file);
  const now = clock.iso();
  let id: number;
  if (!existing) {
    if (!defects.has("BUG-02") && f.clientToken) {
      const dup = db.get<RequestRow>("SELECT * FROM requests WHERE requester_id = ? AND client_token = ?", me.id, f.clientToken);
      if (dup) return dup; // 同じフォームからの二重送信は 1 件にまとめる
    }
    id = db.run(
      "INSERT INTO requests (tenant_id, kind, requester_id, status, department, date, category, amount, note, receipt_id, client_token, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
      me.tenant_id,
      "expense",
      me.id,
      "下書き",
      me.department,
      f.date || null,
      f.category || null,
      amount,
      note,
      newReceipt,
      f.clientToken || null,
      now,
      now,
    ).lastId;
    db.addEvent({ request_id: id, actor_id: me.id, action: "create", from_status: null, to_status: "下書き", version_before: null, comment: null, at: now });
  } else {
    id = existing.id;
    let receipt = newReceipt ?? existing.receipt_id;
    // BUG-03: 差戻し後に再申請すると、ファイルを選び直さない限り添付が外れる
    if (defects.has("BUG-03") && existing.status === "差戻し" && f.action === "submit" && newReceipt == null) receipt = null;
    db.run(
      "UPDATE requests SET date = ?, category = ?, amount = ?, note = ?, receipt_id = ?, updated_at = ?, version = version + 1 WHERE id = ?",
      f.date || null,
      f.category || null,
      amount,
      note,
      receipt,
      now,
      id,
    );
  }
  const saved = db.request(id)!;
  if (f.action === "submit") return submitRequest(mk, saved, me);
  return saved;
}

export function receiptName(mk: Mikan, receiptId: number | null): string | null {
  if (receiptId == null) return null;
  return mk.db.get<{ name: string }>("SELECT name FROM attachments WHERE id = ?", receiptId)?.name ?? null;
}
