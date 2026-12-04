import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Request, type Response } from "playwright";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { type BrowserAction, type ActionOutcome, type Diagnostics, type TargetDef, PersonaBehavior, Rng, resolveSecret, sha256 } from "@aut/core";
import { parseSnapshot, humanize, nodeLabel, allNodes, type HumanView, type SnapNode } from "./snapshot.ts";
import { clickPoint, injectTypos, readingFactor, realisticVariant } from "./behavior.ts";
import { imeType, needsIme } from "./ime.ts";
import { collectFacts, type PageFacts } from "./assertions.ts";

// 起動中の Promise を共有する（並列のエピソードが同時に呼ぶと 2 つ起動し、片方が閉じられずにプロセスが終わらなくなる）
let shared: Promise<Browser> | undefined;
export function sharedBrowser(): Promise<Browser> {
  if (!shared) {
    const p = chromium.launch({ headless: true });
    shared = p;
    const forget = () => {
      if (shared === p) shared = undefined;
    };
    p.then((b) => b.on("disconnected", forget), forget);
  }
  return shared;
}
export async function closeSharedBrowser(): Promise<void> {
  const p = shared;
  shared = undefined;
  const b = p && (await p.catch(() => undefined));
  await b?.close().catch(() => {});
}

/**
 * 選択肢を、人が一覧を見て選ぶように選ぶ: 表示文字列の完全一致 → 値の一致 → 表示文字列を含む唯一の選択肢。
 * （例: 「井上 智子」で「井上 智子（営業部・上長）」を選ぶ）。曖昧・該当なしなら、選択肢を並べたエラーにする
 * （一覧を開いて見たのと同じ情報が被験者に返る）。
 */
export async function selectByText(loc: Locator, value: string): Promise<string> {
  const opts = await loc.evaluate((el) => [...(el as HTMLSelectElement).options].map((o) => ({ value: o.value, label: (o.label || o.textContent || "").trim() })), undefined, { timeout: 5000 });
  const norm = (s: string) => s.normalize("NFKC").replace(/\s+/g, "");
  const v = norm(value);
  const partial = v ? opts.filter((o) => norm(o.label).includes(v)) : [];
  const hit = opts.find((o) => norm(o.label) === v) ?? opts.find((o) => o.value === value) ?? (partial.length === 1 ? partial[0] : undefined);
  const list = opts.map((o) => o.label).slice(0, 15).join(" / ");
  if (!hit) throw new Error(partial.length > 1 ? `「${value}」に当てはまる選択肢が複数ある（${partial.map((o) => o.label).join(" / ")}）` : `選択肢に「${value}」は無い（選択肢: ${list}）`);
  await loc.selectOption({ value: hit.value }, { timeout: 5000 });
  return hit.label;
}

/** 開いたまま配信を続けるリクエスト（EventSource・SSE の受信）。応答待ちに数えない。 */
export function isStreamingRequest(r: Pick<Request, "resourceType" | "headers">): boolean {
  return r.resourceType() === "eventsource" || (r.headers()["accept"] ?? "").includes("text/event-stream");
}

/** ID を含む URL パスを正規化する（/expenses/123 → /expenses/:id）。 */
export function normalizeRoute(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname.split("/").map((s) => (/^\d+$|^[0-9a-f-]{8,}$|^[A-Za-z]+_[0-9a-z]{8,}$/i.test(s) ? ":id" : s)).join("/") || "/";
  } catch {
    return url;
  }
}

export function matchPath(pattern: string, path: string): boolean {
  const re = new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "§").replace(/\*/g, "[^/]*").replace(/§/g, ".*") + "/?$");
  return re.test(path);
}

export interface Observation {
  view: HumanView;
  raw: string;
  hash: string;
  url: string;
  route: string;
  title: string;
  facts: PageFacts;
  screenshot?: string;
}

export interface SessionOptions {
  target: TargetDef;
  behavior: PersonaBehavior;
  rng: Rng;
  role?: string; // actor.blocked の unless_role 判定用
  viewport?: { width: number; height: number };
  storageState?: string;
  artifactDir?: string;
  axe?: boolean;
  /** 人間らしい誤り（押し間違い・誤字・入力のゆらぎ）を入れない。調査役が状態を正確に確かめるとき用 */
  exact?: boolean;
}

