---
name: antigravity-auto-title
description: >-
  Install, configure, test, and customize antigravity-auto-title: a standalone Paseo server plugin (index.server.ts) and zero-dependency Python 3.9+ title generator (generate-title.py) that automatically formats Antigravity agent session titles as "<emoji> <Object> | <Ongoing Goal>" via OpenAI-compatible APIs, Codex CLI, or offline heuristics while protecting manual renames.
  Use when setting up Paseo auto-titling, tuning title format/prompts, debugging hook timeouts or canRename guards, or running generate-title.py mid-workflow.
  触发词：Antigravity 会话自动命名、Paseo 自动标题插件、Agent 对话标题生成与手动改名保护。
  Do NOT overwrite manually renamed sessions, hardcode machine-specific Paseo/Python paths, or leak raw filesystem paths and secret URLs into generated titles.
license: MIT
compatibility: Paseo >= 0.17.4 / Node.js 23+ (built-in TS stripping for tests) and Python 3.9+ standard library
---

# Antigravity Auto Title

Manage and extend `antigravity-auto-title`, a standalone [Paseo](https://paseo.sh) server plugin (`index.server.ts`) paired with a zero-dependency Python 3.9+ generator (`generate-title.py`) that keeps Antigravity session titles concise (`<category_emoji> <Object> | <Ongoing Goal>`) without clobbering user-chosen names.

## Workflow & Reference Routing

**Anti-eager-read rule:** Determine the active task first and read only the matching reference section; do not preload `references/` or run `--help` unnecessarily at startup.

| Active task or condition | Action & on-demand reference |
| --- | --- |
| Install or reload plugin in Paseo (`~/.paseo/local-plugins/antigravity-auto-title`) | Follow **Quick Install & Standalone CLI** below. |
| Invoke or test `generate-title.py` directly on JSON stdin (`--backend`, `--details`) | Follow **Quick Install & Standalone CLI** below and inspect the decision JSON. |
| Customize `config.json`, environment variables, separator, or backend chain (`openai` / `codex` / `heuristic`) | Read [configuration-and-troubleshooting.md](references/configuration-and-troubleshooting.md#configuration-reference). |
| Diagnose why a session was not renamed, hook timeouts, or concurrency aborts | Check the **Runtime Decision & Exception Dispatch** table below, then read [configuration-and-troubleshooting.md](references/configuration-and-troubleshooting.md#troubleshooting-and-safety-guards). |

## Quick Install & Standalone CLI

```bash
# Install into Paseo local plugins directory
mkdir -p ~/.paseo/local-plugins
git clone https://github.com/Ferryyer/antigravity-auto-title.git ~/.paseo/local-plugins/antigravity-auto-title

# Standalone title decision check (stdin JSON -> {action, title, reason})
python3 generate-title.py --backend heuristic --details <<'EOF'
{"current_title":"","original_goal":"Fix auth-service token expiry","recent_turns":[{"id":"1","messages":[{"role":"user","text":"Fix auth-service token expiry"}]}]}
EOF

# Run full verification suite (Python stdlib + Node 23+ TypeScript tests)
python3 -m unittest discover -s tests -p "test_*.py" -v
node --test tests/index.server.test.ts
```

## Runtime Decision & Exception Dispatch

| Observed state / output | Meaning & next action |
| --- | --- |
| `generate-title.py --details` returns `{"action": "rename", "title": "..."}` | Valid `<emoji> <Object> \| <Goal>` candidate produced; Paseo hook refreshes live agent state and updates both `agent.title` and `agent.metadata["antigravity-auto-title.title"]`. |
| `generate-title.py --details` returns `{"action": "keep", ...}` (or `null` without `--details`) | Topic still unclear, backend set to `off`, or candidate matches `current_title`; leave session title unchanged. |
| `canRename(current, last, initial)` returns `false` | Session was started with a custom `--name` or manually edited by the user (`current !== initial` before first auto-title, or `current !== last` afterward); **permanently respect manual ownership**—never force-overwrite metadata to unlock it. |
| Several turns finish while one title is pending | Only one verified later completion waits per agent. Its own cancellation signal and fresh timeline decide whether work continues. Ignore late duplicates. Do not write a stale title by hand. |
| Live refresh detects archived agent, active turn, new user message, or changed title | Concurrency guard triggered while generator was in flight; abort rename silently and let the newer turn's completion hook run cleanly. |
| Agent title changes but workspace title stays the same | A shared workspace, incomplete member list, stale agent snapshot or manually edited workspace title prevents synchronization. Leave the workspace title alone. |
| OpenAI HTTP failure / missing `OPENAI_API_KEY` or `codex` timeout | Under `backend: "auto"`, generator falls back along `openai → codex → heuristic` automatically; check `ANTIGRAVITY_AUTO_TITLE_TIMEOUT` (`3`–`60`s) and `ANTIGRAVITY_AUTO_TITLE_TIMEOUT_MS` (`3000`–`28000`ms) if model calls time out repeatedly. |

## Hard Guardrails

- Keep `generate-title.py` zero-dependency (Python 3.9+ stdlib only) and preserve path/URL sanitization so `/Users/...`, `/home/...`, tokens, and private URLs never leak into session titles.
- Resolve `generate-title.py` relative to `index.server.ts` and resolve `paseo` via `PASEO_BIN` or `PATH`—never reintroduce machine-specific absolute paths.
