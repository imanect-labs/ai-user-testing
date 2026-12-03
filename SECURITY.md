# Security Policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Report them privately through GitHub's **"Report a vulnerability"** button, found on this repository's Security tab (private vulnerability reporting). We will acknowledge your report and keep you informed while we work on a fix.

Of particular interest:

- ways a persona (the LLM driving the browser) could escape its sandbox: running tools or commands, reading files, or reaching hosts outside the target's `allowed_origins`;
- ways secrets (API keys, tokens, account passwords) could leak into prompts, logs, reports or issues;
- ways to write to GitHub without human approval in the Web UI;
- injection through content in the target web app that changes the harness's behavior beyond the persona's actions.

## Scope notes

- The Web UI (`aut serve`) binds to `127.0.0.1` by default and has no authentication. Do not expose it to a network.
- The tool drives real browsers against the target you configure. Use it only on systems you are authorized to test.
