import type { BrowserAction, PersonaBehavior } from "@aut/core";

/**
 * 行為種別ごとの仮想所要時間（KLM に基づく概算。design §5.4）。LLM の思考時間は使わない（再現性のため）。
 * K=0.28s/打鍵（平均的タイピスト）、P=1.1s（ポインティング）、B=0.2s、M=1.35s（心的準備）。
 */
export function actionDurationMs(a: BrowserAction, b: PersonaBehavior, readChars = 0): number {
  const skill = b.it_skill <= 2 ? 1.4 : b.it_skill >= 4 ? 0.8 : 1;
  const M = 1350;
  const P = 1100;
  const K = 280;
  let ms: number;
  switch (a.type) {
    case "click":
    case "check":
    case "click_at":
    case "hover":
    case "select":
      ms = M + P + 200;
      break;
    case "type":
      ms = M + P + 200 + a.text.length * K * (/[　-鿿]/.test(a.text) ? 2 : 1);
      break;
    case "drag":
      ms = M + 2 * P + 400;
      break;
    case "upload":
      ms = M + 8000;
      break;
    case "scroll":
    case "press":
    case "back":
      ms = M + 300;
      break;
    case "navigate":
      ms = M + P;
      break;
    case "wait":
      ms = a.seconds * 1000;
      break;
    default:
      ms = M;
  }
  // 読む時間（流し読みは 1 文字 30ms、熟読 60ms）
  const perChar = b.reading === "thorough" ? 60 : b.reading === "skim" ? 25 : 40;
  return Math.round(ms * skill + readChars * perChar);
}
