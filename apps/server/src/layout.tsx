import type { Child } from "hono/jsx";
import { CATEGORY_JP, type FindingCategory } from "@aut/core";

const CSS = `
:root{--bg:#f7f7f5;--fg:#1d1d1f;--muted:#6b6b70;--card:#fff;--line:#e3e3e0;--accent:#d9480f;--ok:#2b8a3e;--warn:#e67700;--bad:#c92a2a;--idea:#6741d9}
@media (prefers-color-scheme: dark){:root{--bg:#161617;--fg:#eee;--muted:#a0a0a8;--card:#1f1f21;--line:#333;--accent:#ff8a3d;--idea:#b197fc}}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;background:var(--bg);color:var(--fg);font-size:14px;line-height:1.6}
header{display:flex;gap:16px;align-items:center;padding:10px 20px;border-bottom:1px solid var(--line);background:var(--card);position:sticky;top:0;z-index:2}
header a{color:var(--fg);text-decoration:none}header .brand{font-weight:700;margin-right:12px}header nav{display:flex;gap:14px;flex-wrap:wrap}
header nav a[aria-current=page]{color:var(--accent);font-weight:600}
main{max-width:1180px;margin:0 auto;padding:20px}h1{font-size:20px;margin:4px 0 16px}h2{font-size:16px;margin:20px 0 8px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin-bottom:12px}
table{width:100%;border-collapse:collapse;background:var(--card)}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}td.nowrap{white-space:nowrap}th{color:var(--muted);font-weight:600;font-size:12px}
.muted{color:var(--muted)}.pill{display:inline-block;padding:0 8px;border-radius:99px;border:1px solid var(--line);font-size:12px;white-space:nowrap}
.cat-idea{color:var(--idea);border-color:var(--idea);background:color-mix(in srgb,var(--idea) 10%,transparent);font-weight:600}
.card.idea{border-left:4px solid var(--idea)}.filters{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 12px}.filters a{text-decoration:none}
.filters a[aria-current=page]{background:var(--accent);border-color:var(--accent);color:#fff}
a:focus-visible,button:focus-visible,select:focus-visible,input:focus-visible,textarea:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.sev3,.sev4{color:var(--bad);border-color:var(--bad)}.sev2{color:var(--warn);border-color:var(--warn)}.ok{color:var(--ok)}.bad{color:var(--bad)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}.kpi{font-size:22px;font-weight:700}
.step{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:12px}@media (max-width:800px){.step{grid-template-columns:1fr}}
img.shot{max-width:100%;border:1px solid var(--line);border-radius:6px}pre{white-space:pre-wrap;word-break:break-word;font-size:12px;background:var(--bg);padding:8px;border-radius:6px;max-height:320px;overflow:auto}
form.inline{display:inline}button,.btn{font:inherit;padding:5px 12px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}textarea,input[type=text]{width:100%;font:inherit;padding:6px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg)}
.caution{background:color-mix(in srgb,var(--warn) 12%,transparent);border-left:3px solid var(--warn);padding:6px 10px;border-radius:4px;margin:6px 0}
a{color:var(--accent)}details summary{cursor:pointer}
code{word-break:break-all}
@media (max-width:800px){main{padding:12px 16px}table{display:block;overflow-x:auto}header{flex-wrap:wrap;gap:8px}}
`;

export function Layout(props: { title: string; path: string; refreshSec?: number; children?: Child }) {
  const nav: [string, string][] = [
    ["/", "ダッシュボード"],
    ["/runs", "実行"],
    ["/approvals", "承認待ち"],
    ["/drafts", "起票案"],
    ["/ledger", "費用"],
  ];
  return (
    <html lang="ja">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{props.title} — AI ユーザーテスト</title>
        {props.refreshSec ? <meta http-equiv="refresh" content={String(props.refreshSec)} /> : null}
        <style>{CSS}</style>
      </head>
      <body>
        <header>
          <a class="brand" href="/">AI ユーザーテスト</a>
          <nav aria-label="メイン">
            {nav.map(([href, label]) => (
              <a href={href} aria-current={(href === "/" ? props.path === "/" : props.path.startsWith(href)) ? "page" : undefined}>
                {label}
              </a>
            ))}
          </nav>
        </header>
        <main>{props.children}</main>
      </body>
    </html>
  );
}

export function Sev(props: { n: number }) {
  return <span class={`pill sev${props.n}`}>重大度 {props.n}</span>;
}

/** 分類のバッジ。新機能の提案は色を変えて目立たせる */
export function Cat(props: { c?: FindingCategory | string }) {
  if (!props.c) return null;
  const label = CATEGORY_JP[props.c as FindingCategory] ?? props.c;
  return <span class={`pill${props.c === "feature_request" ? " cat-idea" : ""}`}>{label}</span>;
}

export function fmt(iso?: string | null): string {
  if (!iso) return "-";
  try {
    return new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", hour12: false });
  } catch {
    return iso;
  }
}
