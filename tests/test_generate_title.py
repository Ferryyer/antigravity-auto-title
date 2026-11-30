import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock


MODULE_PATH = Path(__file__).resolve().parents[1] / "generate-title.py"
SPEC = importlib.util.spec_from_file_location("generate_title", MODULE_PATH)
assert SPEC and SPEC.loader
gt = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gt)


class ValidateCandidateTests(unittest.TestCase):
    def test_valid_rename_candidate(self):
        result = gt.validate_candidate(
            {
                "action": "rename",
                "title": "🧩 Auth middleware | Fix token expiry",
                "reason": "Summarizes core auth fix",
            },
            "Old title",
        )
        self.assertEqual(result["action"], "rename")
        self.assertEqual(result["title"], "🧩 Auth middleware | Fix token expiry")

    def test_keep_preserves_current_title(self):
        result = gt.validate_candidate(
            {"action": "keep", "title": "ignored", "reason": "Already accurate"},
            "🎨 Login page | Refine spacing",
        )
        self.assertEqual(result["action"], "keep")
        self.assertEqual(result["title"], "🎨 Login page | Refine spacing")

    def test_rejects_missing_or_disallowed_emoji(self):
        for bad in (
            "Auth middleware | Fix expiry",
            "🚀 Auth middleware | Fix expiry",
            "🧩Auth middleware | Fix expiry",
            "🧩 Auth | Fix 🚀 expiry",
        ):
            with self.subTest(title=bad):
                with self.assertRaises(ValueError):
                    gt.validate_candidate(
                        {"action": "rename", "title": bad, "reason": "test"}, ""
                    )

    def test_rejects_bad_separators_or_empty_sides(self):
        for bad in (
            "🧩 Auth middleware Fix expiry",
            "🧩 Auth | Fix | expiry",
            "🧩 Auth｜Fix expiry",
            "🧩  | Fix expiry",
            "🧩 Auth | ",
        ):
            with self.subTest(title=bad):
                with self.assertRaises(ValueError):
                    gt.validate_candidate(
                        {"action": "rename", "title": bad, "reason": "test"}, ""
                    )

    def test_rejects_private_data_and_length_violations(self):
        for bad in (
            "🧩 Repo | Fix /Users/alice/secret",
            "🧩 Auth | Call https://example.com",
            "🧩 Key | Rotate sk-1234567890abcdef",
            "🧩 Mail | Notify user@example.com",
            "🧩 Win | Read C:\\Users\\dev\\file",
            "🧩 Line | Multi\nline",
            "🧩 " + ("a" * 50) + " | Goal",
        ):
            with self.subTest(title=bad):
                with self.assertRaises(ValueError):
                    gt.validate_candidate(
                        {"action": "rename", "title": bad, "reason": "test"}, ""
                    )

    def test_normalize_candidate_and_project_prefix(self):
        normalized = gt.normalize_candidate(
            {"action": "rename", "title": "🧩  my-app auth-flow｜Fix   expiry ", "reason": "ok"},
            separator=" | ",
        )
        self.assertEqual(normalized["title"], "🧩 my-app auth-flow | Fix expiry")
        stripped = gt.normalize_project_prefix(
            normalized, {"project_hint": "my-app"}, separator=" | "
        )
        self.assertEqual(stripped["title"], "🧩 auth-flow | Fix expiry")


