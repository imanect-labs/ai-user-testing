/**
 * a11y スナップショット（Playwright ai モード）の解析と「人間化」（design §3.4）。
 * 人間に見える範囲だけを、人間に分かる形で渡す。
 */
export interface SnapNode {
  depth: number;
  role: string;
  name?: string;
  ref?: string;
  text?: string; // 行末の `: text`
  attrs: Record<string, string>; // level, checked, cursor 等
  box?: { x: number; y: number; w: number; h: number };
  url?: string;
  raw: string;
  children: SnapNode[];
}

const LINE = /^(\s*)- (.*)$/;

export function parseSnapshot(yaml: string): SnapNode[] {
  const roots: SnapNode[] = [];
  const stack: SnapNode[] = [];
  for (const line of yaml.split("\n")) {
    const m = line.match(LINE);
    if (!m) continue;
    const depth = (m[1]?.length ?? 0) / 2;
    const body = m[2] ?? "";
    if (body.startsWith("/")) {
      // /url: や /placeholder: などの属性行は直前（親）の要素に付ける
      const parent = stack[stack.length - 1];
      const m = body.match(/^\/([a-z-]+):\s*(.*)$/);
      if (parent && m) {
        const v = m[2]!.replace(/^"(.*)"$/, "$1");
        if (m[1] === "url") parent.url = v;
        else parent.attrs[m[1]!] = v;
      }
      continue;
    }
    const node = parseBody(body, depth);
    while (stack.length && stack[stack.length - 1]!.depth >= depth) stack.pop();
    const parent = stack[stack.length - 1];
    // 入力欄の値は、プレースホルダがあると子の text 行として出る → 入力欄の値に畳む
    if (parent && node.role === "text" && INPUTS.has(parent.role) && !node.ref) {
      parent.text = (node.text ?? "").replace(/^"(.*)"$/, "$1");
      continue;
    }
    if (parent) parent.children.push(node);
    else roots.push(node);
    stack.push(node);
  }
  return roots;
}

function parseBody(body: string, depth: number): SnapNode {
  // 例: link "経費精算" [ref=e4] [cursor=pointer] [box=8,9,64,17]: テキスト
  let rest = body;
  let text: string | undefined;
  // 末尾の ": text"（名前の引用符の外側にある最初の ": "）
  let inQuote = false;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (c === '"' && rest[i - 1] !== "\\") inQuote = !inQuote;
    if (!inQuote && c === ":" && (rest[i + 1] === " " || i === rest.length - 1)) {
      text = rest.slice(i + 1).trim() || undefined;
      rest = rest.slice(0, i);
      break;
    }
  }
  const roleMatch = rest.match(/^([a-zA-Z]+)/);
  const role = roleMatch?.[1] ?? "text";
  const nameMatch = rest.match(/"((?:[^"\\]|\\.)*)"/);
  const attrs: Record<string, string> = {};
  for (const a of rest.matchAll(/\[([a-z-]+)(?:=([^\]]*))?\]/g)) attrs[a[1]!] = a[2] ?? "true";
  let box: SnapNode["box"];
  if (attrs.box) {
    const [x, y, w, h] = attrs.box.split(",").map(Number);
    box = { x: x!, y: y!, w: w!, h: h! };
    delete attrs.box;
  }
  const ref = attrs.ref;
  delete attrs.ref;
  if (role === "text" && !nameMatch) text = rest.replace(/^text\s*/, "") || text;
  return { depth, role, name: nameMatch?.[1]?.replace(/\\"/g, '"'), ref, text, attrs, box, raw: body, children: [] };
}

export interface HumanizeOptions {
  viewport: { width: number; height: number };
  /** 流し読み: 本文の語数予算の倍率（skim=1, normal=2, thorough=3） */
  readingFactor: number;
  /** 観測に含める最大行数（トークンの上限） */
  maxLines?: number;
}

export interface HumanView {
  text: string;
  refs: Map<string, SnapNode>;
  hiddenBelow: number; // ビューポートより下にある操作可能要素の数
  modal: boolean;
}

const INPUTS = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);
const INTERACTIVE = new Set(["button", "link", "textbox", "checkbox", "radio", "combobox", "listbox", "option", "menuitem", "tab", "switch", "slider", "spinbutton", "searchbox"]);
const BODY_TEXT = new Set(["paragraph", "text", "note", "definition"]);

