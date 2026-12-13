import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

MODULE_PATH = Path(__file__).resolve().parents[1] / "generate-title.py"
SPEC = importlib.util.spec_from_file_location("generate_title", MODULE_PATH)
assert SPEC and SPEC.loader
gt = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gt)


class ValidateCandidateTests(unittest.TestCase):
    def test_sensitive_model_output_is_rejected_without_echoing_it(self):
        for text in ("/mnt/demo/marker", "~/work/marker", "src/tools/marker.py", r"\\host\share\marker",
                     "www.example.invalid/marker", "ssh://example.invalid/marker",
                     "Bearer marker", "api_key=marker", "--token marker", "ghp_" + "marker" * 2):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, r"^(?!.*marker)"):
                gt.validate_candidate({"action": "rename", "title": "🧩 App | Read " + text, "reason": "test"}, "")

    def test_clean_technical_terms_survive_and_reason_is_filtered(self):
        title = "⚙️ CI/CD | Fix I/O timeout"
        decision = gt.validate_candidate(
            {"action": "rename", "title": title, "reason": "Details in /mnt/demo/marker.log"}, ""
        )
        self.assertEqual(decision["title"], title)
        self.assertNotIn("marker", decision["reason"])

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
            with self.subTest(title=bad), self.assertRaises(ValueError):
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
            with self.subTest(title=bad), self.assertRaises(ValueError):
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
            with self.subTest(title=bad), self.assertRaises(ValueError):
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
    def test_context_limit_must_be_an_integer_in_range(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "settings.json"
            for invalid in (True, 999, 30001, 1200.5):
                path.write_text(json.dumps({"max_context_chars": invalid}), encoding="utf-8")
                with self.subTest(limit=invalid), self.assertRaisesRegex(ValueError, "max_context_chars"):
                    gt.load_config(path)

    def test_paths_headers_and_truncated_wrappers(self):
        for fragment in (
            '"/mnt/Folder Name/marker"', r'"D:\work space\marker"', r"\\host\share\marker",
            "./demo/marker", "~/private/marker", "D:/examples/marker", "HTTPS://example.invalid/a?x=marker",
            "file:///demo/marker", "Bearer marker", "Cookie: a=marker; b=marker",
            'password="the marker"', "--api-key marker", "access_token=marker",
            "--access-token marker", "SESSION_COOKIE=marker", '"logs/private marker.txt"',
            "<environment_context>marker", "<SKILL>marker</SKILL>", "ghp_" + "marker" * 2,
        ):
            with self.subTest(fragment=fragment):
                cleaned = gt.sanitize_text("Fix token expiry " + fragment)
                self.assertNotIn("marker", cleaned)
                self.assertIn("Fix token expiry", cleaned)
        self.assertEqual(gt.sanitize_text("Fix CI/CD, I/O and HTTP/2"), "Fix CI/CD, I/O and HTTP/2")
        self.assertIn("后续内容", gt.sanitize_text("请检查 https://example.invalid/marker，后续内容"))

    def test_sanitizing_english_goal_keeps_the_object_and_removes_dangling_connector(self):
        cfg = {**gt.DEFAULT_CONFIG, "backend": "heuristic"}
        ctx = {"original_goal": "Fix token expiry in auth-service"}
        self.assertEqual(gt.generate_title_decision(ctx, cfg)["title"], "🧩 auth-service | Fix token expiry")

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


class OutboundContextTests(unittest.TestCase):
    def test_malformed_or_sensitive_model_responses_fall_back(self):
        cfg = {**gt.DEFAULT_CONFIG, "backend": "openai", "openai_api_key": "placeholder"}
        context = {"original_goal": "Fix token expiry in auth-service"}
        for value in ([], None, {"action": "rename", "title": 123, "reason": "test"},
                      {"action": "rename", "title": "🧩 App | Read /mnt/marker", "reason": "test"},
                      {"action": "rename", "title": "🧩 App | Read placeholder", "reason": "test"}):
            response = mock.MagicMock()
            body = {"choices": [{"message": {"content": json.dumps(value)}}]}
            response.__enter__.return_value.read.return_value = json.dumps(body).encode()
            with self.subTest(value=value), mock.patch("urllib.request.urlopen", return_value=response):
                decision = gt.generate_title_decision(context, cfg)
                self.assertEqual(decision["title"], "🧩 auth-service | Fix token expiry")

    def test_cli_failure_does_not_log_backend_details(self):
        err = io.StringIO()
        with mock.patch("sys.stdin", io.StringIO('{"original_goal":"Fix parser"}')), \
                mock.patch("sys.stderr", err), mock.patch.object(gt, "load_config", return_value={}), \
                mock.patch.object(gt, "generate_title_decision", side_effect=gt.GeneratorError("marker")):
            self.assertEqual(gt.main([]), 1)
        self.assertIn("failed", err.getvalue())
        self.assertNotIn("marker", err.getvalue())

    def test_both_backends_receive_the_same_filtered_bounded_user_input(self):
        cfg = {**gt.DEFAULT_CONFIG, "backend": "auto", "max_context_chars": 1000,
               "openai_api_key": "placeholder", "openai_base_url": "https://example.invalid/v1"}
        ctx = {
            "current_title": "old /mnt/marker/notes.txt",
            "project_hint": r"D:\demo\marker",
            "original_goal": "<environment_context>marker</environment_context>Fix the parser "
                             "at HTTPS://marker.invalid/example " + "𠮷" * 800,
            "recent_turns": [
                {"id": "marker-id", "messages": [
                    {"role": "assistant", "text": "assistant-marker"},
                    {"role": "tool", "text": "tool-marker"},
                    {"role": "system", "text": "system-marker"},
                    {"role": "user", "text": "Review tests --token marker " + 'a "b" ' * 300},
                ]} for _ in range(5)
            ],
        }
        ctx["recent_turns"][-1]["messages"].append(
            {"role": "user", "text": "Latest request <skill>marker</skill> in /mnt/marker/private.log"}
        )
        payloads = []

        def fake_http(req, **kwargs):
            payloads.append(json.loads(req.data)["messages"][-1]["content"])
            raise OSError("offline")

        def fake_cli(args, **kwargs):
            payloads.append(kwargs["input"])
            output = Path(args[args.index("--output-last-message") + 1])
            output.write_text(json.dumps({"action": "keep", "title": "", "reason": "Already accurate"}))
            return mock.Mock(returncode=0)

        with mock.patch("urllib.request.urlopen", side_effect=fake_http), \
                mock.patch.object(gt, "find_codex", return_value="mock"), \
                mock.patch("subprocess.run", side_effect=fake_cli):
            decision = gt.generate_title_decision(ctx, cfg)
        self.assertEqual(decision["action"], "keep")
        self.assertEqual(decision["title"], ctx["current_title"])
        self.assertEqual(len(payloads), 2)
        self.assertEqual(payloads[0], payloads[1])
        for payload in payloads:
            self.assertLessEqual(len(payload), cfg["max_context_chars"])
            self.assertNotIn("marker", payload)
            self.assertNotIn("notes.txt", payload)
            self.assertNotIn("private.log", payload)
            self.assertIn("Fix the parser", payload)
            self.assertIn("Latest request", payload)
            turns = json.loads(payload)["recent_turns"]
            self.assertTrue(all(m["role"] == "user" for turn in turns for m in turn["messages"]))

    def test_empty_filtered_input_never_starts_an_external_backend(self):
        cfg = {**gt.DEFAULT_CONFIG, "openai_api_key": "placeholder"}
        context = {"original_goal": "<skill>marker", "recent_turns": [{"messages": [
            {"role": "assistant", "text": "private"}, {"role": "user", "text": "https://example.invalid"}
        ]}]}
        with mock.patch.object(gt, "call_openai_compatible") as api, mock.patch.object(gt, "find_codex") as cli:
            self.assertEqual(gt.generate_title_decision(context, cfg)["action"], "keep")
            api.assert_not_called()
            cli.assert_not_called()

    def test_trim_escaped_chars_and_many_messages_without_breaking_unicode(self):
        cfg = {**gt.DEFAULT_CONFIG, "max_context_chars": 1000}
        for char in ('"', "\\", "𠮷", "\ud800", "\n"):
            with self.subTest(char=repr(char)):
                messages = [{"role": "user", "text": "Test " + char * 1400} for _ in range(24)]
                context = {"original_goal": "Fix queues", "current_title": char * 1500,
                           "project_hint": char * 200, "recent_turns": [{"messages": messages}]}
                trimmed = gt.trim_context(context, cfg)
                data = gt.context_json(trimmed, cfg)
                self.assertLessEqual(len(data), cfg["max_context_chars"])
                data.encode("utf-8")
                self.assertIn("Fix queues", data)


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
