"""Workout-trainer plan engine checks (static/trainer.js).

Runs tests/trainer_checks.js, which builds every goal × duration plan and
asserts the invariants the UI and the voice cues rely on: exact duration,
warm-up/cool-down framing, alternating work/rest, rideable targets, resolved
block boundaries and an ordered cue list.

Skipped when Node.js is not installed.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().parent / "trainer_checks.js"


class TrainerPlanTests(unittest.TestCase):
    def test_every_plan_is_well_formed(self):
        node = shutil.which("node")
        if not node:
            raise unittest.SkipTest("Node.js is required for the trainer plan checks")

        proc = subprocess.run(
            [node, str(RUNNER)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=120,
        )
        self.assertTrue(proc.stdout, f"no output from the trainer checks\n{proc.stderr}")
        result = json.loads(proc.stdout)
        failed = [check for check in result.get("checks", []) if not check.get("ok")]
        self.assertTrue(result.get("ok"), json.dumps(failed[:8], indent=2))


if __name__ == "__main__":
    unittest.main()
