# Contributing

Thanks for your interest! Issues and pull requests are welcome in English or Japanese (日本語でも歓迎します).

## Development setup

```bash
pnpm install                         # Node.js >= 22.12, pnpm 10
pnpm exec playwright install chromium
pnpm typecheck
pnpm test                            # no LLM calls and no API keys: scripted runtimes and local mock servers
bash scripts/check-file-size.sh      # keep each source file under 1000 lines
```

The demo target `fixtures/mikan-works` starts automatically inside the tests. To try it by hand, see the Quick start in [README.md](README.md).

## Guidelines

- **Keep the safety properties.** Personas never get product internals, secrets, or the ability to file issues. GitHub writes go only through the approval path (`ReportService.approveAndPublish`). Secrets are referenced via environment variables or files, never stored in config or logs.
- **No target-specific code in the core.** Product differences belong in target definitions (`examples/targets/*.yaml`) and company definitions, not in `packages/*`.
- **Tests must not call real LLMs or external services.** Use `ScriptedRuntime`, the mock Anthropic/OpenAI servers in `packages/runtime`, and the mock GitHub in `packages/report`.
- **When you change behavior, update the docs** in `docs/`, especially `usage.md` and `how-it-works.md`.
- Commit messages: short and imperative, e.g. `fix(browser): ...` or `feat(sim): ...`.

## Reporting bugs

Please include:

- the command you ran;
- your config with secrets removed;
- the run ID;
- relevant parts of `~/.aut/runs/<runId>/events.jsonl`.

The run log can contain screenshots and text from the target app. Check it before sharing.

For security issues, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