/** exact のときの行動（キーボード操作扱いでクリック点をずらさず、誤字も入れない） */
const EXACT_BEHAVIOR = PersonaBehavior.parse({ input: "keyboard_only", it_skill: 5, typing: { error_rate: 0, ime_error_rate: 0 } });

/**
 * 1 アクター = 1 ブラウザコンテキスト（Cookie・ストレージを分離）。ブラウザは本ツールのプロセスに常駐する（design §4.1.1）。
 * 行動モデル（誤操作・誤字・IME）と記録（診断・一過性表示）はこの層で行う。
 */
export class BrowserSession {
  context!: BrowserContext;
  page!: Page;
  private consoleErrors: string[] = [];
  private pageErrors: string[] = [];
  private failed: Diagnostics["failed_requests"] = [];
  /** 応答待ちのリクエスト。開いたままの配信（SSE など）は含めない（含めると画面が落ち着いたと判定できない） */
  private readonly inflight = new Map<Request, number>(); // リクエスト → 開始時刻
  private axeChecked = new Set<string>();
  private axeSource?: string;
  last?: Observation;
  readonly viewport: { width: number; height: number };
  blockedHits: string[] = [];
  private creds?: { username: string; password: string; employee?: { given?: string; family?: string } };
  private expiredFlag = false;

  constructor(readonly opts: SessionOptions) {
    this.viewport = opts.viewport ?? { width: 1280, height: 800 };
  }

  async start(): Promise<void> {
    const browser = await sharedBrowser();
    this.context = await browser.newContext({ viewport: this.viewport, locale: "ja-JP", timezoneId: "Asia/Tokyo", storageState: this.opts.storageState });
    this.context.setDefaultTimeout(8000);
    await this.context.addInitScript(TRANSIENT_OBSERVER);
    await this.installRouting();
    this.page = await this.context.newPage();
    this.page.on("console", (m) => {
      if (m.type() === "error") this.consoleErrors.push(m.text().slice(0, 300));
    });
    this.page.on("pageerror", (e) => this.pageErrors.push(String(e.message).slice(0, 300)));
    this.page.on("request", (r: Request) => {
      if (!isStreamingRequest(r)) this.inflight.set(r, Date.now());
    });
    // 画面を移ると、前の画面で応答待ちだったリクエストは finished も failed も出ないことがある。
    // 残すと「落ち着かない画面」と判定し続け、毎回上限まで待つ（遅延の誤検知と忍耐の誤った減少）ので捨てる
    this.page.on("framenavigated", (f) => {
      if (f !== this.page.mainFrame()) return;
      const now = Date.now();
      for (const [r, at] of this.inflight) if (at < now && !r.isNavigationRequest()) this.inflight.delete(r);
    });
    this.page.on("requestfinished", (r: Request) => this.inflight.delete(r));
    this.page.on("requestfailed", (r: Request) => {
      this.inflight.delete(r);
      if (!r.failure()?.errorText.includes("ERR_ABORTED")) this.failed.push({ method: r.method(), url: r.url(), status: 0, body_excerpt: r.failure()?.errorText });
    });
    this.page.on("response", async (r: Response) => {
      // 応答の種類で配信と分かったもの（fetch で読む SSE など）は、終わるのを待たない
      if ((r.headers()["content-type"] ?? "").includes("text/event-stream")) this.inflight.delete(r.request());
      if (r.status() >= 400 && r.request().resourceType() !== "image") {
        let body = "";
        try {
          body = (await r.text()).slice(0, 200);
        } catch {
          /* ignore */
        }
        this.failed.push({ method: r.request().method(), url: r.url(), status: r.status(), body_excerpt: body });
      }
    });
  }

