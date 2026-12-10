"""Published site layout: Web Bluetooth at the root, the AWS agent build under /aws/.

Both variants share ``static/app.js``, so a wrong script order silently serves the
wrong bike transport from the URL people bookmark.
"""

import tempfile
import unittest
from pathlib import Path

from web.build import build

API_URL = "https://example.execute-api.us-east-1.amazonaws.com"


class BuildLayoutTests(unittest.TestCase):
    def test_root_is_web_bluetooth_and_aws_is_nested(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "dist"
            build(out, API_URL)

            root = (out / "index.html").read_text(encoding="utf-8")
            self.assertIn('src="webbt.js', root)
            self.assertIn('src="app.js', root)
            self.assertNotIn("cloud.js", root)
            self.assertNotIn("config.js", root)

            aws = (out / "aws" / "index.html").read_text(encoding="utf-8")
            self.assertIn('src="cloud.js', aws)
            self.assertIn('src="config.js', aws)
            self.assertIn('src="app.js', aws)
            self.assertNotIn("webbt", aws)

            for name in ("app.js", "styles.css", "webbt.js", "webbt-protocol.js", "webbt-store.js"):
                self.assertTrue((out / name).is_file(), name)
            for name in ("app.js", "styles.css", "cloud.js", "config.js"):
                self.assertTrue((out / "aws" / name).is_file(), name)

            self.assertTrue((out / ".nojekyll").is_file())
            # The earlier layout nested the browser build one level down.
            self.assertFalse((out / "webbt").exists())
            self.assertIn(API_URL, (out / "aws" / "config.js").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
