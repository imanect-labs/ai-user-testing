// M1a スパイク（design §14）: mikan-works の主要画面で、a11y スナップショット全体と人間化した観測の量を測る。
// 実行: MIKAN_TEST_TOKEN=mikan-test-token pnpm exec tsx scripts/spikes/snapshot-size.ts http://127.0.0.1:4900
import { mkdirSync, writeFileSync } from "node:fs";
import { PersonaBehavior, Rng, TargetDef } from "../../packages/core/src/index.ts";
import { BrowserSession, closeSharedBrowser, imeType } from "../../packages/browser/src/index.ts";
import { estimateTokens } from "../../packages/runtime/src/prices.ts";

const base = process.argv[2] ?? "http://127.0.0.1:4900";
const token = process.env.MIKAN_TEST_TOKEN ?? "mikan-test-token";
const h = { "content-type": "application/json", "x-test-token": token };
const tenant = `spike${Date.now().toString(36)}`;
await fetch(`${base}/__test/tenants`, { method: "POST", headers: h, body: JSON.stringify({ tenant_id: tenant, name: "スパイク" }) });
await fetch(`${base}/__test/users`, { method: "POST", headers: h, body: JSON.stringify({ tenant_id: tenant, username: `${tenant}m`, password: "pw", display_name: "計測 太郎", department: "営業部", role: "manager" }) });
const target = TargetDef.parse({
  kind: "target", id: "mikan", base_url: base,
  auth: { login: { form_login: { start: "/login", selectors: { username: "#username", password: "#password", submit: "#login" }, success: { role: "button", name: "アカウントメニューを開く" } } } },
});
const s = new BrowserSession({ target, behavior: PersonaBehavior.parse({}), rng: new Rng(1), axe: false });
await s.start();
await s.login(`${tenant}m`, "pw");
const rows: Record<string, unknown>[] = [];
for (const path of ["/", "/expenses", "/expenses/new", "/leaves", "/approvals", "/approvals/board", "/help"]) {
  await s.goto(path);
  const full = await s.page.locator("body").ariaSnapshot({ mode: "ai" });
  const obs = await s.observe();
  rows.push({ path, full_chars: full.length, full_tokens: estimateTokens(full), human_chars: obs.view.text.length, human_tokens: estimateTokens(obs.view.text), refs: obs.view.refs.size, hidden_below: obs.view.hiddenBelow });
}
// canvas 画面での座標操作（vision_required）
await s.goto("/approvals/board");
const canvas = await s.page.locator("canvas").first().boundingBox().catch(() => null);
let canvasClick = "canvas なし";
if (canvas) {
  const r = await s.act({ type: "click_at", x: canvas.x + 20, y: canvas.y + 20 });
  canvasClick = r.ok ? `ok（${r.clicked_element}）` : `NG ${r.error}`;
}
// CDP による IME 入力（変換確定の Enter）: 備考欄で送信されてしまうか（BUG-08）
await s.goto("/expenses/new");
const note = s.page.locator("textarea, input[name=note], input[name=remarks], #note").first();
let ime = "備考欄なし";
if (await note.count()) {
  const before = s.page.url();
  await note.click();
  await imeType(s.page, "出張の交通費です");
  await s.settle();
  ime = s.page.url() !== before ? `変換確定の Enter で画面遷移した（${s.page.url()}）` : "遷移しなかった";
}
await s.close();
await closeSharedBrowser();
await fetch(`${base}/__test/tenants/${tenant}`, { method: "DELETE", headers: h });
const out = { measured_at: new Date().toISOString(), pages: rows, canvasClick, ime };
console.table(rows);
console.log({ canvasClick, ime });
mkdirSync("reports/spikes", { recursive: true });
writeFileSync("reports/spikes/snapshot-size.json", JSON.stringify(out, null, 2));
