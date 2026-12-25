"""canary.py 判红规则与雷达的单测（不起 CLI）：python -I scripts/cli-canary/test_canary.py"""
import os, sys, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.dont_write_bytecode = True
import canary


def base(**over):
    fp = {
        "channel": {"kind": "hooks", "statuses": ["-", "running", "completed"]},
        "request": {"main": {"bodyKeys": ["model"], "contextHeadings": ["A"], "contextTags": ["x"], "path": "/v1", "tools": ["Bash", "NoSuchToolXyz"]},
                    "other": []},
        "transcript": {"assistant": {"blocks": ["text"], "keys": ["message", "noSuchFieldXyz"]}, "noSuchRecordXyz": {"keys": ["type"]}},
        "parsed": {"blockKinds": ["assistant:text", "assistant:tool_use"], "toolNames": ["Bash"]},
    }
    for path, v in over.items():
        node, keys = fp, path.split("__")
        for k in keys[:-1]:
            node = node[k]
        if v is None:
            del node[keys[-1]]
        else:
            node[keys[-1]] = v
    return fp


def red(new):
    return [c for hit, c in canary.diff(base(), new) if hit]


def minor(new):
    return [c for hit, c in canary.diff(base(), new) if not hit]


class DiffTest(unittest.TestCase):
    def test_changes_mesa_does_not_use_are_recorded_only(self):
        for new in (
            base(request__main__contextHeadings=["B"]),
            base(request__main__contextTags=[]),
            base(request__main__tools=["Bash", "NoSuchToolXyz", "Another"]),
            base(request__main__tools=["Bash"]),
            base(transcript__noSuchRecordXyz=None),
            base(transcript__brandNew={"keys": ["type"]}),
            base(transcript__assistant={"blocks": ["text"], "keys": ["message", "extra"]}),
            base(parsed__blockKinds=["assistant:text", "assistant:tool_use", "assistant:tool_result"]),
        ):
            self.assertEqual(red(new), [])
            self.assertTrue(minor(new))

    def test_changes_mesa_depends_on_are_red(self):
        for new in (
            base(request__main__tools=["NoSuchToolXyz"]),
            base(request__main__bodyKeys=["model", "new_field"]),
            base(request__main__path="/v2"),
            base(request__other=["/v1 tools=False"]),
            base(channel__kind="osc"),
            base(channel=None),
            base(channel={"kind": None, "statuses": []}),
            base(channel__statuses=["-", "running"]),
            base(transcript__assistant={"blocks": ["text"], "keys": ["noSuchFieldXyz"]}),
            base(transcript__assistant={"blocks": ["text", "new_block"], "keys": ["message", "noSuchFieldXyz"]}),
            base(transcript__brandNew={"blocks": ["text"], "keys": ["type"]}),
            base(transcript=None),
            base(parsed__blockKinds=["assistant:text"]),
        ):
            self.assertTrue(red(new), new)

    def test_running_flicker_is_no_change(self):
        self.assertEqual(canary.diff(base(), base(channel__statuses=["-", "completed"])), [])

    def test_tool_groups_are_expanded(self):
        flat = {"tools": [{"type": "function", "name": "request_user_input"}]}
        grouped = {"tools": [{"type": "namespace", "name": "message_user", "tools": flat["tools"]}]}
        self.assertEqual(canary.tool_names(grouped), canary.tool_names(flat))

    def test_names_inside_mesa_identifiers_count(self):
        self.assertTrue(canary.mesa_mentions("request_user_input"))
        self.assertFalse(canary.mesa_mentions("NoSuchToolXyz"))


class RadarTest(unittest.TestCase):
    def test_native_mode_just_ran_is_not_reported_gone(self):
        def gone(proven):
            return "没探到" in "\n".join(canary.upstream_report({"cursor": ({}, [])}, False, proven)[0])

        self.assertTrue(gone(set()))
        self.assertFalse(gone({"cursor"}))


class RequestTest(unittest.TestCase):
    def test_forced_title_request_is_not_the_main_one(self):
        def req(t, tool, **extra):
            return {"t": t, "path": "/v1", "headers": {}, "body": {
                "tools": [{"type": "function", "function": {"name": tool}}],
                "messages": [{"role": "user", "content": "TRIGGER_TOOL 跑一下"}], **extra}}
        title = req(1, "session_title", tool_choice={"type": "function", "function": {"name": "session_title"}})
        fp = canary.request_fingerprint([title, req(2, "Bash", tool_choice="auto")])
        self.assertEqual(fp["main"]["tools"], ["Bash"])
        self.assertEqual(fp["other"], ["/v1 tools=True"])


class NativeApprovalTest(unittest.TestCase):
    def test_who_must_ask(self):
        asked = {"done": True, "approvalKind": "execute", "approvalReplyable": True}
        quiet = {"done": True, "approvalKind": None}
        for agent in ("kimi", "claude-code"):
            self.assertTrue(canary.native_approval_ok(agent, asked))
            self.assertFalse(canary.native_approval_ok(agent, quiet))
            self.assertFalse(canary.native_approval_ok(agent, {**asked, "approvalReplyable": False}))
        self.assertTrue(canary.native_approval_ok("opencode", quiet))
        self.assertFalse(canary.native_approval_ok("opencode", asked))
        self.assertFalse(canary.native_approval_ok("opencode", {**quiet, "done": False}))


if __name__ == "__main__":
    unittest.main()
