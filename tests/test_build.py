"""Published site layout: Web Bluetooth at the root, the AWS agent build under /aws/.

Both variants share ``static/app.js``, so a wrong script order silently serves the
wrong bike transport from the URL people bookmark.
"""

import json
import tempfile
import unittest
from pathlib import Path

from web.build import build

API_URL = "https://example.execute-api.us-east-1.amazonaws.com"
ICONS = ("icon-192.png", "icon-512.png", "icon-maskable-512.png", "apple-touch-icon.png")


class BuildLayoutTests(unittest.TestCase):
    def test_root_is_web_bluetooth_and_aws_is_nested(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "dist"
            build(out, API_URL)

            root = (out / "index.html").read_text(encoding="utf-8")
            self.assertIn('src="webbt.js', root)
            self.assertIn('src="trainer.js', root)
            self.assertIn('src="app.js', root)
            self.assertIn('src="game-engine.js', root)
            self.assertIn('type="module" src="game.js', root)
            self.assertNotIn("/static/", root)
            self.assertNotIn("cloud.js", root)
            self.assertNotIn("config.js", root)

            aws = (out / "aws" / "index.html").read_text(encoding="utf-8")
            self.assertIn('src="cloud.js', aws)
            self.assertIn('src="config.js', aws)
            self.assertIn('src="trainer.js', aws)
            self.assertIn('src="app.js', aws)
            self.assertIn('src="game-engine.js', aws)
            self.assertIn('type="module" src="game.js', aws)
            self.assertNotIn("/static/", aws)
            self.assertNotIn("webbt", aws)

            game_assets = (
                "app.js", "trainer.js", "styles.css", "game-engine.js",
                "game-world.js", "game.js", "vendor/three.module.min.js",
            )
            for name in (*game_assets, "webbt.js", "webbt-protocol.js", "webbt-store.js"):
                self.assertTrue((out / name).is_file(), name)
            for name in (*game_assets, "cloud.js", "config.js"):
                self.assertTrue((out / "aws" / name).is_file(), name)

            # Module imports are versioned in the built output so the 3D layer
            # and its vendored Three.js can never drift from the page shell.
            for root_dir in (out, out / "aws"):
                game = (root_dir / "game.js").read_text(encoding="utf-8")
                world = (root_dir / "game-world.js").read_text(encoding="utf-8")
                self.assertRegex(game, r"'\./game-world\.js\?v=[0-9a-f]{10}'")
                self.assertRegex(world, r"'\./vendor/three\.module\.min\.js\?v=[0-9a-f]{10}'")

            self.assertTrue((out / ".nojekyll").is_file())
            # The earlier layout nested the browser build one level down.
            self.assertFalse((out / "webbt").exists())
            self.assertIn(API_URL, (out / "aws" / "config.js").read_text(encoding="utf-8"))

    def test_service_worker_shell_includes_the_game(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "dist"
            build(out, API_URL)
            sw = (out / "sw.js").read_text(encoding="utf-8")
            for name in ("game-engine.js", "game-world.js", "game.js", "vendor/three.module.min.js"):
                self.assertIn(f"'{name}'", sw)
            self.assertIn("echelon-shell-v2", sw)

    def test_both_variants_are_installable(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "dist"
            build(out, API_URL)

            for root in (out, out / "aws"):
                index = (root / "index.html").read_text(encoding="utf-8")
                self.assertIn('rel="manifest"', index)
                self.assertIn('src="pwa.js', index)
                self.assertIn('rel="apple-touch-icon"', index)
                for name in ("manifest.webmanifest", "sw.js", "pwa.js"):
                    self.assertTrue((root / name).is_file(), f"{root.name}/{name}")
                for icon in ICONS:
                    self.assertTrue((root / "icons" / icon).is_file(), f"{root.name}/icons/{icon}")

            manifest = json.loads((out / "manifest.webmanifest").read_text(encoding="utf-8"))
            self.assertEqual(manifest["start_url"], ".")
            self.assertEqual(manifest["scope"], ".")
            self.assertEqual(manifest["display"], "standalone")
            sizes = {(icon["sizes"], icon.get("purpose")) for icon in manifest["icons"]}
            self.assertIn(("192x192", "any"), sizes)
            self.assertIn(("512x512", "any"), sizes)
            self.assertIn(("512x512", "maskable"), sizes)


if __name__ == "__main__":
    unittest.main()
