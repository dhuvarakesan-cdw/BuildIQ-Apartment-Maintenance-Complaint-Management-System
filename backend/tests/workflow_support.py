"""Share the seeded workflow client and successful transition helpers."""

from dataclasses import dataclass
from pathlib import Path
from unittest import TestCase

from fastapi import FastAPI
from httpx import AsyncClient, Response

from api.db import Database

COMPLAINTS = "/api/v1/complaints"
SUBMITTED_AT = 1_800_000_000
RESPONSE_WINDOW = 60
_CHECK = TestCase()


@dataclass
class WorkflowAPI:
    """Keep scoped sessions, storage, and the controlled clock together."""

    app: FastAPI
    client: AsyncClient
    database: Database
    auth: dict[str, dict[str, str]]
    path: str
    root: Path
    now: int

    async def action(
        self, actor: str, command: str, revision: int, **data,
    ) -> Response:
        """Submit a scoped JSON command at the supplied revision."""
        return await self.client.post(
            f"{self.path}/actions/{command}", headers=self.auth[actor],
            json={"expected_revision": revision, **data},
        )

    async def get(self, actor: str, path: str | None = None) -> Response:
        """Read a resource as the selected actor."""
        return await self.client.get(
            path or self.path, headers=self.auth[actor],
        )


async def succeeds(
    api: WorkflowAPI, actor: str, action: str, revision: int, **data,
) -> dict:
    """Run a command and verify that it advances the revision once."""
    result = await api.action(actor, action, revision, **data)
    _CHECK.assertEqual(result.status_code, 200, result.text)
    detail = result.json()
    _CHECK.assertEqual(detail["revision"], revision + 1)
    return detail


async def start_complaint(api: WorkflowAPI) -> dict:
    """Move the seeded complaint from submission to in progress."""
    reviewed = await succeeds(api, "admin", "review", 0)
    _CHECK.assertEqual(reviewed["status"], "Under Review")
    assigned = await succeeds(api, "admin", "assign", 1, staff_id="first")
    _CHECK.assertEqual(assigned["status"], "Assigned")
    accepted = await succeeds(api, "first", "accept", 2)
    _CHECK.assertEqual(accepted["status"], "Accepted")
    started = await succeeds(api, "first", "start", 3)
    _CHECK.assertEqual(started["status"], "In Progress")
    return started
