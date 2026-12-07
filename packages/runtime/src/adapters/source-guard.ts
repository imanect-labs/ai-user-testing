import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * 調査役が製品のソースを読むときの許可判定（claude-code ランタイムの PreToolUse フックから使う）。
 * 判定は文字列ではなく実体のパス（realpath）で行い、シンボリックリンクで外に出る経路も拒否する。
 */

/** 調査役に許す、ソースを読むだけの組込みツール */
export const SOURCE_READ_TOOLS = ["Read", "Grep", "Glob"] as const;

/** 秘密の置き場所・鍵とみなすファイル名（読ませない） */
const SECRET_FILE = [
  /^\.env(\..*)?$/i,
  /^\.envrc$/i,
  /\.(pem|key|p12|pfx|jks|keystore|asc|gpg|kdbx|ppk)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.?(netrc|npmrc|pypirc|pgpass|git-credentials)$/i,
  /^credentials(\.json)?$/i,
  /^service-account.*\.json$/i,
  /^\.?htpasswd$/i,
  /^aut\.sqlite/i,
];
/** パスの途中にあれば読ませないディレクトリ名 */
const SECRET_DIR = new Set([".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".aut"]);

/** 実体のパス（存在しない部分は、存在する親の実体に残りを繋げる）。 */
export function realRoot(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

export function realPathOf(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    rest.unshift(basename(cur));
    cur = parent;
  }
  let real = cur;
  try {
    real = realpathSync(cur);
  } catch {
    /* 解決できなければそのまま */
  }
  return rest.length ? join(real, ...rest) : real;
}

function inside(child: string, root: string): boolean {
  if (child === root) return true;
  const rel = relative(root, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** 秘密の置き場所・鍵ファイルか。 */
export function isSecretPath(p: string): boolean {
  const parts = p.split(sep).filter(Boolean);
  if (parts.some((x) => SECRET_DIR.has(x))) return true;
  return SECRET_FILE.some((re) => re.test(basename(p)));
}

export type AccessDecision = { ok: true } | { ok: false; reason: string };

/**
 * Read・Grep・Glob の入力を見て、読んでよいかを決める。
 * - 読む対象（Read の file_path、Grep・Glob の path）は、実体が root の配下にあること
 * - ~/.aut などの守る場所と、.env・鍵ファイルは読ませない
 * - Grep・Glob の glob に `..` や絶対パスを入れて外を探させない
 */
export function checkSourceAccess(tool: string, input: unknown, root: string, protectedDirs: string[] = []): AccessDecision {
  const inp = (input ?? {}) as Record<string, unknown>;
  const targets: string[] = [];
  const patterns: string[] = [];
  if (tool === "Read") {
    if (typeof inp.file_path !== "string" || !inp.file_path) return { ok: false, reason: "file_path が無い" };
    targets.push(inp.file_path);
  } else if (tool === "Grep" || tool === "Glob") {
    targets.push(typeof inp.path === "string" && inp.path ? inp.path : root);
    if (tool === "Glob" && typeof inp.pattern === "string") patterns.push(inp.pattern);
    if (tool === "Grep" && typeof inp.glob === "string") patterns.push(inp.glob);
  } else {
    return { ok: false, reason: `道具 ${tool} はソースの読み取りに使えない` };
  }
  for (const pat of patterns) {
    if (isAbsolute(pat) || pat.startsWith("~")) return { ok: false, reason: `検索パターンに絶対パスは使えない（作業ディレクトリ ${root} からの相対で指定する）: ${pat}` };
    if (pat.split(/[\\/]/).includes("..")) return { ok: false, reason: `検索パターンで作業ディレクトリの外は探せない: ${pat}` };
  }
  for (const t of targets) {
    if (t.startsWith("~")) return { ok: false, reason: `ホームディレクトリは読めない: ${t}` };
    const abs = isAbsolute(t) ? t : resolve(root, t);
    const real = realPathOf(abs);
    if (!inside(real, root)) {
      const via = real !== resolve(abs) ? `（シンボリックリンクの先 ${real}）` : "";
      return { ok: false, reason: `製品のソースコード（${root}）の外は読めない: ${t}${via}` };
    }
    for (const d of protectedDirs) if (inside(real, d)) return { ok: false, reason: `本ツールの設定・記録の置き場所は読めない: ${t}` };
    const relParts = relative(root, real);
    if (relParts && isSecretPath(relParts)) return { ok: false, reason: `秘密を含みうるファイルは読めない: ${t}` };
  }
  return { ok: true };
}

/**
 * 検索結果の行（`path:行:本文` / `path-行-本文` / `path:本文`）のうち、秘密を含みうるファイルの行を伏せる。
 * Grep がディレクトリを探したとき、.env などの中身が結果に混ざらないようにする。
 */
export function dropSecretFileLines(text: string): string {
  if (!text.includes("\n") && !text.includes(":")) return text;
  return text
    .split("\n")
    .map((l) => {
      const m = /^([^:\n]+?)[:-]\d+[:-]/.exec(l) ?? /^([^:\n]+?):/.exec(l);
      return m && isSecretPath(m[1]!.trim()) ? "（秘密を含みうるファイルの行のため伏せた）" : l;
    })
    .join("\n");
}
