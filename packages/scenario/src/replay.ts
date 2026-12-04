import type { Page } from "playwright";
import { type Episode, type Step, type TargetDef, PersonaBehavior, Rng } from "@aut/core";
import { BrowserSession, evaluate, selectByText } from "@aut/browser";

/** normalize() 済みのロケータ文字列（例: getByRole('button', { name: '申請する' })）を Page 上に復元する。 */
export function locatorFrom(page: Page, s: string) {
  if (!/^(getBy|locator)\w*\(/.test(s) && !/^[a-zA-Z]+\(/.test(s)) throw new Error(`再生できないロケータ: ${s}`);
  // 記録は本ツール自身が書いたものだけを使う（外部入力ではない）
  return new Function("page", `return page.${s};`)(page);
}

/**
 * 決定的再生（design §6-6 ④）。LLM を使わず、記録した操作列を同じ順に再生し、
 * 最後のステップで同じシグナル（5xx・ページエラー・期待の違反）が再び出るかを見る。
 */
export async function replayEpisode(targetDef: TargetDef, login: { username: string; password: string }, episode: Episode, steps: Step[], upTo: number, startUrl = "/"): Promise<{ reproduced: boolean; detail: string }> {
  const quiet = PersonaBehavior.parse({ input: "keyboard_only", typing: { error_rate: 0, ime_error_rate: 0 } });
  const s = new BrowserSession({ target: targetDef, behavior: quiet, rng: new Rng(1), axe: false });
  try {
    await s.start();
    await s.login(login.username, login.password);
    await s.goto(startUrl);
    const target = steps.find((x) => x.index === upTo);
    for (const st of steps.filter((x) => x.index <= upTo)) {
      const a = st.decision.action;
      if (st.outcome.injected?.kind === "lapse") continue;
      const before = st.index === upTo ? await s.observe() : undefined;
      try {
        if (a.type === "navigate" && targetDef.actor.bookmarks[a.target]) await s.goto(targetDef.actor.bookmarks[a.target]!);
        else if (a.type === "back") await s.page.goBack();
        else if (a.type === "scroll") await s.page.mouse.wheel(0, a.direction === "down" ? 600 : -600);
        else if (a.type === "press") await s.page.keyboard.press(a.key);
        else if (a.type === "type" && !a.ref) {
          await s.page.keyboard.type(a.text);
          if (a.submit) await s.page.keyboard.press("Enter");
        }
        else if (st.outcome.locator) {
          const loc = locatorFrom(s.page, st.outcome.locator);
          if (a.type === "type") {
            await loc.fill(a.text);
            if (a.submit) await s.page.keyboard.press("Enter");
          } else if (a.type === "select") await selectByText(loc, a.value);
          else await loc.click({ timeout: 5000 });
        } else continue;
        await s.settle();
      } catch (e) {
        if (st.index === upTo) return { reproduced: false, detail: `再生できなかった: ${(e as Error).message.split("\n")[0]}` };
      }
      if (st.index === upTo && target) {
        const after = await s.observe();
        const d = s.takeDiagnostics(0);
        const had5xx = target.diagnostics.failed_requests.some((f) => f.status >= 500);
        const again5xx = d.failed_requests.some((f) => f.status >= 500);
        const hadViolation = target.assertions.filter((x) => x.result === "violated");
        const againViolation = hadViolation.some((x) => before && evaluate(x.assertion, before.facts, after.facts).result === "violated");
        const pageErr = target.diagnostics.page_errors.length > 0 && d.page_errors.length > 0;
        const reproduced = (had5xx && again5xx) || againViolation || pageErr;
        return { reproduced, detail: reproduced ? "同じ症状が再現した" : "同じ症状は再現しなかった" };
      }
    }
    return { reproduced: false, detail: "対象のステップまで再生できなかった" };
  } finally {
    await s.close();
  }
}
