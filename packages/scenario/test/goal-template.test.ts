import { describe, expect, it } from "vitest";
import { render } from "@aut/target";
import { matchGoal } from "../src/index.ts";

describe("目的・事実の実行ごとの値（{{run.short}}）", () => {
  const goals = [
    { id: "a", goal: "経費を申請したい" },
    { id: "b", goal: "フォルダ「営業会議 {{run.short}}」を作りたい（$100 の予算. 本当に?）" },
  ];

  it("展開した後の目的の文から、元の定義を探せる", () => {
    const text = render(goals[1]!.goal, { run: { id: "run_x", short: "a1b2c3" } });
    expect(text).toBe("フォルダ「営業会議 a1b2c3」を作りたい（$100 の予算. 本当に?）");
    expect(matchGoal(goals, text)?.id).toBe("b");
    expect(matchGoal(goals, "経費を申請したい")?.id).toBe("a");
    expect(matchGoal(goals, "フォルダ「別の会議 a1b2c3」を作りたい")).toBeUndefined();
    expect(render("「会議 {{run.short}}-{{persona.id}}」", { run: { short: "a1b2c3" }, persona: { id: "office-novice" } })).toBe("「会議 a1b2c3-office-novice」");
  });
});
