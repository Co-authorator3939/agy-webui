import unittest
from unittest.mock import patch

from app.providers import sessions_index as idx
from app.providers.turn_timing import reply_sample, summarize


class HistoryTiming(unittest.TestCase):
    def test_overlapping_events(self):
        def span(name, a, b):
            return dict(item=dict(type=name), started_at_ms=a, completed_at_ms=b)

        items = [span("CommandExecution", 150, 350), span("CommandExecution", 200, 400),
                 span("Reasoning", 300, 500), span("AgentMessage", 450, 550),
                 span("AgentMessage", 900, 1300), span("Extension", 600, 900)]
        result = summarize(100, items, dict(duration_ms=1000, time_to_first_token_ms=100))
        self.assertEqual(result["buckets"], dict(startup=100, tool=200, thought=100, output=250, prep=350))

    def test_final_rate_requires_matching_usage(self):
        info = dict(last=dict(outputTokens=413,reasoningOutputTokens=7))
        self.assertIsNone(reply_sample(info,8142))
        info["lastUsageIncludesReasoning"] = True
        self.assertEqual(reply_sample(info,8142),dict(tokens=406,ms=8142))
        info["lastUsageIncludesReasoning"] = False
        self.assertEqual(reply_sample(info,8142)["tokens"],413)
        self.assertIsNone(reply_sample(info,0))
        self.assertIsNone(reply_sample(info,83))
        self.assertIsNone(reply_sample({},8142))
        info["last"]["reasoningOutputTokens"] = 777
        self.assertIsNone(reply_sample(info,8142))

    def test_partial_events(self):
        self.assertIsNone(summarize(1, [], {}))
        self.assertNotIn("buckets", summarize(1, [dict(item=None)], dict(duration_ms=1654)))

    def test_separate_turns(self):
        events = []

        def emit(sec, kind, typ="event_msg", **fields):
            events.append(dict(type=typ, timestamp=f"2026-12-26T12:46:{sec:02d}Z",
                               payload=dict(type=kind, **fields), _ref=f"{len(events)}.abc", _end=42))

        emit(10, "task_started", turn_id="one")
        emit(11, "message", "response_item", role="user", content="[系統狀態] 時間: 普通文字")
        emit(12, "function_call", "response_item", call_id="abc")
        emit(15, "function_call_output", "response_item", call_id="abc")
        emit(16, "message", "response_item", role="assistant", content="end")
        emit(17, "task_complete", turn_id="one", duration_ms=7000)
        emit(20, "task_started", turn_id="two")
        emit(22, "agent_message", message="second")
        emit(23, "task_complete", turn_id="one", duration_ms=3000)
        with patch.object(idx, "_find_codex_rollout", return_value="file"), patch.object(
                idx, "_recent_records", return_value=(events, "")):
            (user, first, second), _ = idx.read_codex_history("fake")
        self.assertEqual(user["text"], "[系統狀態] 時間: 普通文字")
        self.assertEqual(first["createdAt"], events[0]["timestamp"])
        tool = first["tools"][0]
        self.assertEqual(tool["_tEnd"] - tool["_t0"], 3000)
        self.assertEqual(first["turnStats"]["totalMs"], 7000)
        self.assertNotIn("turnStats", second)
