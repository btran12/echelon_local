"""Differential tests: the browser Web Bluetooth ports must match protocol.py
and storage.py byte for byte on the wire and field for field in history.

``web/webbt-protocol.js`` and ``web/webbt-store.js`` reimplement the Python
handshake and workout recorder for the browser build. A silent divergence would
be very hard to notice on a bike, so these tests drive both implementations
with the same inputs and compare the results.

Skipped when Node.js is not installed.
"""

from __future__ import annotations

import csv
import io
import json
import shutil
import subprocess
import tempfile
import unittest
from datetime import date, datetime, time, timedelta
from pathlib import Path

from protocol import (
    activation_command,
    decode_telemetry,
    init_frames,
    poll_command,
    response_for_challenge,
)
from storage import WorkoutRecorder, WorkoutStore

RUNNER = Path(__file__).resolve().parents[1] / "web" / "webbt-selftest.js"

CSV_COLUMNS = [
    "date", "started_at", "ended_at", "duration_seconds", "distance_km",
    "avg_cadence", "max_cadence", "avg_speed", "max_speed",
    "avg_resistance", "max_resistance", "sample_count", "source",
]


def run_js(payload: dict) -> dict:
    node = shutil.which("node")
    if not node:
        raise unittest.SkipTest("Node.js is required for the Web Bluetooth parity tests")
    proc = subprocess.run(
        [node, str(RUNNER)],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=180,
    )
    if proc.returncode != 0:
        raise AssertionError(f"node harness failed:\n{proc.stderr}\n{proc.stdout}")
    return json.loads(proc.stdout)


def to_hex(frame: bytes) -> str:
    return frame.hex(" ").upper()


def local_ms(day: date, at: time = time(7, 0)) -> int:
    return int(datetime.combine(day, at).astimezone().timestamp() * 1000)


def csv_cells(rows: list[dict]) -> list[list[object]]:
    return [
        [coerce_cell("" if row.get(column) is None else str(row[column])) for column in CSV_COLUMNS]
        for row in rows
    ]


def coerce_cell(cell: str) -> object:
    """Compare cell values, not float formatting (Python writes 30.0, JS 30)."""
    try:
        return float(cell)
    except ValueError:
        return cell


def parse_csv(text: str) -> list[list[object]]:
    return [[coerce_cell(cell) for cell in row] for row in csv.reader(io.StringIO(text))]


class ProtocolParityTests(unittest.TestCase):
    def test_frames_and_decoding_match_python(self):
        challenges = [
            "F0 E0 12 34 56 78 90 AB",
            "F0 E0 00 00 00 05 07 00",
            "F0 E0 99 11 22 33 44 55",
            # invalid cases must fail in both implementations
            "F0 E0",
            "00 00 00 00 00 00 00 00",
            "F0 E0 12 34 56 78 00 AB",
            "F0 E0 AB 34 56 78 90 12",
        ]
        frames = [
            "F0 D2 00 0A 00",
            "00 00 00 00 3C 00 00 00 64 00 50 00 00",
            "00 00 00 00 00 00 00 00 07 00 00 00 00",
            "F0 D2 00",
            "F0 D2 00 0A 00 00",
        ]
        polls = [0, 1, 2, 254, 255, 256]

        result = run_js({
            "op": "protocol",
            "challenges": challenges,
            "frames": frames,
            "polls": polls,
        })

        self.assertEqual(result["init"], [to_hex(frame) for frame in init_frames()])
        self.assertEqual(result["activation"], to_hex(activation_command()))
        self.assertEqual(result["polls"], [to_hex(poll_command(counter)) for counter in polls])

        for challenge, actual in zip(challenges, result["responses"]):
            raw = bytes.fromhex(challenge)
            try:
                expected = {"ok": True, "hex": to_hex(response_for_challenge(raw))}
            except ValueError as exc:
                expected = {"ok": False, "error": str(exc)}
            self.assertEqual(expected, actual, f"challenge {challenge}")

        for frame, actual in zip(frames, result["decode"]):
            self.assertEqual(decode_telemetry(bytes.fromhex(frame)), actual, f"frame {frame}")


