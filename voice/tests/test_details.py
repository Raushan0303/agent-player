"""Offline checks for the loopback detail endpoint and review-link filtering."""

import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
with patch.dict(os.environ, VESPER_ENV_FILE=os.devnull):
    import server
    import sessions


class DetailTests(unittest.IsolatedAsyncioTestCase):
    async def test_missing_id_never_reaches_the_log_reader(self):
        with (
            patch.object(sessions, "all_sessions", AsyncMock(return_value=[{"id": "known"}])),
            patch.object(sessions, "details", AsyncMock()) as detail,
        ):
            for bad in ("missing", "..", "*", "path/known"):
                with self.assertRaises(HTTPException) as caught:
                    await server.details(bad)
                self.assertEqual(caught.exception.status_code, 404)
            detail.assert_not_awaited()

    async def test_older_known_task_can_be_opened(self):
        item = {"id": "old-task", "updatedAt": 1000}
        with (
            patch.object(sessions, "all_sessions", AsyncMock(return_value=[item])),
            patch.object(sessions, "details", AsyncMock(return_value={"task": "Demo"})),
        ):
            response = await server.details(item["id"])
            self.assertEqual(json.loads(response.body), {"task": "Demo"})
            self.assertEqual(response.headers["cache-control"], "no-store")

    async def test_task_fields_and_safe_links(self):
        http = MagicMock()
        response = http.get.return_value.__aenter__.return_value
        response.status = 200
        response.json = AsyncMock(return_value={
            "projectName": "doubt-platform", "status": "needs_you",
            "lastPrompt": "Make a preview", "stepList": [{"kind": "prompt", "t": 42}, {"kind": "say", "t": 60}],
            "brief": {"needs_you": {"ask": "Ship?", "options": ["go: ship it"]},
                      "review": "https://example.org/review"},
        })
        with (
            patch.object(sessions, "_transcript_tail", return_value=[
                "https://t.me https://web.whatsapp.com/ https://telegram.org./ https://example.org/demo",
            ]),
            patch.object(sessions, "_about", return_value="Student Q&A"),
        ):
            result = await sessions.details(http, "known")
        self.assertEqual(result["last_request_at"], 42)
        self.assertEqual(result["last_request"], "Make a preview")
        self.assertEqual(result["links"], ["https://example.org/demo", "https://example.org/review"])
        self.assertEqual(result["options"], ["go: ship it"])


if __name__ == "__main__":
    unittest.main()