  private async installRouting(): Promise<void> {
    const t = this.opts.target;
    const allowed = new Set([new URL(t.base_url).origin, ...t.allowed_origins.map((o) => new URL(o).origin)]);
    const inject = t.network.inject_headers;
    const injectHeaders: Record<string, string> = {};
    if (inject) for (const [k, ref] of Object.entries(inject.headers)) injectHeaders[k] = resolveSecret(ref) ?? "";
    await this.context.route("**/*", async (route) => {
      const req = route.request();
      let u: URL;
      try {
        u = new URL(req.url());
      } catch {
        return route.continue();
      }
      if (u.protocol === "data:" || u.protocol === "blob:") return route.continue();
      if (!allowed.has(u.origin)) return route.abort("blockedbyclient");
      const blocked = t.actor.blocked.find((b) => matchPath(b.url, u.pathname) && !(b.unless_role && b.unless_role === this.opts.role));
      if (blocked && (req.isNavigationRequest() || req.method() !== "GET")) {
        this.blockedHits.push(`${u.pathname}: ${blocked.reason}`);
        return route.abort("blockedbyclient");
      }
      if (inject && inject.hosts.includes(u.hostname)) return route.continue({ headers: { ...req.headers(), ...injectHeaders } });
      return route.continue();
    });
  }

  /** ログインはハーネスが行う（アクターに秘密を渡さない。design §13）。 */
  /** ログイン画面が出ているか（セッション切れの検知）。 */
  async isLoginPage(): Promise<boolean> {
    const fl = this.opts.target.auth.login.form_login;
    return this.page.locator(fl.selectors.username).first().isVisible({ timeout: 300 }).catch(() => false);
  }

  /** ログイン画面に戻されていたら、ハーネスが再ログインする（利用者は自分のパスワードを知っている）。戻り値: 再ログインしたか。 */
  async reloginIfNeeded(markExpired: boolean): Promise<boolean> {
    if (!this.creds || !(await this.isLoginPage())) return false;
    const back = this.page.url();
    await this.login(this.creds.username, this.creds.password, this.creds.employee);
    if (markExpired) this.expiredFlag = true;
    if (!/login/.test(new URL(back).pathname)) await this.goto(back).catch(() => {});
    return true;
  }

  async login(username: string, password: string, employee?: { given?: string; family?: string }): Promise<void> {
    this.creds = { username, password, employee };
    const fl = this.opts.target.auth.login.form_login;
    const base = this.opts.target.base_url;
    void base;
    await this.page.goto(this.expand(fl.start));
    if (fl.wait_url) await this.page.waitForURL(`**${fl.wait_url}**`).catch(() => {});
    await this.page.fill(fl.selectors.username, username);
    await this.page.fill(fl.selectors.password, password);
    await this.page.click(fl.selectors.submit);
    if (fl.password_change) {
      const nw = this.page.locator(fl.password_change.selectors.new);
      if (await nw.isVisible({ timeout: 1500 }).catch(() => false)) {
        const np = `${password}A1!`;
        await nw.fill(np);
        await this.page.fill(fl.password_change.selectors.confirm, np);
        await this.page.keyboard.press("Enter");
      }
    }
    if (fl.profile_update && employee) {
      const s = this.page.locator(fl.profile_update.when_selector);
      if (await s.isVisible({ timeout: 1000 }).catch(() => false)) {
        await s.fill(employee.given ?? "太郎");
        await this.page.keyboard.press("Enter");
      }
    }
    const ok = fl.success;
    if ("role" in ok) await this.page.getByRole(ok.role as never, { name: ok.name }).first().waitFor({ timeout: 10000 });
    else if ("selector" in ok) await this.page.locator(ok.selector).first().waitFor({ timeout: 10000 });
    else await this.page.waitForURL((u) => !u.toString().includes(ok.url_not_contains), { timeout: 10000 });
  }

  /** ターゲット定義の URL テンプレート（{{base_url}} / {{api_base}}）を展開する。 */
  expand(url: string): string {
    const t = this.opts.target;
    const u = url.replace(/\{\{\s*base_url\s*\}\}/g, t.base_url).replace(/\{\{\s*api_base\s*\}\}/g, t.api_base ?? t.base_url);
    return new URL(u, t.base_url).toString();
  }

