"""Headless check of the Web Bluetooth transport (web/webbt.js).

Runs web/webbt-integration.js, which loads the transport with a fake GATT
peripheral and drives the dashboard's scan → connect → notify path, asserting
the QZ handshake, telemetry decoding, the fetch shim and the WebSocket shim.

Skipped when Node.js is not installed.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().parents[1] / "web" / "webbt-integration.js"


class WebBluetoothTransportTests(unittest.TestCase):
    def test_transport_performs_the_qz_handshake(self):
        node = shutil.which("node")
        if not node:
            raise unittest.SkipTest("Node.js is required for the Web Bluetooth transport test")

        proc = subprocess.run(
            [node, str(RUNNER)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=180,
        )
        self.assertTrue(proc.stdout, f"no output from the harness\n{proc.stderr}")
        result = json.loads(proc.stdout)
        self.assertTrue(result.get("ok"), json.dumps(result, indent=2))


if __name__ == "__main__":
    unittest.main()
