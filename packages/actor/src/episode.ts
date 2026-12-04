import { z } from "zod";
import {
  type Episode,
  type Persona,
  type Step,
  type StepDecision as StepDecisionT,
  type TargetDef,
  StepDecision,
  Rng,
  newId,
  nowIso,
  seedFrom,
} from "@aut/core";
import { BrowserSession, PatienceModel, evaluate, lapseProbability, type Observation } from "@aut/browser";
import { BudgetExceeded, RateLimited, RuntimeViolation, type Llm } from "@aut/runtime";
import type { Store } from "@aut/store";
import { actorSystemPrompt, historyLines, stepPrompt } from "./prompts.ts";
import { actionDurationMs } from "./durations.ts";

export interface EpisodeOptions {
  runId: string;
  persona: Persona;
  goal: string;
  importance?: number;
  detailedSteps?: string[]; // 対照実行（詳細手順つき）
  maxSteps?: number;
  maxSeconds?: number;
  startUrl?: string;
  employeeId?: string;
  userKnowledge?: string[];
  inbox?: string[];
  /** 今日の日付（単発モードは実日付、会社シミュレーションは仮想日付） */
  today?: string;
  /** この件について本人が知っている事実 */
  facts?: string[];
  /** 何ステップごとにスクリーンショットを付けるか（vision_required の画面では毎回） */
  screenshotEvery?: number;
  /** 仮想時刻を進める（会社シミュレーション） */
  advanceClock?: (ms: number) => string | undefined;
  /** 同僚に聞く（会社シミュレーション。シナリオでは未定義） */
  askColleague?: (to: string, message: string) => Promise<string>;
  signal?: AbortSignal;
}

export interface EpisodeResult {
  episode: Episode;
  steps: Step[];
}

/**
 * 1 エピソード（1 人が 1 つの目的でブラウザを操作する）。ループ方式 A（ハーネス主導。design §4.1.1）。
 * ステップの主導権はハーネスが持ち、行動モデル（忍耐・誤操作・知識制限）をここで強制する。
 */
