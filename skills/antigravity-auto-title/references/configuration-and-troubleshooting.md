# Configuration & Troubleshooting

## Configuration Reference

Optional JSON file at `~/.config/antigravity-auto-title/config.json` (override path via `ANTIGRAVITY_AUTO_TITLE_CONFIG`):

```json
{
  "enabled": true,
  "backend": "auto",
  "model": "gpt-4o-mini",
  "openai_base_url": "https://api.openai.com/v1",
  "recent_turns": 5,
  "max_context_chars": 12000,
  "model_timeout_seconds": 18,
  "max_title_length": 48,
  "separator": " | ",
  "fallback_heuristic": true
}
```

### Environment Variable Overrides

| Variable | Default | Notes |
| --- | --- | --- |
| `ANTIGRAVITY_AUTO_TITLE_ENABLED` | `true` | Set `false` to pause hook execution without uninstalling |
| `ANTIGRAVITY_AUTO_TITLE_BACKEND` | `auto` | `auto` (`openai` → `codex` → `heuristic`), `openai`, `codex`, `heuristic`, or `off` |
| `ANTIGRAVITY_AUTO_TITLE_MODEL` | `gpt-4o-mini` | Model ID passed to OpenAI-compatible API or `codex exec` |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` | — / `https://api.openai.com/v1` | Required only for the `openai` HTTP backend; never commit keys to `config.json` in Git |
| `CODEX_BIN` | Auto-detected | Explicit path to `codex` CLI binary |
| `ANTIGRAVITY_AUTO_TITLE_TIMEOUT` | `18` | Integer from `3` to `60` seconds shared by both models |
| `ANTIGRAVITY_AUTO_TITLE_TIMEOUT_MS` | `22000` | Overrides the inferred generator limit, clamped to `3000`–`28000` ms |
| `ANTIGRAVITY_AUTO_TITLE_RECENT_TURNS` | `5` | Clamped to `1`–`10` user/assistant turns sent to the generator |
| `ANTIGRAVITY_AUTO_TITLE_SEPARATOR` | `" \| "` | Supports `" \| "` or fullwidth `"｜"` |
| `ANTIGRAVITY_AUTO_TITLE_PYTHON` | `python3` | Explicit Python 3.9+ interpreter |
| `PASEO_BIN` / `PASEO_HOME` | `PATH` / `~/.paseo` | Paseo CLI binary and state root |

The built-in generator caps the serialized model input at `max_context_chars` (1,000–30,000 characters, default 12,000). It reserves space for the original request and prioritizes the newest user messages. It removes source turn IDs and non-user messages. The current title, project hint and remaining text may still disclose sensitive information. Use `heuristic` to avoid model calls. Treat `--details` output as local data because a keep decision preserves the original title.

## Troubleshooting and Safety Guards

1. **Session never gets auto-titled**:
   - Inspect `agent.title` vs `deriveInitialTitle(firstUserMessage)` and `agent.metadata["antigravity-auto-title.title"]`. If the user launched Paseo with a custom title or edited it manually, `canRename` intentionally returns `false`.
   - Verify the agent provider belongs to Antigravity and `ANTIGRAVITY_AUTO_TITLE_ENABLED` is not `false`.
2. **Subprocess timeout or `paseo` binary not found**:
   - Daemonized Paseo servers may run with a minimal `PATH`. Set `PASEO_BIN` and `ANTIGRAVITY_AUTO_TITLE_PYTHON` in the Paseo server environment if binaries live outside `/usr/local/bin` or `/opt/homebrew/bin`.
   - Node defaults to 22 seconds. An explicit model timeout gives the generator that many seconds plus two, capped at 28. The seconds environment variable overrides the file. An explicit millisecond limit overrides that calculation.
   - The built-in generator counts startup time against the hook limit and reserves one second for fallback and output. Both backends share the remaining model time. HTTP timeouts apply to individual operations, so a slow response can still exhaust the hook window.
   - Late output cannot authorize a title change. Allow up to 250 ms for child cleanup after cancellation or timeout. If a rename was already sent, recheck the live title before retrying. A custom generator must clean up its own descendants.
3. **Title rejected by format validator**:
   - Generated candidates must start with one of the 8 category emojis (`🎬`, `🧩`, `🔎`, `🎨`, `📝`, `📅`, `⚙️`, `💬`), contain exactly one separator between `<Object>` and `<Ongoing Goal>`, stay within `max_title_length`, and strip raw filesystem paths or URLs. The generator accepts at most 64 KiB for the full HTTP body or the Codex last message. In `auto` mode, an invalid response can try the next model if time remains. Local fallback requires `fallback_heuristic` to be `true`.
