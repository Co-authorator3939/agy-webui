"""Run from the project root: python -B tests/bench_history.py"""
import json
from pathlib import Path
import sys
import tempfile
import time
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.providers import sessions_index as idx


def row(t, p):
    return (json.dumps(dict(timestamp="2026-12-22T00:00:00Z", type=t, payload=p))+"\n").encode()


def write_history(f):
    filler = row("response_item",dict(type="reasoning",encrypted_content="a"*1048576))
    with f.open("wb") as h:
        for i in range(300):
            for role in ["user","assistant"]:
                h.write(row("response_item",dict(type="message",role=role,content=[dict(
                    type="input_text" if role=="user" else "output_text",text=str(i))])))
            h.write(filler)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as d:
        f = Path(d)/"synthetic.jsonl"
        write_history(f)
        print(f.stat().st_size, "bytes")
        with patch.object(idx, "_find_codex_rollout", return_value=f):
            for _ in range(3):
                t = time.perf_counter()
                m, s = idx.read_codex_history("synthetic",36)
                print(len(m), "messages", round((time.perf_counter()-t)*1000), "ms")
                assert [x["text"] for x in m] == [str(i) for i in range(282,300) for _ in range(2)]