export async function runEpisode(llm: Llm, session: BrowserSession, target: TargetDef, store: Store, opts: EpisodeOptions): Promise<EpisodeResult> {
  const p = opts.persona;
  const rc = llm.roleConfig("actor");
  const episode: Episode = {
    id: newId("ep"),
    run_id: opts.runId,
    persona_id: p.id,
    archetype: p.archetype,
    employee_id: opts.employeeId,
    goal: opts.goal,
    detailed_steps: opts.detailedSteps,
    runtime: rc.runtime,
    model: rc.model ?? "",
    started_at: nowIso(),
    claims: [],
    steps: 0,
    cost_usd: 0,
    visited: [],
  };
  store.append(opts.runId, { type: "episode.started", at: nowIso(), episode });
  const rng = new Rng(seedFrom(opts.runId, episode.id, p.id));
  const patience = new PatienceModel(p.behavior, opts.importance ?? 0.5, rng.fork("patience"));
  const system = actorSystemPrompt(p, opts.userKnowledge);
  const maxSteps = opts.maxSteps ?? 30;
  const deadline = Date.now() + (opts.maxSeconds ?? 900) * 1000;
  const steps: Step[] = [];
  const visited = new Set<string>();
  const artifactDir = store.runDir(opts.runId) + "/artifacts";
  let lastResult: string | undefined;
  let consecutiveSame = 0;
  let lastActionKey = "";

  const finish = (end: Episode["end"], reason?: string) => {
    episode.end = end;
    episode.end_reason = reason;
    episode.ended_at = nowIso();
    episode.steps = steps.length;
    episode.visited = [...visited];
    episode.cost_usd = steps.reduce((a, s) => a + s.cost_usd, 0);
    store.append(opts.runId, { type: "episode.finished", at: nowIso(), episode });
    return { episode, steps };
  };

  try {
    if (opts.startUrl) await session.goto(opts.startUrl);
    // 始業時など、作業の開始時点でログインが切れているのは通常のこと（記録しない）
    await session.reloginIfNeeded(false).catch(() => false);
    let obs: Observation = await session.observe({ name: `${episode.id}-0` });
    session.takeDiagnostics(0);
    for (let i = 0; i < maxSteps; i++) {
      if (opts.signal?.aborted) return finish("timeout", "中断");
      if (Date.now() > deadline) return finish("timeout", "最大実時間に達した");
      visited.add(obs.route);
      const wantShot = obs.screenshot === undefined && (i % (opts.screenshotEvery ?? 5) === 0 || steps.at(-1)?.progress === false);
      if (wantShot) obs.screenshot = await session.screenshot(`${artifactDir}/${episode.id}-${i}.png`);
      const mood = patience.value < 20 ? "だいぶ時間がかかって、うんざりしてきている" : patience.value < 50 ? "少し疲れてきた" : undefined;
      const prompt = stepPrompt({ goal: opts.goal, today: opts.today, facts: opts.facts, files: Object.keys(target.actor.files), detailedSteps: opts.detailedSteps, observation: obs.view.text, history: historyLines(steps), lastResult, mood, inbox: i === 0 ? opts.inbox : undefined });
      const res = await llm.complete({
        role: "actor",
        system,
        prompt,
        schema: StepDecision,
        schemaName: "step_decision",
        images: obs.screenshot ? [{ path: obs.screenshot }] : undefined,
        runId: opts.runId,
        episodeId: episode.id,
        allocation: "actor",
        maxOutputTokens: 900,
        signal: opts.signal,
      });
      const decision: StepDecisionT = res.data;
      const action = decision.action;
      const t0 = Date.now();
      let outcome;
      let terminal: Episode["end"] | undefined;
      let terminalReason: string | undefined;
      if (action.type === "give_up") {
        terminal = "give_up";
        terminalReason = action.reason;
      } else if (action.type === "done") {
        terminal = "done";
        terminalReason = action.summary;
        episode.claims = action.claims;
      } else if (action.type === "fallback") {
        terminal = "fallback";
        terminalReason = `${action.channel}: ${action.reason}`;
      }
      if (terminal) {
        outcome = { ok: true, harness_error: false, url_before: obs.url, url_after: obs.url };
      } else if (action.type === "ask_colleague") {
        const answer = opts.askColleague ? await opts.askColleague(action.to, action.message) : undefined;
        outcome = { ok: !!answer, harness_error: false, url_before: obs.url, url_after: obs.url, error: answer ? undefined : "相談できる同僚がいない" };
        lastResult = answer ? `${action.to} からの返事: ${answer}` : "相談できる相手がいなかった";
      } else if (action.type === "click" && isOptionalLooking(obs, action.ref) && rng.next() < lapseProbability(p.behavior)) {
        // ラプス: 任意に見える手順を省く（Reason の分類）
        outcome = { ok: true, harness_error: false, url_before: obs.url, url_after: obs.url, injected: { kind: "lapse" as const, detail: `「${obs.view.refs.get(action.ref)?.name}」を押し忘れた` } };
      } else {
        outcome = await session.act(action);
      }
      const latencyMs = Date.now() - t0;
      // 作業の途中でログイン画面に戻された → ハーネスが再ログインし、セッション切れとして記録する（入力途中の内容が失われうる）
      if (!terminal) await session.reloginIfNeeded(true).catch(() => false);
      const next = terminal ? obs : await session.observe({ name: `${episode.id}-${i + 1}` });
      const diag = session.takeDiagnostics(latencyMs);
      diag.transient = next.facts.transient;
      diag.axe_violations = terminal ? [] : await session.axeOnce(next.route);
      let assertions = terminal ? [] : decision.assertions.map((a) => evaluate(a, obs.facts, next.facts));
      // 表示が非同期で少し遅れて出るアプリがある。違反になった期待は、少し待ってからもう一度確かめる
      // （直後の一瞬だけを見て「期待どおりにならない」とすると、実製品で誤検知が多くなる）
      if (assertions.some((a) => a.result === "violated")) {
        await new Promise((r) => setTimeout(r, 1500));
        const later = await session.currentFacts().catch(() => undefined);
        if (later)
          assertions = decision.assertions.map((a, k) => {
            const first = assertions[k]!;
            if (first.result !== "violated") return first;
            const again = evaluate(a, obs.facts, later);
            return again.result === "violated" ? again : { ...again, detail: `${again.detail ?? ""}（1.5 秒後に成立）`.trim() };
          });
      }
      const changed = next.hash !== obs.hash || next.url !== obs.url;
      const progress = changed && outcome.ok && !assertions.some((a) => a.result === "violated");
      const error = (!outcome.ok && !outcome.harness_error) || diag.failed_requests.some((f) => f.status >= 500) || diag.page_errors.length > 0;
      const upd = patience.update({
        stall: !changed,
        waitSeconds: latencyMs / 1000,
        feedback: next.facts.transient.length > 0,
        error,
        back: action.type === "back",
        progress,
        missExpect: assertions.some((a) => a.result === "violated"),
      });
      const at_virtual = opts.advanceClock?.(actionDurationMs(action, p.behavior, Math.min(obs.view.text.length, 600)));
      const step: Step = {
        run_id: opts.runId,
        episode_id: episode.id,
        index: i,
        at_real: nowIso(),
        at_virtual,
        observation: obs.view.text,
        observation_hash: obs.hash,
        screenshot: obs.screenshot,
        decision,
        outcome,
        assertions,
        diagnostics: diag,
        patience: Math.round(patience.value * 10) / 10,
        progress,
        tokens: { input: res.usage.input, output: res.usage.output, cached: res.usage.cached },
        cost_usd: res.usd,
      };
      steps.push(step);
      store.append(opts.runId, { type: "step", at: step.at_real, step });
      if (terminal) return finish(terminal, terminalReason);
      if (action.type !== "ask_colleague") {
        lastResult = outcome.blocked
          ? `その操作は社内規程で禁止されている（${outcome.blocked}）`
          : !outcome.ok
            ? `うまくいかなかった: ${outcome.error ?? "不明"}`
            : changed
              ? "画面が変わった"
              : "見たところ、何も変わらなかった";
      }
      const key = JSON.stringify(action);
      consecutiveSame = key === lastActionKey ? consecutiveSame + 1 : 0;
      lastActionKey = key;
      if (consecutiveSame >= 3) return finish("abandoned", "同じ操作を繰り返して先に進めなくなった");
      if (upd.abandon) {
        const why = await askWhyQuit(llm, system, opts, episode.id, steps).catch(() => "我慢の限界");
        return finish("abandoned", why);
      }
      obs = next;
    }
    return finish("max_steps", `最大ステップ ${maxSteps} に達した`);
  } catch (e) {
    if (e instanceof BudgetExceeded) return finish("budget", e.message);
    if (e instanceof RuntimeViolation) return finish("violation", e.message);
    if (e instanceof RateLimited) return finish("error", e.message);
    return finish("error", String((e as Error).message ?? e).slice(0, 300));
  }
}

/** 押し忘れやすい（任意に見える）要素か。 */
function isOptionalLooking(obs: Observation, ref: string): boolean {
  const n = obs.view.refs.get(ref);
  return !!n && /添付|保存|確認|確定|領収書/.test(n.name ?? "");
}

const QuitReason = z.object({ reason: z.string() });

async function askWhyQuit(llm: Llm, system: string, opts: EpisodeOptions, episodeId: string, steps: Step[]): Promise<string> {
  const r = await llm.complete({
    role: "actor",
    system,
    prompt: `あなたは「${opts.goal}」をやろうとしていましたが、ここで諦めることにしました。\nここまで:\n${historyLines(steps, 8)}\n\nなぜ諦めたのか、あなたの言葉で一言で答えてください。`,
    schema: QuitReason,
    schemaName: "quit_reason",
    runId: opts.runId,
    episodeId,
    allocation: "actor",
    maxOutputTokens: 200,
  });
  return r.data.reason;
}
