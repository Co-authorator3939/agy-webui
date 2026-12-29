"""Normalize one model call at a time. Missing counters stay unknown."""
from __future__ import annotations


def count(value):
    return value if type(value) is int and value >= 0 else None


def sample(used, limit=None, inputs=None, cached=None, output=None):
    inputs, cached = count(inputs), count(cached)
    if inputs is None or (cached is not None and cached > inputs):
        cached = None
    return dict(ctxUsed=count(used), ctxMax=count(limit) or None,
                inputTokens=inputs, cachedTokens=cached, outputTokens=count(output),
                cacheHitPct=round(100 * cached / inputs, 1) if inputs and cached is not None else None)


def codex_usage(info):
    if not isinstance(info, dict):
        return {}
    last = info.get("last") or info.get("last_token_usage")
    if not isinstance(last, dict):
        return {}
    return sample(last.get("totalTokens", last.get("total_tokens")),
                  info.get("modelContextWindow", info.get("model_context_window")),
                  last.get("inputTokens", last.get("input_tokens")),
                  last.get("cachedInputTokens", last.get("cached_input_tokens")),
                  last.get("outputTokens", last.get("output_tokens")))


def agy_usage(record):
    fresh, cached = count(record.get("input_tokens")), count(record.get("cache_read_tokens"))
    if fresh is None:
        return {}
    inputs = fresh + (cached or 0)
    output = count(record.get("output_tokens"))
    return sample(inputs + (output or 0), record.get("model_context_window"), inputs, cached, output)


def strata_usage(usage):
    if not isinstance(usage, dict):
        return {}
    details = usage.get("prompt_tokens_details")
    cached = details.get("cached_tokens") if isinstance(details, dict) else None
    return sample(usage.get("total_tokens"), None, usage.get("prompt_tokens"),
                  cached, usage.get("completion_tokens"))
