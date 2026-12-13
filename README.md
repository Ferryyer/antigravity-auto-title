# antigravity-auto-title

[![skills.sh](https://skills.sh/b/Ferryyer/antigravity-auto-title?style=flat-square)](https://skills.sh/Ferryyer/antigravity-auto-title)

A standalone [Paseo](https://paseo.sh) server plugin and Agent Skill that automatically generates structured, stable session titles for **Antigravity** agents after turns complete.

> **中文简介**：面向 [Paseo](https://paseo.sh) 的独立 **Antigravity** 会话自动命名插件与零依赖 Python 标题生成器，按 `<分类 Emoji> <对象> | <持续目标>` 格式在每轮对话结束后自动生成高辨识度标题，支持 OpenAI 兼容接口、Codex CLI 与离线启发式三级回退，并内置手动改名锁定与并发竞态保护。

## Try it locally / 本地试用

From the checkout, try the built-in generator with a synthetic request. This command uses the Python standard library and makes no model call. With default settings it prints the JSON string below.

```bash
python3 generate-title.py --backend heuristic <<'EOF'
{"current_title":"","original_goal":"Fix token expiry in auth-service","recent_turns":[]}
EOF
```

```json
"🧩 auth-service | Fix token expiry"
```

默认的 `auto` 模式可能调用外部模型。上面的试用命令只在本地生成标题。要让内置插件也只用本地规则，请在启动 Paseo 的环境里设置 `ANTIGRAVITY_AUTO_TITLE_BACKEND=heuristic`。

## What reaches a model / 模型会收到什么

The hook passes local context to the Python generator. In `auto`, `openai` or `codex` mode, the built-in generator can send the current title, project folder name, original request and recent user text to a configured model. It drops turn IDs and non-user messages and filters common paths, addresses, authorization headers, credential assignments and host context blocks. The `max_context_chars` setting caps the serialized user message including JSON escapes and the title separator. The system prompt and request envelope are separate.

Filtering can miss sensitive text, including project names and details written in ordinary prose. Choose `heuristic` for local generation or `off` to leave titles unchanged. The optional `--details` output includes the original local title on a keep decision. Check it before sharing. A custom generator controls its own data handling.

内置生成器会过滤常见的路径、链接、授权头和密钥赋值，移除回合编号及非用户消息。标题、项目目录名、原始需求和最近的用户文字仍可能包含敏感内容。过滤无法识别所有隐私信息。敏感会话建议使用 `heuristic`，也可用 `off` 关闭改名。分享 `--details` 输出前请检查原始标题。

## Title Format

Titles follow a consistent scannable structure:

```text
<category_emoji> <Object> | <Ongoing Goal>
```

Examples:
- `🧩 auth-service | Fix token expiry`
- `🎨 Login page | Refine responsive layout`
- `🔎 Vector DBs | Compare query latency`
- `⚙️ GitHub CI | Add test workflow`

### Category Emojis

| Emoji | Category |
| --- | --- |
| `🎬` | Content, video, script, or media creation |
| `🧩` | Software, plugin, API, or tool development & bug fixes |
| `🔎` | Research, comparison, investigation, or audit |
| `🎨` | UI, page layout, visual design, or styling |
| `📝` | Documentation, guides, methodology, or writing |
| `📅` | Scheduling, reminders, or task planning |
| `⚙️` | Environment setup, installation, or configuration |
| `💬` | General discussion with an explicit topic |

## Features

- **Zero external Python dependencies**: `generate-title.py` uses only the Python standard library (Python 3.9+).
- **Flexible title backends** (`backend: "auto"` by default):
  1. **OpenAI-compatible HTTP API** when `OPENAI_API_KEY` (or `openai_api_key`) is configured.
  2. **Codex CLI** (`codex exec`) when an executable `codex` binary is available.
  3. **Deterministic offline heuristic fallback** so titles still work with no API key or network access.
- **Manual title protection**: Checks the live title, ownership metadata and turn state again before applying a generated name. Workspace updates also require a complete single-agent listing.
- **Portable path resolution**: Resolves `generate-title.py` relative to `index.server.ts`, finds `paseo` via `PASEO_BIN` or `PATH`, and supports `PASEO_HOME` and `ANTIGRAVITY_AUTO_TITLE_PYTHON`.

## Installation

Clone or copy this directory into Paseo's local plugins folder:

```bash
mkdir -p ~/.paseo/local-plugins
git clone https://github.com/Ferryyer/antigravity-auto-title.git ~/.paseo/local-plugins/antigravity-auto-title
```

Ensure `python3` (3.9+) and the `paseo` CLI are available on `PATH` (or configure overrides below), then restart or reload Paseo.

### Install Companion Agent Skill (Claude Code / Codex / Cursor / Antigravity)

```bash
npx skills add Ferryyer/antigravity-auto-title
```

## Configuration

Create `~/.config/antigravity-auto-title/config.json` (optional — all settings have sensible defaults):

```json
{
  "enabled": true,
  "backend": "auto",
  "model": "gpt-4o-mini",
  "openai_base_url": "https://api.openai.com/v1",
  "recent_turns": 5,
  "model_timeout_seconds": 18,
  "max_title_length": 48,
  "separator": " | ",
  "fallback_heuristic": true
}
```

### Environment Variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `ANTIGRAVITY_AUTO_TITLE_CONFIG` | Custom path to `config.json` | `~/.config/antigravity-auto-title/config.json` |
| `ANTIGRAVITY_AUTO_TITLE_ENABLED` | Enable/disable hook (`true`/`false`) | `true` |
| `ANTIGRAVITY_AUTO_TITLE_BACKEND` | `auto`, `openai`, `codex`, `heuristic`, or `off` | `auto` |
| `ANTIGRAVITY_AUTO_TITLE_MODEL` | Model name for OpenAI-compatible or Codex backend | `gpt-4o-mini` |
| `OPENAI_API_KEY` | API key for OpenAI-compatible HTTP endpoint | — |
| `OPENAI_BASE_URL` | Base URL for OpenAI-compatible HTTP endpoint | `https://api.openai.com/v1` |
| `CODEX_BIN` | Explicit path to `codex` CLI binary | Auto-detected |
| `ANTIGRAVITY_AUTO_TITLE_TIMEOUT` | Python generator model timeout (seconds, `3`–`60`) | `18` |
| `ANTIGRAVITY_AUTO_TITLE_TIMEOUT_MS` | Node hook subprocess timeout (ms, `3000`–`28000`) | `22000` |
| `ANTIGRAVITY_AUTO_TITLE_RECENT_TURNS` | Number of recent user turns passed to generator (`1`–`10`) | `5` |
| `ANTIGRAVITY_AUTO_TITLE_SEPARATOR` | Separator between Object and Goal (`" \| "` or `"｜"`) | `" \| "` |
| `ANTIGRAVITY_AUTO_TITLE_PYTHON` | Python executable path | `python3` |
| `PASEO_BIN` | Explicit path to `paseo` CLI binary | Auto-detected from `PATH` |
| `PASEO_HOME` | Paseo state home directory | `~/.paseo` |

## Model limits / 模型限制

The HTTP response body and the Codex final message each have a 64 KiB limit.
The generator discards CLI logs. In `auto` mode, both model attempts share
`model_timeout_seconds`. A failed HTTP call leaves only the unused time for
Codex. The generator ignores late replies and falls back to local rules if
`fallback_heuristic` is enabled. With that option off, exhausted automatic
attempts leave the title alone. A failed explicitly selected model can return
an error.

The hook waits 22 seconds for the generator by default. If you set
`ANTIGRAVITY_AUTO_TITLE_TIMEOUT` or `model_timeout_seconds`, it allows two extra
seconds for startup and fallback, capped at 28 seconds in total. The seconds
environment variable takes precedence over the file. An explicit
`ANTIGRAVITY_AUTO_TITLE_TIMEOUT_MS` overrides the inferred hook limit.

| Model seconds | Explicit hook limit | Generator timeout | Maximum time for models inside the hook |
| --- | --- | --- | --- |
| 18 (default) | unset | 22 s | 18 s |
| 10 | unset | 12 s | 10 s |
| 60 | unset | 28 s | 27 s minus startup |
| 18 | 5000 ms | 5 s | 4 s minus startup |

The built-in Python generator reserves the last second of the hook window for
local fallback and output. If the model window is already over, it skips both
model backends. HTTP timeouts apply to individual blocking operations, so a
slow stream can still prevent a timely fallback. Running Python directly
keeps the configured 3–60 second model budget. A custom generator is responsible
for handling the hook's cutoff.

两次模型尝试共用时间预算，HTTP 响应体和 Codex 最后一条消息各限 64 KiB。
未指定超时时，插件等待 22 秒，模型默认使用 18 秒。若设置秒数，插件在此基础上多留
2 秒，总时限不超过 28 秒。秒数环境变量优先于配置文件，显式毫秒设置优先于推算值。
内置生成器把最后 1 秒留给本地回退和输出。若启动后模型时间已用完，跳过两种模型。
慢速 HTTP 流仍可能来不及回退。单独运行 Python 继续使用所设的 3 到 60 秒模型预算。

### Cancellation and late results / 取消与迟到的结果

After cancellation or a generator timeout, the hook discards buffered output even if the
child later exits successfully. It requests shutdown and gives the direct child up to
250 ms of cleanup time before forcing termination. The bundled POSIX generator can use
this time to stop its CLI subprocess and unwind temporary files. A custom generator
must manage its own descendants. Cleanup can extend the wait beyond the result window.

A rename request already sent to Paseo cannot be recalled. If its acknowledgement is late,
the hook leaves ownership metadata unchanged. Check the actual session title before retrying.

取消或超时后，插件丢弃已缓冲的结果，单独给直接子进程最多 250 毫秒清理时间。
内置生成器在 POSIX 上会尝试清理下游命令和临时文件。自定义程序需要自行管理子进程。
已经发给 Paseo 的改名请求无法撤回，若确认迟到，插件不会据此更新标题归属。请先核对实际标题。

## How Manual Titles Are Protected

Paseo does not expose an explicit "manual vs. automatic" title flag. The plugin checks the following before updating a title.

1. **Before the plugin has renamed an agent**: renaming is only allowed if the agent title is empty/`null` or still equals Paseo's auto-derived first-line default (`initial`). If the agent was started with a custom `--name` or renamed by you before the first hook runs, it is left untouched.
2. **After the plugin has renamed an agent**: the generated title is stored in `agent.metadata["antigravity-auto-title.title"]`. On subsequent turns, renaming is only allowed while `agent.title === metadata[key]`. Any manual rename immediately freezes automatic updates for that agent.
3. **Concurrency check**: Before applying a rename, the plugin refreshes the agent. It stops if the title or its ownership metadata changed, the agent was archived, another turn started, or a new message arrived.
4. **Workspace check**: After the agent rename, the plugin checks one page of up to 200 agents. A partial page, another member, or a stale agent snapshot leaves the workspace alone. The workspace must still have its original or plugin-managed name when refreshed.

These are separate reads and writes. A manual edit made between the last check and the write can still race with the plugin.

插件会在改名前重新检查会话标题、归属记录和活动状态。只有成员信息完整、工作区仅有当前会话且名称仍符合条件时，才会同步工作区名称。检查和写入分开执行，在两者之间发生的手动编辑仍可能与自动改名冲突。

## Overlapping turns / 连续回合

Each agent has one active title update and space for one waiting completion in
this plugin process. A later completion can replace the waiting one after the
plugin verifies its turn ID against the live timeline. Duplicate callbacks for
an active or waiting turn are ignored. Different agents run independently.

A waiting callback keeps its own cancellation signal. When it runs, the plugin
reads fresh context and checks title ownership again. Before renaming, it also
checks the latest user turn and timeline epoch. A stale or missing timeline,
manual edit, active turn or archive stops the update. The plugin cannot undo
a rename already sent to Paseo. Acknowledged renames save their ownership
metadata before the next update takes over, unless the hook was cancelled.

同一会话同时只执行一次标题更新，另保留一个等待位置。较新的已完成回合须通过当前时间线核验才能替换等待项。
重复通知不会再次启动正在处理或等待的回合。不同会话互不阻塞。排队后会重新读取上下文，
改名前再次核对回合、时间线版本、标题归属和活动状态。已发出的改名无法撤回。
等待只保存在当前插件进程中，重启后不会重放。

## Development & Tests

Run both the Python and Node.js test suites:

```bash
python3 -m py_compile generate-title.py tests/test_generate_title.py
python3 -m unittest discover -s tests -p "test_*.py" -v
node --test tests/index.server.test.ts
```

(`node --test` requires Node.js 23+ for built-in TypeScript type stripping.)

## License

[MIT](LICENSE)
