#!/usr/bin/env python3
"""Headless one-shot runner for Windows Task Scheduler (`schtasks`) jobs (e.g., 08:00 Daily News / 03:00 AutoDream)."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from memory_engine import MemoryEngine
from openai_client import LocalOpenAIEngine
from persona_engine import PersonaEngine
from scheduler import TaskScheduler
from sessions_store import SessionsStore


def _find_agy() -> str:
    for name in ("agy.exe", "agy"):
        found = shutil.which(name)
        if found:
            return found
    return "agy"


def main() -> None:
    # Prevent `agy.exe` background auto-update helper child processes from flashing
    # visible console windows on Windows when triggered via schtasks (`run_job.py`).
    os.environ.setdefault("AGY_CLI_DISABLE_AUTO_UPDATE", "true")

    parser = argparse.ArgumentParser(description="Run a scheduled AGY WebUI job headlessly")
    parser.add_argument("task_id", nargs="?", default="daily_news_0800", help="Task ID from schedules.json")
    args = parser.parse_args()

    data_dir = HERE / "data"
    noop = lambda _t, _p: None
    sessions = SessionsStore(data_dir)
    mem = MemoryEngine(data_dir, _find_agy, noop, workspace_root=HERE.parent)
    personas = PersonaEngine(data_dir, _find_agy, mem, sessions, noop)
    mem.set_exclude_sessions_fn(personas.get_cat_session_ids)
    local_llm = LocalOpenAIEngine(data_dir, noop, memory_engine=mem, persona_engine=personas)
    mem.set_local_llm(local_llm)
    sched = TaskScheduler(data_dir, _find_agy, mem, noop, persona_engine=personas, local_llm=local_llm)
    res = sched.run_task_sync(args.task_id, trigger="schtasks")
    print(json.dumps(res, ensure_ascii=False, indent=2))
    if not res.get("ok"):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
