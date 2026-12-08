# ai-user-testing

[日本語](README.ja.md)

AI personas use your real web app in a real browser. Their thoughts and actions are recorded, then analyzed offline into UX problems, bugs, accessibility issues, feature requests and non-functional findings. Findings go to Markdown / JSON reports. They can also go to GitHub Issues, but only after a human approves each one in the Web UI.

For B2B products there is also a **company simulation** mode. You declare a virtual company (departments, managers, policies), and employee agents use the product as part of their everyday work over simulated business days. This surfaces problems that only appear in an organization over time, such as approvals that stall when a manager is on leave, or approval routes that still point at the old manager after a transfer.

> **Status: early (v0.1).** Tried with real LLMs on the bundled demo app and on a real product:
> [shiki-platform](https://github.com/imanect-labs/shiki-platform), an open-source business SaaS, run locally.
> On shiki, a run of 17 episodes cost about $0.09. In the final run, 8 of 18 reported issue clusters were confirmed as real
> problems, among them a sharing bug and a data grid that screen readers cannot read. 4 were false positives and 6 need human judgment.
> The investigator agent then re-checked the same 18 clusters. It agreed with that manual triage on 13 of 18, discarded no real issue,
> and promoted no false positive, at about $0.01 per issue.
> Besides Codex (ChatGPT login), every role, including the investigator, can run on Claude Code with your own Claude subscription.
> **Autonomous mode** (`aut daemon`) stays resident. It patrols on a schedule or when a new version is deployed, and re-checks whether closed issues stay fixed.
> Triggers from target-system events and the long-running "living company" simulation are not implemented yet.
> Not yet validated: production-like environments and company simulation on a real product.
> Details: [docs/evaluation-shiki.md](docs/evaluation-shiki.md) (Japanese). Expect rough edges and breaking changes.

## How it works (one paragraph)

The harness drives the loop, not the LLM. Each step it:

- shows the persona only what a person would see: the visible part of the page, without URLs, skimmed according to the persona's reading style;
- asks the model for one action and for expectations that can be checked mechanically;
- applies human-like noise (misclicks, typos, IME input, skipped steps);
- tracks patience, so frustrated personas give up the way real users do.

Analysis runs afterwards on the recorded log:

- deterministic signals (5xx errors, JS errors, violated expectations, axe-core checks, latency);
- LLM extraction of findings;
- verification of those findings;
- clustering of duplicates;
- prioritization by exposure across personas.

Then an **investigator agent** re-checks each issue the way a QA engineer would:
- it reproduces the issue in the app, logging in as other accounts to see other perspectives;
- it inspects the DOM;
- it reads the product source (read-only) to locate the cause.

It labels each issue real, false positive, or needs human judgment. False positives are not drafted, and real issues are drafted with the root cause (file:line).

Before a finding becomes an issue draft, it is checked for duplicates against your own past records and the target repository's GitHub issues. Diagrams: [docs/how-it-works.md](docs/how-it-works.md) (Japanese).

## Quick start (bundled demo app)

Requires Node.js ≥ 22.12, pnpm 10, and Chromium for Playwright (`pnpm exec playwright install chromium`).

```bash
pnpm install

# Demo app: a fictional expense/attendance SaaS. 28 switchable defects,
# plus 6 intentional non-defects to measure false positives.
# MIKAN_DEFECTS=none runs the clean version.
export MIKAN_TEST_TOKEN=mikan-test-token
MIKAN_DEFECTS=all pnpm mikan &

# Single-scenario mode: personas × goals
pnpm aut -c examples/aut.config.yaml -p openai-api run scenario examples/scenarios/mikan-basic.yaml

# Company simulation: 6 employees, 5 virtual business days,
# with forced leave, transfer and resignation
pnpm aut -c examples/aut.config.yaml -p openai-api sim examples/scenarios/mikan-company.yaml

# Web UI: runs, step-by-step replay, company view, approvals, costs
pnpm aut -c examples/aut.config.yaml serve
```

`-p` selects an LLM profile from the config:

| Profile | What it uses |
| --- | --- |
| (none) | Codex with your ChatGPT login (`CODEX_HOME=~/.aut/codex-home codex login` once) |
| `openai-api` | OpenAI API key (`OPENAI_API_KEY`), built-in loop |
| `dev-eval` | Anthropic API key (`ANTHROPIC_API_KEY`), Haiku |

To use Claude Code with your own Claude subscription, enable `llm.runtimes.claude-code` in your config and assign models per role, for example Haiku for the personas and Sonnet for analysis and the investigator. See [docs/usage.md](docs/usage.md) (Japanese).

Autonomous mode runs as a resident process together with the Web UI: `pnpm aut -c <config> daemon`. It queues jobs on a cron schedule, when the target's version changes, or by hand, and only puts issue drafts into the approval queue. It pauses on budget limits, repeated errors, failed health checks, or exhausted provider quota.

Measured cost with `openai-api`: about $0.03 for 5 single-scenario episodes, and about $0.14 for the 6-person × 5-day simulation. Budgets (monthly, daily, per run, per allocation) are enforced before every LLM call.

To test your own app, write a target definition (URL, login, how to create tenants and accounts, blocked pages, the work catalog) and a scenario or simulation file. See [docs/usage.md](docs/usage.md) (Japanese) and the commented examples in [`examples/`](examples/).

## Safety and responsible use

- **Only test systems you own or are authorized to test.** The tool operates real browsers. Through your target definition it can create tenants, accounts and data and change organizations. Use a staging environment.
- **Personas never file issues.** Writing to GitHub happens through one code path, and only after a person approves the draft in the Web UI. Security-related findings are refused for public repositories.
- **Secrets** (API keys, test tokens, account passwords) are referenced only via environment variables or files. Logins are typed by the harness, so personas never see passwords.
- **Subscription logins are your own.** The Codex (ChatGPT login) and Claude Code runtimes run locally with your own account. Follow the provider's terms, and do not offer them to other people as a service.
  - The Claude Code runtime is disabled by default.
  - It needs `@anthropic-ai/claude-agent-sdk`, an *optional* dependency provided under Anthropic's Commercial Terms.
- **AI findings are hypotheses.** They come with evidence steps, screenshots and a confidence score. Review them before acting.

## Repository layout

| Path | Contents |
| --- | --- |
| `packages/core` | Types and zod schemas (config, target definition, persona, company, scenario, events) |
| `packages/store` | Append-only JSONL event log plus a SQLite index, cost ledger and issue mirror |
| `packages/runtime` | LLM runtimes (Codex, built-in loop for Anthropic/OpenAI/compatible APIs, Claude Code, opencode), budgets, mocks |
| `packages/browser` | Playwright harness: humanized observation, behavior model, IME, MCP server |
| `packages/target` | Interpreter for target definitions (HTTP steps, login, polling, probes) |
| `packages/actor` | Harness-driven episode loop |
| `packages/scenario` | Single-scenario mode and deterministic replay |
| `packages/analysis` | Signals → failure-cause classification → findings → verification → severity → clusters |
| `packages/investigate` | Investigator agent: reproduce, inspect the DOM, read the product source, label real / false positive / needs judgment |
| `packages/report` | Duplicate detection (internal records + GitHub), approval-gated filing, reports |
| `packages/persona` | Two-stage persona generation and diversity checks |
| `packages/sim` | Company simulation (virtual clock, GM, employees, observer, engine) |
| `apps/cli`, `apps/server` | CLI (`aut`), Web UI, and autonomous mode (`aut daemon`: job queue, schedules, deploy detection, re-checking closed issues) |
| `fixtures/mikan-works` | Demo app with a defect catalog, used for verification |

## Development

```bash
pnpm typecheck && pnpm test     # no LLM calls, no API keys needed
bash scripts/check-file-size.sh # files stay under 1000 lines
```

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md).

## Documentation (Japanese)

| Document | Contents |
| --- | --- |
| [docs/usage.md](docs/usage.md) | Usage |
| [docs/how-it-works.md](docs/how-it-works.md) | How it works, with diagrams |
| [docs/requirements.md](docs/requirements.md) | Requirements |
| [docs/design.md](docs/design.md) | Design |
| [docs/verification-strategy.md](docs/verification-strategy.md) | Verification strategy |
| [docs/research.md](docs/research.md), [docs/research/](docs/research/) | Research survey and design decisions |
| [docs/evaluation-shiki.md](docs/evaluation-shiki.md) | Evaluation on a real product (shiki-platform) |
| [docs/implementation-status.md](docs/implementation-status.md) | Implementation status and measured results |

## License

[Apache License 2.0](LICENSE)
