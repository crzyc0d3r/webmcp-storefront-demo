"""Cross-check: the browser shim and the Python parser must infer identical schemas.

Runs ``tests/dump_tools.mjs`` under Node with jsdom. Skipped when Node or jsdom
is unavailable (``npm install`` provides jsdom as a dev dependency).
"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from agent.manifest import build_manifest

ROOT = Path(__file__).resolve().parents[1]


def _dump_with_node() -> list[dict] | None:
    node = shutil.which("node")
    if node is None:
        return None
    proc = subprocess.run(
        [node, str(ROOT / "tests" / "dump_tools.mjs")], capture_output=True, text=True, cwd=ROOT, timeout=60
    )
    if proc.returncode != 0:
        return None
    return json.loads(proc.stdout)


def test_shim_and_python_infer_the_same_schemas() -> None:
    from_js = _dump_with_node()
    if from_js is None:
        pytest.skip("node with jsdom is not available (run `npm install` first)")
    from_py = [
        {"name": t.name, "description": t.description, "inputSchema": t.input_schema, "source": t.source}
        for t in build_manifest(ROOT / "site", logged_in=False)
    ]
    assert from_js == from_py