  async goto(url: string): Promise<void> {
    await this.page.goto(this.expand(url), { waitUntil: "domcontentloaded" });
    await this.settle();
  }

  /** 通信と描画が落ち着くまで待つ（最大 waitMs）。所要時間を返す。 */
  /** 応答待ちの数。15 秒を超えて残っているものは取り残し（イベントが来なかったもの）とみなして数えない。 */
  private pendingCount(): number {
    const stale = Date.now() - 15_000;
    let n = 0;
    for (const at of this.inflight.values()) if (at >= stale) n++;
    return n;
  }

  async settle(waitMs = 6000): Promise<number> {
    const t0 = Date.now();
    await this.page.waitForLoadState("domcontentloaded").catch(() => {});
    while (Date.now() - t0 < waitMs) {
      if (this.pendingCount() === 0) {
        await new Promise((r) => setTimeout(r, 150));
        if (this.pendingCount() === 0) break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return Date.now() - t0;
  }

  async observe(opts: { screenshot?: boolean; maxLines?: number; name?: string } = {}): Promise<Observation> {
    const raw = await this.page.locator("body").ariaSnapshot({ mode: "ai", boxes: true, timeout: 8000 }).catch(() => "- generic: (読み込み中)");
    const roots = parseSnapshot(raw);
    const view = humanize(roots, { viewport: this.viewport, readingFactor: readingFactor(this.opts.behavior), maxLines: opts.maxLines ?? 160 });
    const url = this.page.url();
    const route = normalizeRoute(url);
    const transient = await this.drainTransient();
    const facts = await collectFacts(this.page, transient).catch(() => ({ url, text: "", transient, tables: [], lists: [], fields: [] }));
    let screenshot: string | undefined;
    const needVision = this.opts.target.vision_required.some((p) => matchPath(p, new URL(url).pathname));
    if ((opts.screenshot || needVision || this.opts.behavior.visual) && this.opts.artifactDir) {
      screenshot = `${this.opts.artifactDir}/${opts.name ?? Date.now()}.png`;
      await this.page.screenshot({ path: screenshot }).catch(() => (screenshot = undefined));
    }
    const transientLine = transient.length ? `\n（一瞬表示されたメッセージ: ${transient.join(" / ")}）` : "";
    const caret = await this.caretHint();
    const title = await this.page.title().catch(() => "");
    const header = `画面: ${title}（${new URL(url).pathname}）`;
    const obs: Observation = { view: { ...view, text: `${header}\n${view.text}${transientLine}${caret}` }, raw, hash: sha256(raw).slice(0, 16), url, route, title, facts, screenshot };
    this.last = obs;
    return obs;
  }

  /** いまの画面の事実（期待の再判定用）。観測は作らない。 */
  async currentFacts(): Promise<PageFacts> {
    return collectFacts(this.page, []);
  }

  /** 入力欄として表示されない編集領域（書式つきの本文など）に入力位置があるとき、それを伝える。 */
  private async caretHint(): Promise<string> {
    const hint = await this.page
      .evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || !el.isContentEditable) return "";
        const named = el.getAttribute("aria-label") || el.getAttribute("role");
        if (named) return ""; // 入力欄として見えている
        const text = (el.innerText || "").trim().replace(/\s+/g, " ");
        return text ? `本文の編集領域（今の内容: ${text.slice(0, 60)}${text.length > 60 ? "…" : ""}）` : "本文の編集領域（空）";
      })
      .catch(() => "");
    return hint ? `\n（入力位置: ${hint}。ref を付けない type でここに打てる）` : "";
  }

  private async drainTransient(): Promise<string[]> {
    return this.page.evaluate(() => {
      const w = window as unknown as { __autTransient?: string[] };
      const out = w.__autTransient ?? [];
      w.__autTransient = [];
      return out;
    }).catch(() => []);
  }

  /** 診断を取り出してリセットする。 */
  takeDiagnostics(latencyMs: number): Diagnostics {
    const d: Diagnostics = {
      console_errors: this.consoleErrors.splice(0),
      page_errors: this.pageErrors.splice(0),
      failed_requests: this.failed.splice(0),
      latency_ms: latencyMs,
      axe_violations: [],
      transient: [],
      session_expired: this.expiredFlag,
    };
    this.expiredFlag = false;
    return d;
  }

  /** a11y 自動検査（ルートごとに 1 回）。wcag22aa を明示的に有効にする（research/04 §1.2）。 */
  async axeOnce(route: string): Promise<Diagnostics["axe_violations"]> {
    if (this.opts.axe === false || this.axeChecked.has(route)) return [];
    this.axeChecked.add(route);
    if (!this.axeSource) {
      const req = createRequire(import.meta.url);
      this.axeSource = readFileSync(req.resolve("axe-core/axe.min.js"), "utf8");
    }
    try {
      await this.page.addScriptTag({ content: this.axeSource });
      const res = await this.page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: { id: string; impact: string | null; nodes: unknown[]; help: string }[] }> } }).axe;
        const r = await axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] } });
        return r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help }));
      });
      return res;
    } catch {
      return [];
    }
  }

  private refNode(ref: string): SnapNode | undefined {
    const seen = this.last?.view.refs.get(ref);
    if (seen || !this.opts.exact || !this.last) return seen;
    // 調査役は画面外の要素も扱う（人間化した観測ではなく、ページ全体のスナップショットから探す）
    return allNodes(parseSnapshot(this.last.raw)).find((n) => n.ref === ref);
  }

  private async describeAt(x: number, y: number): Promise<string> {
    return this.page.evaluate(([px, py]) => {
      const el = document.elementFromPoint(px!, py!);
      if (!el) return "(何もない場所)";
      const t = (el.getAttribute("aria-label") || (el as HTMLElement).innerText || el.getAttribute("value") || "").trim().slice(0, 30);
      return `${el.tagName.toLowerCase()} "${t}"`;
    }, [x, y]);
  }

  /** 行動の実行。行動モデル（誤クリック・誤字・IME）をここで適用する。 */
  async act(action: BrowserAction): Promise<ActionOutcome> {
    const before = this.page.url();
    const base: ActionOutcome = { ok: true, harness_error: false, url_before: before, url_after: before };
    const b = this.opts.exact ? EXACT_BEHAVIOR : this.opts.behavior;
    const rng = this.opts.rng;
    const blockedBefore = this.blockedHits.length;
    try {
      switch (action.type) {
        case "observe":
        case "wait":
          if (action.type === "wait") await new Promise((r) => setTimeout(r, Math.min(action.seconds, 10) * 1000));
          break;
        case "click":
        case "check": {
          const n = this.refNode(action.ref);
          if (!n) return { ...base, ok: false, error: `ref ${action.ref} は今の画面に無い`, harness_error: false };
          const loc = this.page.locator(`aria-ref=${action.ref}`);
          base.locator = await loc.normalize().then(String).catch(() => undefined);
          if (n.box && b.input !== "keyboard_only") {
            const p = clickPoint(n.box, b, rng);
            if (p.jittered) {
              const hit = await this.describeAt(p.x, p.y);
              base.clicked_element = hit;
              const intended = nodeLabel(n);
              const intendedText = (n.name ?? n.text ?? "").slice(0, 30);
              if (!hit.includes(intendedText)) base.injected = { kind: "misclick", detail: `意図: ${intended} / 実際: ${hit}（ずれ ${Math.round(Math.hypot(p.x - (n.box.x + n.box.w / 2), p.y - (n.box.y + n.box.h / 2)))}px）` };
            }
            await this.page.mouse.click(p.x, p.y);
          } else {
            await loc.click({ timeout: 5000 });
          }
          break;
        }
        case "click_at":
          base.clicked_element = await this.describeAt(action.x, action.y);
          await this.page.mouse.click(action.x, action.y);
          break;
        case "hover": {
          const loc = this.page.locator(`aria-ref=${action.ref}`);
          await loc.hover({ timeout: 5000 });
          break;
        }
        case "type": {
          if (!action.ref) {
            // ref なし: いま入力位置がある所（クリックして選んだ本文など）に打つ
            const editable = await this.page.evaluate(() => {
              const el = document.activeElement as HTMLElement | null;
              return !!el && (el.isContentEditable || el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !["button", "submit", "checkbox", "radio", "file"].includes(el.type)));
            });
            if (!editable) return { ...base, ok: false, error: "入力できる場所が選ばれていない（先に入力したい所をクリックする）" };
            const typos = injectTypos(action.text, b, rng);
            if (typos.injected.length) base.injected = { kind: "typo", detail: typos.injected.join(", ") };
            if (needsIme(typos.text) && this.opts.target.actor.ime === "cdp_composition") await imeType(this.page, typos.text);
            else await this.page.keyboard.type(typos.text, { delay: 10 });
            if (action.submit) await this.page.keyboard.press("Enter");
            break;
          }
          const n = this.refNode(action.ref);
          if (!n) return { ...base, ok: false, error: `ref ${action.ref} は今の画面に無い` };
          const loc = this.page.locator(`aria-ref=${action.ref}`);
          base.locator = await loc.normalize().then(String).catch(() => undefined);
          // 日付・時刻の入力欄は、キーボードの 1 文字ずつの入力では値にならない（Chromium は年/月/日の区画に分かれる）。
          // 人間はピッカーか区画ごとに入れるので、同じ結果になるよう正規化して値を設定する（誤字は注入しない）
          const inputType = await loc.evaluate((el) => (el instanceof HTMLInputElement ? el.type : el instanceof HTMLSelectElement ? "select" : "")).catch(() => "");
          // 選択欄に文字を打っても入らない（打った文字が別の欄に入ることもある）。人は一覧から選ぶので、選ぶ操作として扱う
          if (inputType === "select") {
            await selectByText(loc, action.text);
            break;
          }
          if (["date", "time", "month", "week", "datetime-local"].includes(inputType)) {
            const v = normalizeDateValue(action.text, inputType);
            if (!v) return { ...base, ok: false, error: `「${action.text}」は日付として入力できなかった` };
            await loc.fill(v);
            break;
          }
          await loc.click({ timeout: 5000 });
          await loc.fill("").catch(() => {});
          let text = action.text;
          const variant = this.opts.exact ? { text, variant: undefined } : realisticVariant(text, b, rng);
          text = variant.text;
          const typos = injectTypos(text, b, rng);
          text = typos.text;
          const notes = [...(variant.variant ? [variant.variant] : []), ...typos.injected];
          if (notes.length) base.injected = { kind: "typo", detail: notes.join(", ") };
          if (needsIme(text) && this.opts.target.actor.ime === "cdp_composition") await imeType(this.page, text);
          else await this.page.keyboard.type(text, { delay: 10 });
          if (action.submit) await this.page.keyboard.press("Enter");
          break;
        }
        case "select": {
          const loc = this.page.locator(`aria-ref=${action.ref}`);
          base.locator = await loc.normalize().then(String).catch(() => undefined);
          await selectByText(loc, action.value);
          break;
        }
        case "drag":
          await this.page.locator(`aria-ref=${action.from_ref}`).dragTo(this.page.locator(`aria-ref=${action.to_ref}`));
          break;
        case "upload": {
          const rel = this.opts.target.actor.files[action.file_id];
          if (!rel) return { ...base, ok: false, error: `ファイル ${action.file_id} は手元に無い` };
          // ターゲット定義のファイルからの相対パスとして解決する
          const dir = (this.opts.target as { __dir?: string }).__dir ?? process.cwd();
          const path = isAbsolute(rel) ? rel : resolvePath(dir, rel);
          const loc = this.page.locator(`aria-ref=${action.ref}`);
          const isFileInput = await loc.evaluate((el) => el instanceof HTMLInputElement && el.type === "file").catch(() => false);
          if (isFileInput) await loc.setInputFiles(path);
          else {
            // 「アップロード」ボタンなど: 人と同じく押して、開いたファイル選択でファイルを選ぶ
            const chooser = this.page.waitForEvent("filechooser", { timeout: 5000 });
            await loc.click({ timeout: 5000 });
            const fc = await chooser.catch(() => undefined);
            if (!fc) return { ...base, ok: false, error: "押してもファイルを選ぶ画面が開かなかった", harness_error: false };
            await fc.setFiles(path);
          }
          break;
        }
        case "scroll":
          await this.page.mouse.wheel(0, action.direction === "down" ? this.viewport.height * 0.8 : -this.viewport.height * 0.8);
          break;
        case "press":
          await this.page.keyboard.press(action.key);
          break;
        case "navigate": {
          const bm = this.opts.target.actor.bookmarks[action.target];
          if (bm) await this.goto(bm);
          else {
            const n = this.refNode(action.target);
            if (!n) return { ...base, ok: false, error: "URL の直接入力はできない。画面上のリンクかブックマークを使う" };
            await this.page.locator(`aria-ref=${action.target}`).click();
          }
          break;
        }
        case "back":
          await this.page.goBack();
          break;
        default:
          break;
      }
    } catch (e) {
      const msg = String((e as Error).message ?? e).split("\n")[0]!.slice(0, 200);
      // 要素が取れない・タイムアウトはハーネス由来の可能性が高い（分析で原因分類する）
      return { ...base, ok: false, error: msg, harness_error: /Timeout|not attached|not visible|intercepts pointer|strict mode|aria-ref/i.test(msg), url_after: this.page.url() };
    }
    const latency = await this.settle();
    void latency;
    const out: ActionOutcome = { ...base, url_after: this.page.url() };
    if (this.blockedHits.length > blockedBefore) out.blocked = this.blockedHits[this.blockedHits.length - 1];
    return out;
  }

  async screenshot(path: string): Promise<string | undefined> {
    return this.page.screenshot({ path }).then(() => path).catch(() => undefined);
  }

  async storageState(path: string): Promise<void> {
    await this.context.storageState({ path });
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => {});
  }
}

