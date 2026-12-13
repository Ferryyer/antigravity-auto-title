import http.client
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
                      {"action": "keep", "title": "", "reason": []},
                      {"action": "rename", "title": "🧩 App | Read /mnt/marker", "reason": "test"},
                      {"action": "rename", "title": "🧩 App | Read placeholder", "reason": "test"}):
            response = mock.MagicMock()
            body = {"choices": [{"message": {"content": json.dumps(value)}}]}
            response.__enter__.return_value.getheader.return_value = None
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


class BackendFailureTests(unittest.TestCase):
    def setUp(self):
        self.context = {"original_goal": "Fix token expiry in auth-service", "current_title": "Original"}
        self.config = {**gt.DEFAULT_CONFIG, "openai_api_key": "placeholder", "model_timeout_seconds": 3}
        self.reply = json.dumps({"action": "keep", "title": "", "reason": "已有标题"}, ensure_ascii=False)
        self.body = json.dumps({"choices": [{"message": {"content": self.reply}}]}, ensure_ascii=False).encode()
        self.limit = 64 * 1024

    def http(self, response, **settings):
        config = dict(self.config, backend="openai", **settings)
        with mock.patch("urllib.request.urlopen", side_effect=[response]):
            return gt.generate_title_decision(self.context, config)

    def test_http_size_is_counted_in_bytes_with_or_without_content_length(self):
        for size in (self.limit, self.limit + 1):
            for declared in (None, str(size)):
                response = mock.MagicMock()
                stream = response.__enter__.return_value
                stream.getheader.return_value = declared
                stream.read.side_effect = io.BytesIO(self.body.ljust(size)).read
                with self.subTest(size=size, declared=declared):
                    self.assertEqual(self.http(response)["action"], "keep" if size == self.limit else "rename")
                    if declared and size > self.limit:
                        stream.read.assert_not_called()
                    else:
                        stream.read.assert_called_once_with(self.limit + 1)

    def test_truncated_http_even_with_a_valid_json_prefix_falls_back(self):
        # A sized read can return a short body instead of raising IncompleteRead.
        wire = b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n" % (len(self.body) + 1) + self.body
        sock = mock.Mock()
        sock.makefile.return_value = io.BytesIO(wire)
        response = http.client.HTTPResponse(sock)
        response.begin()
        for failure in (response, http.client.IncompleteRead(b"partial"), http.client.BadStatusLine("marker")):
            self.assertEqual(self.http(failure)["title"], "🧩 auth-service | Fix token expiry")
        self.assertTrue(response.closed)

    def test_deep_json_and_invalid_utf8_follow_the_failure_policy(self):
        response = mock.MagicMock()
        stream = response.__enter__.return_value
        stream.getheader.return_value = None
        stream.read.return_value = b"\xff"
        self.assertEqual(self.http(response)["action"], "rename")
        stream.read.return_value = self.body
        with mock.patch("json.loads", side_effect=RecursionError):
            self.assertEqual(self.http(response)["action"], "rename")
        with self.assertRaises(gt.GeneratorError) as error:
            self.http(http.client.BadStatusLine("marker"), fallback_heuristic=False)
        self.assertNotIn("marker", str(error.exception))

    def test_codex_reads_only_the_bounded_last_message(self):
        for size in (self.limit, self.limit + 1):
            def run(args, size=size, **kwargs):
                self.assertEqual(kwargs["stdout"], gt.subprocess.DEVNULL)
                self.assertEqual(kwargs["stderr"], gt.subprocess.DEVNULL)
                output = Path(args[args.index("--output-last-message") + 1])
                output.write_bytes(self.reply.encode().ljust(size))
                return mock.Mock(returncode=0)

            with self.subTest(size=size), mock.patch.object(gt, "find_codex", return_value="mock"), \
                    mock.patch("subprocess.run", side_effect=run):
                decision = gt.generate_title_decision(self.context, dict(self.config, backend="codex"))
                self.assertEqual(decision["action"], "keep" if size == self.limit else "rename")

    def test_codex_timeout_and_unavailable_temp_directory_respect_fallback(self):
        config = dict(self.config, backend="codex")
        timeout = gt.subprocess.TimeoutExpired("marker", 3)
        with mock.patch.object(gt, "find_codex", return_value="mock"), \
                mock.patch("subprocess.run", side_effect=timeout) as cli:
            self.assertEqual(gt.generate_title_decision(self.context, config)["action"], "rename")
            cli.assert_called_once()
            with mock.patch("tempfile.TemporaryDirectory", side_effect=OSError("marker")):
                self.assertEqual(gt.generate_title_decision(self.context, config)["action"], "rename")
                with self.assertRaises(gt.GeneratorError) as error:
                    gt.generate_title_decision(self.context, dict(config, fallback_heuristic=False))
                self.assertNotIn("marker", str(error.exception))
            cli.assert_called_once()

    @unittest.skipUnless(os.name == "posix", "requires POSIX signals and file locking")
    def test_cancelled_hook_generator_releases_its_own_cli_and_temporary_files(self):
        import fcntl
        import subprocess
        import sys
        import time

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            helper = root / "fixture-backend"
            helper.write_text(
                "#!/usr/bin/env python3\n"
                "import fcntl, time\n"
                "from pathlib import Path\n"
                "root = Path(__file__).parent\n"
                "with (root / 'busy').open('w') as lock:\n"
                "    fcntl.flock(lock, fcntl.LOCK_EX)\n"
                "    (root / 'started').touch()\n"
                "    time.sleep(2)\n",
                encoding="utf-8",
            )
            helper.chmod(0o700)
            config = root / "settings.json"
            config.write_text(json.dumps({"backend": "codex", "codex_bin": str(helper)}))
            env = {"HOME": folder, "TMPDIR": folder, "PATH": os.path.dirname(sys.executable) + os.pathsep + os.defpath,
                   gt.PARENT_DEADLINE: str(round(time.time() * 1000) + 12000)}
            with subprocess.Popen(
                [sys.executable, "-I", "-S", str(MODULE_PATH.resolve()), "--config", str(config)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                cwd=folder, env=env,
            ) as child:
                try:
                    child.stdin.write(json.dumps(self.context).encode())
                    child.stdin.close()
                    limit = time.monotonic() + 5
                    while not (root / "started").exists() and child.poll() is None and time.monotonic() < limit:
                        time.sleep(0.01)
                    self.assertTrue((root / "started").exists(), "fixture not ready")
                    child.terminate()
                    self.assertNotEqual(child.wait(timeout=3), 0)
                    self.assertEqual(child.stdout.read(), b"")
                    self.assertEqual(child.stderr.read(), b"")
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.wait(timeout=3)
            with (root / "busy").open() as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(list(root.glob("antigravity-auto-title-*")), [])

    def test_parent_deadline_caps_model_time_after_startup(self):
        for now, deadline_ms, expected in [(100, "101250", 1.25), (100, "120000", 3)]:
            with self.subTest(deadline_ms=deadline_ms), mock.patch.dict(
                os.environ, {"ANTIGRAVITY_AUTO_TITLE_PARENT_DEADLINE_MS": deadline_ms}
            ), mock.patch("time.time", return_value=now), mock.patch(
                "time.monotonic", return_value=500
            ), mock.patch.object(gt, "call_openai_compatible", return_value={
                "action": "keep", "title": "", "reason": "fixture"
            }) as http:
                gt.generate_title_decision(self.context, self.config)
                self.assertEqual(http.call_args.kwargs["deadline"], 500 + expected)

    def test_expired_parent_skips_both_model_backends(self):
        for fallback in (False, True):
            with self.subTest(fallback=fallback), mock.patch.dict(
                os.environ, {"ANTIGRAVITY_AUTO_TITLE_PARENT_DEADLINE_MS": "123000"}
            ), mock.patch("time.time", return_value=124), mock.patch.object(
                gt, "call_openai_compatible", side_effect=AssertionError("model called")
            ), mock.patch.object(gt, "find_codex", side_effect=AssertionError("CLI started")):
                config = dict(self.config, fallback_heuristic=fallback)
                result = gt.generate_title_decision(self.context, config)
                self.assertEqual(result["action"], "rename" if fallback else "keep")

    def test_parent_budget_is_shared_with_cli_after_failed_http(self):
        def fail(*args, **kwargs):
            self.assertEqual(kwargs["deadline"], 501.25)
            clock.return_value += 1
            raise gt.GeneratorError("simulated")

        with mock.patch.dict(os.environ, {"ANTIGRAVITY_AUTO_TITLE_PARENT_DEADLINE_MS": "101250"}), \
                mock.patch("time.time", return_value=100), \
                mock.patch("time.monotonic", return_value=500) as clock, \
                mock.patch.object(gt, "call_openai_compatible", side_effect=fail), \
                mock.patch.object(gt, "find_codex", return_value="mock"), \
                mock.patch("subprocess.run", side_effect=OSError) as run:
            gt.generate_title_decision(self.context, self.config)
            self.assertEqual(run.call_args.kwargs["timeout"], 0.25)
            self.assertNotIn("ANTIGRAVITY_AUTO_TITLE_PARENT_DEADLINE_MS", run.call_args.kwargs["env"])

    def test_exhausted_budget_skips_codex_and_rejects_late_success(self):
        for success in (True, False):
            def http_request(*args, success=success, **kwargs):
                clock.return_value += 3
                if not success:
                    raise TimeoutError
                response = mock.MagicMock()
                stream = response.__enter__.return_value
                stream.getheader.return_value = None
                stream.read.return_value = self.body
                return response

            with self.subTest(success=success), mock.patch("time.monotonic", return_value=100) as clock, \
                    mock.patch("urllib.request.urlopen", side_effect=http_request), \
                    mock.patch.object(gt, "find_codex", return_value="mock") as lookup, \
                    mock.patch("subprocess.run", side_effect=OSError) as run:
                self.assertEqual(gt.generate_title_decision(self.context, self.config)["action"], "rename")
                lookup.assert_not_called()
                run.assert_not_called()

    def test_codex_receives_only_the_fraction_left_after_lookup(self):
        def lookup(_binary):
            clock.return_value += 0.25
            return "mock"

        def request(*args, **kwargs):
            self.assertEqual(kwargs["timeout"], 3)
            clock.return_value += 2.5
            raise OSError

        def run(args, **kwargs):
            clock.return_value += kwargs["timeout"]
            output = Path(args[args.index("--output-last-message") + 1])
            output.write_text(self.reply, encoding="utf-8")
            return mock.Mock(returncode=0)

        with mock.patch("time.monotonic", return_value=100) as clock, \
                mock.patch("urllib.request.urlopen", side_effect=request), \
                mock.patch.object(gt, "find_codex", side_effect=lookup), \
                mock.patch("subprocess.run", side_effect=run) as cli:
            config = dict(self.config, fallback_heuristic=False)
            result = gt.generate_title_decision(self.context, config)
            self.assertEqual(cli.call_args.kwargs["timeout"], 0.25)
            self.assertEqual(result["title"], "Original")
            self.assertEqual(result["reason"], "No backend available")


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

            def getheader(self, name):
                return None

            def read(self, size):
                return json.dumps(payload).encode("utf-8")[:size]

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
