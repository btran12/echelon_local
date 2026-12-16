"""Echelon Rush game-engine checks (static/game-engine.js).

Runs tests/game_checks.js, which exercises the pure rules behind the Game page:
cadence-driven speed, lane steering, core combos, barrier hits and lives,
Surge charge/shield/score, fair spawn rows, timer expiry and determinism.

Skipped when Node.js is not installed.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().parent / "game_checks.js"


class GameEngineTests(unittest.TestCase):
    def test_rules_and_simulation_invariants(self):
        node = shutil.which("node")
        if not node:
            raise unittest.SkipTest("Node.js is required for the game engine checks")

        proc = subprocess.run(
            [node, str(RUNNER)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=120,
        )
        self.assertTrue(proc.stdout, f"no output from the game checks\n{proc.stderr}")
        result = json.loads(proc.stdout)
        failed = [check for check in result.get("checks", []) if not check.get("ok")]
        self.assertTrue(result.get("ok"), json.dumps(failed[:8], indent=2))


if __name__ == "__main__":
    unittest.main()
