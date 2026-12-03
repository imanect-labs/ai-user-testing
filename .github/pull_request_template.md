## What / 変更内容

## Why / 理由

## How it was verified / 確認方法

- [ ] `pnpm typecheck && pnpm test` passes (no real LLM calls, no API keys)
- [ ] `bash scripts/check-file-size.sh` passes
- [ ] Docs updated if behavior changed (`docs/usage.md`, `docs/how-it-works.md`)
- [ ] Safety properties kept (personas get no product internals or secrets; GitHub writes only via the approval path) — see CONTRIBUTING.md