class ConfigAndSanitizeTests(unittest.TestCase):
    def test_sanitize_text_scrubs_paths_urls_and_tokens(self):
        raw = (
            "<environment_context>ignore me</environment_context>\n"
            "Fix /Users/example/src/auth-helper.ts and https://secret.example.com/api "
            "with sk-secretkey123456 and user@example.com"
        )
        cleaned = gt.sanitize_text(raw)
        self.assertNotIn("/Users/", cleaned)
        self.assertNotIn("https://", cleaned)
        self.assertNotIn("sk-secretkey123456", cleaned)
        self.assertNotIn("user@example.com", cleaned)
        self.assertIn("auth-helper.ts", cleaned)

    def test_load_config_reads_file_and_env_overrides(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.json"
            cfg_path.write_text(
                json.dumps(
                    {
                        "backend": "heuristic",
                        "recent_turns": 3,
                        "model_timeout_seconds": 12,
                        "separator": "｜",
                    }
                ),
                encoding="utf-8",
            )
            with mock.patch.dict(
                os.environ,
                {"ANTIGRAVITY_AUTO_TITLE_TIMEOUT": "15"},
                clear=False,
            ):
                cfg = gt.load_config(cfg_path)
            self.assertEqual(cfg["backend"], "heuristic")
            self.assertEqual(cfg["recent_turns"], 3)
            self.assertEqual(cfg["model_timeout_seconds"], 15)
            self.assertEqual(cfg["separator"], "｜")


class HeuristicAndBackendTests(unittest.TestCase):
    def test_heuristic_keeps_greetings(self):
        cfg = {**gt.DEFAULT_CONFIG, "backend": "heuristic"}
        decision = gt.generate_title_decision(
            {
                "current_title": "hello",
                "project_hint": "demo",
                "original_goal": "hello",
                "recent_turns": [{"id": "t1", "messages": [{"role": "user", "text": "hi!"}]}],
            },
            cfg,
        )
        self.assertEqual(decision["action"], "keep")
        self.assertEqual(decision["title"], "hello")

    def test_heuristic_generates_english_bugfix_title(self):
        cfg = {**gt.DEFAULT_CONFIG, "backend": "heuristic"}
        decision = gt.generate_title_decision(
            {
                "current_title": "Fix token expiry in auth-service",
                "project_hint": "backend",
                "original_goal": "Fix token expiry in `auth-service` when refreshing JWT sessions",
                "recent_turns": [
                    {
                        "id": "t1",
                        "messages": [
                            {
                                "role": "user",
                                "text": "Fix token expiry in `auth-service` when refreshing JWT sessions",
                            }
                        ],
                    }
                ],
            },
            cfg,
        )
        self.assertEqual(decision["action"], "rename")
        self.assertTrue(decision["title"].startswith("🧩 "))
        self.assertIn(" | ", decision["title"])
        self.assertIn("auth-service", decision["title"])
        self.assertLessEqual(len(decision["title"]), 48)
        self.assertTrue(gt.is_valid_title(decision["title"]))

    def test_heuristic_generates_chinese_design_or_docs_title(self):
        cfg = {**gt.DEFAULT_CONFIG, "backend": "heuristic"}
        decision = gt.generate_title_decision(
            {
                "current_title": "帮我整理一份 README 安装文档",
                "project_hint": "antigravity-auto-title",
                "original_goal": "帮我整理一份 README 安装文档和使用指南",
                "recent_turns": [
                    {"id": "t1", "messages": [{"role": "user", "text": "帮我整理一份 README 安装文档和使用指南"}]}
                ],
            },
            cfg,
        )
        self.assertEqual(decision["action"], "rename")
        self.assertTrue(decision["title"].startswith("📝 "))
        self.assertTrue(gt.is_valid_title(decision["title"]))

    def test_heuristic_preserves_valid_title_on_followup(self):
        cfg = {**gt.DEFAULT_CONFIG, "backend": "heuristic"}
        current = "🧩 auth-service | Fix token expiry"
        decision = gt.generate_title_decision(
            {
                "current_title": current,
                "project_hint": "backend",
                "original_goal": "Fix token expiry in auth-service",
                "recent_turns": [
                    {"id": "t1", "messages": [{"role": "user", "text": "Add unit tests"}]}
                ],
            },
            cfg,
        )
        self.assertEqual(decision["action"], "keep")
        self.assertEqual(decision["title"], current)

    def test_openai_backend_parses_and_falls_back_on_error(self):
        cfg = {
            **gt.DEFAULT_CONFIG,
            "backend": "auto",
            "openai_api_key": "test-key-placeholder",
            "openai_base_url": "https://api.example.invalid/v1",
        }
        payload = {
            "choices": [
                {
                    "message": {
                        "content": json.dumps(
                            {
                                "action": "rename",
                                "title": "🔎 Vector DBs | Compare latency",
                                "reason": "Benchmark comparison",
                            }
                        )
                    }
                }
            ]
        }

        class FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return json.dumps(payload).encode("utf-8")

        ctx = {
            "current_title": "Compare vector databases",
            "project_hint": "research",
            "original_goal": "Compare pgvector vs Qdrant latency",
            "recent_turns": [{"id": "t1", "messages": [{"role": "user", "text": "Compare pgvector vs Qdrant latency"}]}],
        }
        with mock.patch("urllib.request.urlopen", return_value=FakeResp()):
            decision = gt.generate_title_decision(ctx, cfg)
        self.assertEqual(decision["action"], "rename")
        self.assertEqual(decision["title"], "🔎 Vector DBs | Compare latency")

        # Verify clean fallback to deterministic heuristic when HTTP call fails and codex is unavailable.
        with (
            mock.patch("urllib.request.urlopen", side_effect=OSError("offline")),
            mock.patch.object(gt, "find_codex", return_value=None),
        ):
            fallback = gt.generate_title_decision(ctx, cfg)
        self.assertEqual(fallback["action"], "rename")
        self.assertTrue(gt.is_valid_title(fallback["title"]))

    def test_codex_backend_uses_mocked_subprocess(self):
        cfg = {**gt.DEFAULT_CONFIG, "backend": "codex"}
        ctx = {
            "current_title": "Add CI workflow",
            "project_hint": "repo",
            "original_goal": "Add GitHub Actions CI workflow",
            "recent_turns": [{"id": "t1", "messages": [{"role": "user", "text": "Add GitHub Actions CI workflow"}]}],
        }

        def fake_run(args, **kwargs):
            out_idx = args.index("--output-last-message") + 1
            Path(args[out_idx]).write_text(
                json.dumps(
                    {
                        "action": "rename",
                        "title": "⚙️ GitHub CI | Add test workflow",
                        "reason": "CI setup task",
                    }
                ),
                encoding="utf-8",
            )
            return mock.Mock(returncode=0, stdout="", stderr="")

        with (
            mock.patch.object(gt, "find_codex", return_value="/usr/local/bin/codex"),
            mock.patch("subprocess.run", side_effect=fake_run),
        ):
            decision = gt.generate_title_decision(ctx, cfg)
        self.assertEqual(decision["action"], "rename")
        self.assertEqual(decision["title"], "⚙️ GitHub CI | Add test workflow")

    def test_cli_main_outputs_json_string_or_null(self):
        stdin_data = json.dumps(
            {
                "current_title": "Implement webhook retry queue",
                "project_hint": "worker",
                "original_goal": "Implement webhook retry queue with exponential backoff",
                "recent_turns": [
                    {
                        "id": "t1",
                        "messages": [
                            {"role": "user", "text": "Implement webhook retry queue with exponential backoff"}
                        ],
                    }
                ],
            }
        )
        stdout = io.StringIO()
        with mock.patch("sys.stdin", io.StringIO(stdin_data)), mock.patch("sys.stdout", stdout):
            rc = gt.main(["--backend", "heuristic"])
        self.assertEqual(rc, 0)
        parsed = json.loads(stdout.getvalue())
        self.assertIsInstance(parsed, str)
        self.assertTrue(gt.is_valid_title(parsed))

        # Disabled backend returns null.
        stdout_off = io.StringIO()
        with mock.patch("sys.stdin", io.StringIO(stdin_data)), mock.patch("sys.stdout", stdout_off):
            rc_off = gt.main(["--backend", "off"])
        self.assertEqual(rc_off, 0)
        self.assertIsNone(json.loads(stdout_off.getvalue()))


if __name__ == "__main__":
    unittest.main()
