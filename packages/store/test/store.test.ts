import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/index.ts";

describe("Store", () => {
  it("イベントを追記し、索引と JSONL の両方から読める", () => {
    const s = new Store(mkdtempSync(join(tmpdir(), "aut-store-")));
    s.append("r1", { type: "run.started", at: "2026-12-01T00:00:00Z", run_id: "r1", mode: "scenario", target: "mikan", seed: 1, config: {} });
    s.append("r1", {
      type: "ledger",
      at: "2026-12-01T00:00:01Z",
      entry: { at: "2026-12-01T00:00:01Z", run_id: "r1", role: "actor", runtime: "native", model: "m", input_tokens: 100, output_tokens: 10, cached_tokens: 0, usd: 0.01, shadow_usd: 0.01, allocation: "dev_eval" },
    });
    s.append("r1", { type: "run.finished", at: "2026-12-01T00:01:00Z", run_id: "r1", status: "ok" });
    expect(s.listRuns()[0]?.status).toBe("ok");
    expect(s.readEvents("r1")).toHaveLength(3);
    expect(s.spend("2026-01-01T00:00:00Z").usd).toBeCloseTo(0.01);
    expect(s.spend("2026-01-01T00:00:00Z", "other").usd).toBe(0);
    expect(s.runSpend("r1").usd).toBeCloseTo(0.01);
  });

  it("Issue ミラーとカーソルを保持する", () => {
    const s = new Store(mkdtempSync(join(tmpdir(), "aut-store-")));
    s.upsertMirrorIssue("o/r", { number: 3, state: "closed", state_reason: "completed", title: "t", body: "b", labels: ["bug"], updated_at: "x", html_url: "u" });
    s.setMirrorCursor("o/r", "2026-12-01T00:00:00Z", 'W/"e"');
    expect(s.mirrorIssues(["o/r"])[0]?.state_reason).toBe("completed");
    expect(s.mirrorCursor("o/r").etag).toBe('W/"e"');
  });
});
