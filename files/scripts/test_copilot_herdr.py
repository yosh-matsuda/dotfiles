import json
import os
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch


SCRIPTS = Path(__file__).parent
token = runpy.run_path(str(SCRIPTS / "copilot-cycle-aic.py"))["token"]
activity = runpy.run_path(str(SCRIPTS / "copilot-session-activity.py"))


class CycleTokenTest(unittest.TestCase):
    def read_token(self, config, **env):
        with tempfile.TemporaryDirectory() as home:
            (Path(home) / "config.json").write_text("// CLI configuration\n" + json.dumps(config), encoding="utf-8")
            with patch.dict(os.environ, {"COPILOT_HOME": home, **env}, clear=True):
                return token()

    def test_selects_current_login_and_prefers_current_record(self):
        config = {
            "authTokens": {
                "https://github.com:first": {"token": "other account"},
                "https://github.com:second": {"token": "current"},
            },
            "copilotTokens": {"https://github.com:SECOND": "old"},
            "lastLoggedInUser": {"host": "https://github.com", "login": "Second"},
        }
        self.assertEqual(self.read_token(config), "current")
        self.assertEqual(self.read_token(config, COPILOT_GITHUB_TOKEN="explicit", GH_TOKEN="gh"), "explicit")
        del config["authTokens"]["https://github.com:second"]
        self.assertEqual(self.read_token(config), "old")

    def test_legacy_config_without_an_active_login_must_be_unambiguous(self):
        legacy = {"https://github.com:first": "old"}
        self.assertEqual(self.read_token({"copilotTokens": legacy}), "old")
        legacy["https://github.com:second"] = "other"
        with self.assertRaisesRegex(SystemExit, "no saved token"):
            self.read_token({"copilotTokens": legacy})

    def test_invalid_login_configuration_reports_an_error(self):
        with self.assertRaisesRegex(SystemExit, "login configuration"):
            self.read_token({"lastLoggedInUser": "invalid"})

    def test_never_uses_another_account_or_host(self):
        for host in ("https://github.com", "https://example.ghe.com"):
            with self.subTest(host=host), self.assertRaises(SystemExit):
                self.read_token({
                    "lastLoggedInUser": {"host": host, "login": "missing"},
                    "authTokens": {"https://github.com:other": {"token": "other"}},
                })


class SessionActivityTest(unittest.TestCase):
    def setUp(self):
        self.state = activity["empty_state"]()

    def event(self, kind, data, **envelope):
        activity["apply"](self.state, {"type": kind, "data": data, **envelope})

    def test_child_tools_do_not_appear_as_main_tools_or_hide_agent_completion(self):
        self.event("tool.execution_start", {"toolName": "task", "toolCallId": "parent",
                                           "arguments": {"mode": "background"}})
        self.event("tool.execution_complete", {"toolCallId": "parent"})
        self.event("tool.execution_start", {"toolName": "view", "toolCallId": "child"}, agentId="agent")
        self.assertEqual(self.state["tools"], {})
        self.assertEqual(self.state["agents"], ["parent"])
        self.event("subagent.completed", {"toolCallId": "parent"}, agentId="agent")
        self.assertEqual(self.state["agents"], [])

    def test_user_backgrounded_shell_count_lasts_until_completion(self):
        for shell, detach in (("42", False), ("43", True)):
            self.event("tool.execution_start", {"toolName": "bash", "toolCallId": shell, "arguments": {"detach": detach}})
            self.event("tool.execution_complete", {"toolCallId": shell, "result": {
                "content": f"<command with shellId: {shell} moved to background by the user. You will be automatically notified when it completes.>"
            }})
        self.assertEqual(self.state["shells"], ["42"])
        self.event("system.notification", {"kind": {"type": "shell_completed", "shellId": "42"}})
        self.assertEqual(self.state["shells"], [])


if __name__ == "__main__":
    unittest.main()