/** 日付・時刻の表記ゆれ（2026/11/24、2026年11月24日 など）を input の値の形式にする。 */
export function normalizeDateValue(text: string, type: string): string | undefined {
  const t = text.normalize("NFKC").trim();
  const ymd = t.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  const hm = t.match(/(\d{1,2})[:時](\d{2})/);
  const pad = (n: string) => n.padStart(2, "0");
  if (type === "date") return ymd ? `${ymd[1]}-${pad(ymd[2]!)}-${pad(ymd[3]!)}` : undefined;
  if (type === "month") {
    const m = t.match(/(\d{4})\D+(\d{1,2})/);
    return m ? `${m[1]}-${pad(m[2]!)}` : undefined;
  }
  if (type === "time") return hm ? `${pad(hm[1]!)}:${hm[2]}` : undefined;
  if (type === "datetime-local") return ymd && hm ? `${ymd[1]}-${pad(ymd[2]!)}-${pad(ymd[3]!)}T${pad(hm[1]!)}:${hm[2]}` : undefined;
  return undefined;
}

/** トースト・通知・警告の一過性表示を拾う（数秒で消えるトーストを、観測の合間に取りこぼさないため）。 */
const TRANSIENT_OBSERVER = `
(() => {
  const w = window;
  w.__autTransient = w.__autTransient || [];
  const sel = '[role=status],[role=alert],[aria-live],.toast,.flash,.notice';
  const seen = new WeakSet();
  const grab = (el) => {
    if (!(el instanceof Element)) return;
    const cands = el.matches && el.matches(sel) ? [el] : [...(el.querySelectorAll ? el.querySelectorAll(sel) : [])];
    for (const c of cands) {
      const t = (c.innerText || c.textContent || '').trim();
      if (t && !seen.has(c)) { seen.add(c); w.__autTransient.push(t.slice(0, 200)); }
    }
  };
  const mo = new MutationObserver((ms) => { for (const m of ms) { m.addedNodes.forEach(grab); if (m.type === 'characterData' && m.target.parentElement) grab(m.target.parentElement); } });
  const start = () => { grab(document.body); mo.observe(document.body, { childList: true, subtree: true, characterData: true }); };
  if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
`;
