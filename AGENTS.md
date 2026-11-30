# AGENTS.md

## Overview

`antigravity-auto-title` is a standalone Paseo server plugin (`index.server.ts`, `paseo-plugin.json`) and zero-dependency Python 3.9+ title generator (`generate-title.py`) that formats Antigravity session titles as `<category_emoji> <Object> | <Ongoing Goal>`, bundled with an Agent Skill (`skills/antigravity-auto-title/SKILL.md`).

## Verification Commands

- **Python syntax & unit tests**: `python3 -m py_compile generate-title.py tests/test_generate_title.py && python3 -m unittest discover -s tests -p "test_*.py" -v`
- **Node / TypeScript hook tests (Node 23+)**: `node --test tests/index.server.test.ts`
- **Validate Agent Skill discovery**: `npx skills add . --list`

## Hard Invariants

- **Manual title ownership**: `canRename(current, last, initial)` and pre-apply live-state rechecks must never overwrite custom `--name` sessions, manual user edits, archived agents, or active turns.
- **Zero Python dependencies & portable paths**: Keep `generate-title.py` on Python 3.9+ stdlib only; resolve scripts/binaries dynamically via `index.server.ts` relative paths, `PASEO_BIN`, `ANTIGRAVITY_AUTO_TITLE_PYTHON`, and `PATH`.
- **Title sanitization**: Strip filesystem paths, URLs, and credentials from generated titles; never commit `config.local.json` or API keys.