function inViewport(b: SnapNode["box"], vp: HumanizeOptions["viewport"]): boolean {
  if (!b) return true; // 箱が無い（非表示でない構造ノード）は親に従う
  if (b.w === 0 && b.h === 0) return false;
  return b.y + b.h > 0 && b.y < vp.height && b.x + b.w > 0 && b.x < vp.width;
}

/** 語数予算で本文を削る（Nielsen 2008: 111 語以下なら半分、それ以上は約 20%。日本語は文字数/2 を語数とみなす）。 */
export function skimText(text: string, factor: number): string {
  const words = Math.max(1, Math.round(text.length / 2));
  const base = words <= 111 ? 0.5 * words : 0.2 * words;
  const budgetChars = Math.max(12, Math.round(base * factor * 2));
  if (text.length <= budgetChars) return text;
  // 先頭の 1 文を優先（F 字型）
  const first = text.split(/(?<=[。．.!?！？])/)[0] ?? text;
  const cut = first.length <= budgetChars ? first : text.slice(0, budgetChars);
  return `${cut}…（読み飛ばした）`;
}

export function humanize(roots: SnapNode[], opts: HumanizeOptions): HumanView {
  const refs = new Map<string, SnapNode>();
  const lines: string[] = [];
  let hiddenBelow = 0;
  // モーダルがあれば、その中だけを見せる（背後は操作できない）
  const modalNode = findFirst(roots, (n) => (n.role === "dialog" || n.role === "alertdialog") && inViewportish(n, opts.viewport));
  const scope = modalNode ? [modalNode] : roots;
  const walk = (n: SnapNode, depth: number) => {
    const visible = inViewport(n.box, opts.viewport);
    if (!visible) {
      if (n.ref && (INTERACTIVE.has(n.role) || n.attrs.cursor === "pointer") && n.box && n.box.y >= opts.viewport.height) hiddenBelow++;
      for (const c of n.children) walk(c, depth); // 子は見える場合がある（大きな main の中の可視要素）
      return;
    }
    const indent = "  ".repeat(Math.min(depth, 6));
    let label = describe(n, opts);
    if (label) {
      if (n.ref) refs.set(n.ref, n);
      lines.push(`${indent}- ${label}`);
    }
    if (isSelect(n)) return; // 選択肢は選択欄の 1 行にまとめた
    for (const c of n.children) walk(c, label ? depth + 1 : depth);
  };
  for (const r of scope) walk(r, 0);
  let out = lines;
  if (opts.maxLines && out.length > opts.maxLines) out = [...out.slice(0, opts.maxLines), `（ほかにも表示があるが、目に入っていない）`];
  const header: string[] = [];
  if (modalNode) header.push("（ダイアログが開いている。背後の画面は操作できない）");
  if (hiddenBelow > 0) header.push(`（下にスクロールすると、ほかにも操作できるものがありそう）`);
  return { text: [...header, ...out].join("\n"), refs, hiddenBelow, modal: !!modalNode };
}

function inViewportish(n: SnapNode, vp: HumanizeOptions["viewport"]): boolean {
  return !n.box || inViewport(n.box, vp) || n.attrs.active === "true";
}

function findFirst(nodes: SnapNode[], pred: (n: SnapNode) => boolean): SnapNode | undefined {
  for (const n of nodes) {
    if (pred(n)) return n;
    const c = findFirst(n.children, pred);
    if (c) return c;
  }
  return undefined;
}

/** ネイティブの選択欄（<select>）。入力欄（datalist つきの input も combobox）と区別する。 */
function isSelect(n: SnapNode): boolean {
  return n.role === "combobox" && n.children.some((c) => c.role === "option");
}

