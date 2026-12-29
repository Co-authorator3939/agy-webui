"""Reconstruct elapsed wall time from native Codex lifecycle events."""
from datetime import datetime


def epoch_ms(stamp):
    if not isinstance(stamp, str) or not stamp:
        return None
    try:
        return round(datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp() * 1000)
    except (ValueError, OSError, OverflowError):
        return None


def reply_sample(info, elapsed_ms):
    """Match only the final message to its own usage report, never the entire turn."""
    if not isinstance(info, dict) or type(elapsed_ms) is not int or elapsed_ms < 250:
        return None
    last = info.get("last") or info.get("last_token_usage")
    if not isinstance(last, dict):
        return None
    output = last.get("outputTokens", last.get("output_tokens"))
    reasoning = last.get("reasoningOutputTokens", last.get("reasoning_output_tokens"))
    included = info.get("lastUsageIncludesReasoning", info.get("last_usage_includes_reasoning"))
    if type(output) is not int or type(reasoning) is not int or not 0 <= reasoning <= output:
        return None
    if reasoning and type(included) is not bool:
        return None
    visible = output - reasoning if included else output
    if visible > 0:
        return dict(tokens=visible, ms=elapsed_ms)


def summarize(start, items, completion):
    total = completion.get("duration_ms")
    if type(total) is not int or not 0 < total < 2**53:
        return None
    result = dict(totalMs=total, reconstructed=True)
    if start is None:
        return result
    phases = ("startup", "tool", "thought", "output")
    mapping = {"Reasoning": "thought", "AgentMessage": "output",
               "CommandExecution": "tool", "McpToolCall": "tool", "ImageView": "tool",
               "ImageGeneration": "tool", "FileChange": "tool", "WebSearch": "tool"}
    edges = []
    for payload in items:
        item = payload.get("item")
        kind = str(item.get("type")) if isinstance(item, dict) else ""
        phase = mapping.get(kind)
        a, b = payload.get("started_at_ms"), payload.get("completed_at_ms")
        if phase and type(a) is int and type(b) is int:
            a, b = max(0, a - start), min(total, b - start)
            if a < b:
                edges.extend([(a, phase, 1), (b, phase, -1)])
    if not edges:
        return result
    first = completion.get("time_to_first_token_ms")
    if type(first) is int and 0 < first <= total:
        edges.extend([(0, "startup", 1), (first, "startup", -1)])
    # Concurrent events share wall time. Count each interval once in priority order.
    active = dict.fromkeys(phases, 0)
    buckets = dict.fromkeys((*phases, "prep"), 0)
    previous = 0
    for at, phase, delta in sorted(edges):
        current = next((p for p in phases if active[p]), "prep")
        buckets[current] += at - previous
        active[phase] += delta
        previous = at
    buckets["prep"] += total - previous
    result["buckets"] = buckets
    return result
