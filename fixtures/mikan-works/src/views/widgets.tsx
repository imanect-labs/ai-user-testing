import type { Child } from "hono/jsx";
import type { Mikan } from "../context.ts";
import type { ReqStatus } from "../db.ts";

export function StatusBadge({ status }: { status: ReqStatus | string }) {
  return <span class={`badge st-${status}`}>{status === "経理承認済" ? "経理承認済（精算済）" : status}</span>;
}

/**
 * 入力欄の枠。A11Y-01 が有効だとラベルを出さない（placeholder だけ・薄い文字）。
 * UX-03 が有効だと項目ごとのエラーを出さない（上部の「入力エラー」だけ）。
 */
export function Field({ mk, id, label, error, help, children }: { mk: Mikan; id: string; label: string; error?: string | undefined; help?: Child; children?: Child }) {
  const bad = mk.defects.has("A11Y-01");
  return (
    <div class="field">
      {bad ? null : <label for={id}>{label}</label>}
      {children}
      {help && <div class="help" id={`${id}-help`}>{help}</div>}
      {error && !mk.defects.has("UX-03") && (
        <div class="err" id={`${id}-error`} role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

/** フォーム上部のエラー表示。 */
export function ErrorSummary({ mk, errors }: { mk: Mikan; errors: Record<string, string | undefined> }) {
  const list = Object.values(errors).filter(Boolean) as string[];
  if (list.length === 0) return null;
  if (mk.defects.has("UX-03"))
    return (
      <div class="alert" role="alert">
        入力エラー
      </div>
    );
  return (
    <div class="alert" role="alert">
      <strong>入力内容を確認してください（{list.length} 件）</strong>
      <ul>
        {list.map((m) => (
          <li>{m}</li>
        ))}
      </ul>
    </div>
  );
}

/** 日付の入力。A11Y-02 が有効だとマウスでしか操作できない独自ウィジェットになる。 */
export function DateInput({ mk, id, name, value, label, required }: { mk: Mikan; id: string; name: string; value?: string | null; label: string; required?: boolean }) {
  if (mk.defects.has("A11Y-02")) {
    return (
      <div class="datepicker">
        <input type="hidden" id={id} name={name} value={value ?? ""} />
        <div class="dp-display">{value || "日付を選択"}</div>
        <div class="dp-pop" hidden></div>
      </div>
    );
  }
  return <input type="date" id={id} name={name} value={value ?? ""} required={required} aria-label={mk.defects.has("A11Y-01") ? undefined : label} />;
}

export function Empty({ children }: { children?: Child }) {
  return <p class="muted">{children}</p>;
}

export function yen(n: number | null | undefined): string {
  return n == null ? "" : `¥${n.toLocaleString("ja-JP")}`;
}