function describe(n: SnapNode, opts: HumanizeOptions): string | undefined {
  const ref = n.ref ? ` [ref=${n.ref}]` : "";
  const st: string[] = [];
  for (const k of ["checked", "disabled", "expanded", "selected", "pressed", "level"]) if (n.attrs[k]) st.push(k === "level" ? `見出し${n.attrs[k]}` : `${k}`);
  const state = st.length ? ` (${st.join(", ")})` : "";
  if (BODY_TEXT.has(n.role)) {
    const t = n.text ?? n.name;
    if (!t) return undefined;
    return `${n.role === "text" ? "テキスト" : "文"}: ${skimText(t, opts.readingFactor)}`;
  }
  if (n.role === "generic" || n.role === "group" || n.role === "none" || n.role === "presentation") {
    if (n.attrs.cursor === "pointer" && n.ref) {
      return `クリックできそうな要素「${(n.text ?? n.name ?? "").slice(0, 40)}」（ボタンとしての意味付けなし）${ref}`;
    }
    if (n.text && !n.children.length) return `テキスト: ${skimText(n.text, opts.readingFactor)}`;
    return undefined; // 構造だけのノードは畳む
  }
  const name = n.name ?? "";
  let shown = name ? `「${name}」` : "（名前なし）";
  // アイコンだけで、見えている文字と名前が違う（aria-label だけの）要素
  if (n.text && name && n.text !== name && n.text.length <= 2) shown = `アイコン「${n.text}」（読み上げ名: ${name}）`;
  if (isSelect(n)) {
    const options = n.children.filter((c) => c.role === "option").map((c) => c.name ?? c.text ?? "");
    const chosen = n.children.find((c) => c.role === "option" && c.attrs.selected)?.name;
    const shown2 = options.length > 12 ? [...options.slice(0, 12), `ほか ${options.length - 12} 件`] : options;
    return `選択欄${shown}${state}（選択中: ${chosen ?? "なし"}／選べるもの: ${shown2.join(" / ")}）${ref}`;
  }
  if (n.role === "textbox" || n.role === "searchbox" || n.role === "combobox" || n.role === "spinbutton") {
    const v = n.text ? ` 入力済み: ${n.text}` : n.attrs.placeholder ? ` （薄い字で「${n.attrs.placeholder}」）` : "";
    return `入力欄${shown}${state}${v}${ref}`;
  }
  const jp: Record<string, string> = {
    button: "ボタン", link: "リンク", heading: "見出し", checkbox: "チェックボックス", radio: "ラジオボタン", tab: "タブ",
    menuitem: "メニュー項目", option: "選択肢", table: "表", row: "行", cell: "セル", columnheader: "列見出し", rowheader: "行見出し",
    list: "一覧", listitem: "項目", img: "画像", dialog: "ダイアログ", alert: "警告", status: "通知", navigation: "ナビゲーション",
    banner: "ヘッダー", main: "本文", form: "フォーム", region: "領域", tablist: "タブ一覧", menu: "メニュー", listbox: "リストボックス",
    switch: "スイッチ", slider: "スライダー", progressbar: "進捗表示", article: "記事", complementary: "補足", contentinfo: "フッター",
  };
  const r = jp[n.role] ?? n.role;
  if (n.role === "cell" || n.role === "listitem" || n.role === "row") {
    const t = n.text ?? n.name;
    if (!t && !n.ref) return n.children.length ? r : undefined;
    return `${r}${t ? `: ${t}` : ""}${ref}`;
  }
  if (["navigation", "banner", "main", "form", "region", "table", "list", "contentinfo", "complementary", "tablist", "menu", "dialog", "article"].includes(n.role)) {
    return `${r}${name ? `「${name}」` : ""}`;
  }
  if (n.role === "img" && !name) return `画像（説明なし）${ref}`;
  if (n.role === "heading") return `${r}${shown}${state}`;
  const extra = n.text && n.text !== name && !shown.startsWith("アイコン") ? `: ${n.text}` : "";
  return `${r}${shown}${state}${extra}${ref}`;
}

/** 要素の短い説明（記録・分析用）。 */
export function nodeLabel(n: SnapNode | undefined): string {
  if (!n) return "(不明)";
  return `${n.role} "${n.name ?? n.text ?? ""}"`;
}

export function allNodes(roots: SnapNode[]): SnapNode[] {
  const out: SnapNode[] = [];
  const walk = (n: SnapNode) => {
    out.push(n);
    n.children.forEach(walk);
  };
  roots.forEach(walk);
  return out;
}