class RecorderParityTests(unittest.TestCase):
    BASE = datetime(2024, 5, 1, 7, 0, 0).astimezone()

    STEPS = [
        (0.0, {"cadence_rpm": 0, "resistance": 10, "distance_km": 0.5, "elapsed_seconds": 60}),
        (1.0, {"cadence_rpm": 80, "resistance": 10, "distance_km": 0.5, "elapsed_seconds": 61}),
        (6.0, {"cadence_rpm": 82, "resistance": 12, "distance_km": 0.6, "elapsed_seconds": 66}),
        (12.0, {"cadence_rpm": 84, "resistance": 14, "distance_km": 0.7, "elapsed_seconds": 72}),
        (31.0, {"cadence_rpm": 84, "resistance": 14, "distance_km": 0.7, "elapsed_seconds": 91}),
        (32.0, {"cadence_rpm": 84, "resistance": 14, "distance_km": 0.7, "elapsed_seconds": 92}),
    ]

    def python_run(self, path: Path, start: bool = True) -> dict:
        store = WorkoutStore(path)
        clock = [0.0]
        recorder = WorkoutRecorder(
            store,
            now=lambda: self.BASE + timedelta(seconds=clock[0]),
            clock=lambda: clock[0],
        )
        # Recording is started explicitly: telemetry alone never begins a session.
        if start:
            recorder.start(source="manual")
        events = []
        for at, metrics in self.STEPS:
            clock[0] = at
            outcome = recorder.handle(metrics)
            if outcome:
                events.append({"at": at, "outcome": outcome})
        summary = recorder.stop()
        result = {
            "summary": summary,
            "events": events,
            "workouts": store.list_workouts(100, 0)["workouts"],
            "stats": store.stats(30),
            "csv": store.export_rows(),
        }
        store.close()
        return result

    def test_recording_matches_python(self):
        with tempfile.TemporaryDirectory() as tmp:
            expected = self.python_run(Path(tmp) / "parity.db")

        actual = run_js({
            "op": "record",
            "base_ms": int(self.BASE.timestamp() * 1000),
            "start": "manual",
            "steps": [{"at": at, "metrics": metrics} for at, metrics in self.STEPS],
        })

        self.assertEqual(expected["summary"], actual["summary"])
        self.assertEqual(expected["events"], actual["events"])
        self.assertEqual(expected["workouts"], actual["workouts"])

        expected_stats = dict(expected["stats"])
        actual_stats = dict(actual["stats"])
        expected_stats.pop("generated_at", None)
        actual_stats.pop("generated_at", None)
        self.assertEqual(expected_stats, actual_stats)

        expected_csv = csv_cells(expected["csv"])
        actual_csv = parse_csv(actual["csv"])
        self.assertEqual(actual_csv[0], CSV_COLUMNS)
        self.assertEqual(actual_csv[1:], expected_csv)

    def test_telemetry_alone_never_starts_a_session(self):
        """Both recorders must ignore telemetry until something calls start()."""
        with tempfile.TemporaryDirectory() as tmp:
            expected = self.python_run(Path(tmp) / "parity.db", start=False)

        actual = run_js({
            "op": "record",
            "base_ms": int(self.BASE.timestamp() * 1000),
            "steps": [{"at": at, "metrics": metrics} for at, metrics in self.STEPS],
        })
        self.assertIsNone(expected["summary"])
        self.assertIsNone(actual["summary"])
        self.assertEqual(expected["events"], actual["events"])
        self.assertEqual([], expected["workouts"])
        self.assertEqual(expected["workouts"], actual["workouts"])

    def test_short_session_is_discarded(self):
        steps = [
            (0.0, {"cadence_rpm": 70, "resistance": 5, "distance_km": 0.1, "elapsed_seconds": 10}),
            (1.0, {"cadence_rpm": 70, "resistance": 5, "distance_km": 0.1, "elapsed_seconds": 11}),
        ]
        actual = run_js({
            "op": "record",
            "base_ms": int(self.BASE.timestamp() * 1000),
            "start": "manual",
            "steps": [{"at": at, "metrics": metrics} for at, metrics in steps],
        })
        self.assertIsNone(actual["summary"])
        self.assertEqual([], actual["workouts"])


class StoreParityTests(unittest.TestCase):
    def build_fixtures(self) -> list[dict]:
        today = date.today()
        rows = [
            (today, time(7, 0), dict(duration_seconds=1800, distance_km=12.3, avg_cadence=81.2,
                                     max_cadence=95, avg_speed=30.4, max_speed=35.6,
                                     avg_resistance=12.5, max_resistance=18, sample_count=360)),
            (today - timedelta(days=1), time(18, 30), dict(duration_seconds=900, distance_km=5.5,
                                                          avg_cadence=74.6, max_cadence=88,
                                                          avg_speed=27.9, max_speed=33.1,
                                                          avg_resistance=9.4, max_resistance=14,
                                                          sample_count=180)),
            (today - timedelta(days=3), time(6, 15), dict(duration_seconds=2700, distance_km=20.1,
                                                         avg_cadence=79.3, max_cadence=101,
                                                         avg_speed=29.7, max_speed=37.9,
                                                         avg_resistance=14.8, max_resistance=20,
                                                         sample_count=540)),
        ]
        return [
            {
                "started_ms": local_ms(day, at),
                "started_at": datetime.combine(day, at).astimezone().isoformat(timespec="seconds"),
                "date": day.isoformat(),
                "fields": fields,
            }
            for day, at, fields in rows
        ]

    def test_stats_list_and_export_match_python(self):
        fixtures = self.build_fixtures()

        with tempfile.TemporaryDirectory() as tmp:
            store = WorkoutStore(Path(tmp) / "parity.db")
            for fixture in fixtures:
                started = datetime.fromisoformat(fixture["started_at"])
                workout_id = store.create_workout(started, source="auto")
                store.update_workout(workout_id, fixture["fields"])
                store.append_samples(workout_id, [
                    {"t": 5, "cadence": 80, "speed": 30.0, "resistance": 12, "distance": 1.0},
                    {"t": 10, "cadence": 82, "speed": 30.8, "resistance": 13, "distance": 1.4},
                ])
            expected_stats = store.stats(30)
            expected_list = store.list_workouts(500, 0)
            expected_csv = store.export_rows()
            store.close()

        actual = run_js({
            "op": "fixtures",
            "days": 30,
            "workouts": [
                {
                    "started_ms": fixture["started_ms"],
                    "fields": fixture["fields"],
                    "samples": [
                        {"t": 5, "cadence": 80, "speed": 30.0, "resistance": 12, "distance": 1.0},
                        {"t": 10, "cadence": 82, "speed": 30.8, "resistance": 13, "distance": 1.4},
                    ],
                }
                for fixture in fixtures
            ],
        })

        expected_stats = dict(expected_stats)
        actual_stats = dict(actual["stats"])
        expected_stats.pop("generated_at", None)
        actual_stats.pop("generated_at", None)
        self.assertEqual(expected_stats, actual_stats)
        self.assertEqual(expected_list, actual["list"])
        actual_csv = parse_csv(actual["csv"])
        self.assertEqual(actual_csv[0], CSV_COLUMNS)
        self.assertEqual(actual_csv[1:], csv_cells(expected_csv))


if __name__ == "__main__":
    unittest.main()
