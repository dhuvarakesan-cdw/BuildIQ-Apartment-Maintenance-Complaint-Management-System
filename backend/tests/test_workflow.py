"""Verify workflow policy, projections, and transactional failure paths."""

import asyncio
import json
from collections.abc import AsyncIterator
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from secrets import token_urlsafe
from unittest import TestCase

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient, Response
from PIL import Image

from api import attachments
from api.complaint_policy import get_workflow_clock
from api.db import Database
from api.errors import Conflict, Forbidden
from api.identity_access import IdentitySettings
from api.main import create_app
from api.settings import Settings
from api.workflow import Action, WorkflowSettings, authorize_action

_CHECK = TestCase()
_COMPLAINTS = "/api/v1/complaints"
_STAFF = "/api/v1/admin/maintenance/staff"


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
        return await self.client.get(path or self.path, headers=self.auth[actor])


@pytest.fixture
def anyio_backend() -> str:
    """Use the asyncio backend required by the SQLite driver."""
    return "asyncio"


@pytest.fixture
async def api(tmp_path, seed_actor, seed_resident) -> AsyncIterator[WorkflowAPI]:
    """Create one intake and scoped accounts with real revocable sessions."""
    key = token_urlsafe(32)
    root = tmp_path / "attachments"
    app = create_app(
        Settings(database_path=tmp_path / "test.sqlite3", attachment_root=root,
                 environment="test"),
        identity_settings=IdentitySettings(signing_key=key),
        workflow_settings=WorkflowSettings(response_window_seconds=60),
    )
    async with app.router.lifespan_context(app):
        database = app.state.database
        auth = {"owner": await seed_resident(database, key)}
        for account, role, unit in (
            ("admin", "admin", None), ("first", "staff", None),
            ("second", "staff", None), ("other", "resident", "unit"),
        ):
            auth[account] = await seed_actor(database, key, account, role, unit)
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver",
        ) as client:
            result = await client.post(
                _COMPLAINTS, headers={**auth["owner"], "Idempotency-Key": "one"},
                json={"title": "Sink leak", "description": "Water under sink",
                      "location": "Kitchen", "category_id": "plumbing",
                      "priority_id": "priority"},
            )
            _CHECK.assertEqual(result.status_code, 201, result.text)
            row = result.json()
            state = WorkflowAPI(
                app, client, database, auth, f"{_COMPLAINTS}/{row['reference']}",
                root, row["submitted_at"],
            )

            def current_time() -> int:
                return state.now

            def clock_dependency():
                return current_time

            app.dependency_overrides[get_workflow_clock] = clock_dependency
            try:
                yield state
            finally:
                app.dependency_overrides.clear()


def test_policy_rejects_invalid_actor_state_and_expiry() -> None:
    """FEAT-003 TASK-001 AC-001: Check role, ownership, states and expiry."""
    row = {"status": "Resolved", "resolution_id": "occurrence",
           "response_expires_at": 200, "staff_id": "current",
           "declined_at": None}
    admin = {"role": "admin", "id": "admin"}
    with pytest.raises(Conflict):
        authorize_action(Action.ADMIN_CLOSE, row, admin, 199)
    authorize_action(Action.ADMIN_CLOSE, row, admin, 200)
    with pytest.raises(Conflict):
        authorize_action(Action.REASSIGN, {**row, "status": "Closed"},
                         admin, 200)
    assigned = {**row, "status": "Assigned"}
    with pytest.raises(Forbidden):
        authorize_action(Action.ACCEPT, assigned,
                         {"role": "staff", "id": "former"}, 200)
    with pytest.raises(Forbidden):
        authorize_action(Action.ACCEPT, {**assigned, "declined_at": 199},
                         {"role": "staff", "id": "current"}, 200)


async def _succeeds(
    api: WorkflowAPI, actor: str, action: str, revision: int, **data,
) -> dict:
    result = await api.action(actor, action, revision, **data)
    _CHECK.assertEqual(result.status_code, 200, result.text)
    detail = result.json()
    _CHECK.assertEqual(detail["revision"], revision + 1)
    return detail


@pytest.mark.anyio
async def test_assignment_decline_reassignment_and_views(api: WorkflowAPI):
    """FEAT-003 TASK-001 AC-001: Retain history, but revoke former scope."""
    blocked = await api.action("owner", "review", 0)
    _CHECK.assertEqual(blocked.status_code, 403)
    _CHECK.assertEqual((await api.get("first")).status_code, 404)
    await _succeeds(api, "admin", "review", 0)

    edit = await api.client.patch(_STAFF, headers=api.auth["admin"], json={
        "staff_id": "first", "available": False, "skills": ["Plumbing"],
        "contact": "Extension 42", "responsibilities": "Repairs",
    })
    _CHECK.assertEqual(edit.status_code, 200, edit.text)
    _CHECK.assertEqual((await api.get("first", _STAFF)).status_code, 403)
    blocked = await api.action("admin", "assign", 1, staff_id="first")
    _CHECK.assertEqual(blocked.status_code, 422)
    edit = await api.client.patch(f"{_STAFF}/first", headers=api.auth["admin"],
                                  json={"available": True})
    _CHECK.assertEqual(edit.json()["skills"], ["Plumbing"])
    assigned = await _succeeds(api, "admin", "assign", 1, staff_id="first")
    _CHECK.assertEqual(assigned["assigned_staff_id"], "first")
    profile = (await api.get("admin", f"{_STAFF}/first")).json()
    _CHECK.assertEqual(profile["active_count"], 1)
    invalid = await api.action("first", "decline", 2, reason=" \n ")
    _CHECK.assertEqual(invalid.status_code, 422)
    declined = await _succeeds(api, "first", "decline", 2, reason="Private")
    _CHECK.assertEqual(declined["status"], "Assigned")
    _CHECK.assertTrue(declined["assignment_declined"])
    stale = await api.action("first", "accept", 2)
    _CHECK.assertEqual(stale.status_code, 409)
    blocked = await api.action("first", "accept", 3)
    _CHECK.assertEqual(blocked.status_code, 403)
    pending = await api.get("admin", f"{_COMPLAINTS}?view=follow-up")
    _CHECK.assertEqual(len(pending.json()), 1)
    active = await api.get("first", f"{_COMPLAINTS}?view=active")
    _CHECK.assertEqual(active.json(), [])
    updated = await _succeeds(api, "admin", "reassign", 3, staff_id="second",
                              reason="Manual reassignment")
    _CHECK.assertEqual(updated["status"], "Assigned")
    _CHECK.assertEqual(len(updated["history"]), len(declined["history"]))
    _CHECK.assertEqual((await api.get("first")).status_code, 404)
    history = await api.get("first", f"{_COMPLAINTS}/assignment-history")
    _CHECK.assertEqual(len(history.json()), 1)
    _CHECK.assertNotIn("decline_reason", history.json()[0])
    history = await api.get("admin", f"{_STAFF}/second/history")
    _CHECK.assertEqual(history.json()[0]["former_staff_id"], "first")
    owner = (await api.get("owner")).json()
    _CHECK.assertNotIn("assigned_staff_id", owner)
    _CHECK.assertNotIn("decisions", owner)
    _CHECK.assertNotIn("actor_id", owner["history"][-1])


async def _start(api: WorkflowAPI) -> dict:
    await _succeeds(api, "admin", "review", 0)
    await _succeeds(api, "admin", "assign", 1, staff_id="first")
    await _succeeds(api, "first", "accept", 2)
    return await _succeeds(api, "first", "start", 3)


@pytest.mark.anyio
async def test_deadlines_resolution_occurrences_and_closure(api: WorkflowAPI):
    """FEAT-003 TASK-001 AC-001: Exercise deadline and resolution rules."""
    started = await _start(api)
    due = started["submitted_at"] + 10
    await _succeeds(api, "admin", "override-due", 4, due_at=due,
                    reason="Revised target")
    api.now = due
    on_hold = await _succeeds(api, "first", "hold", 5, reason="Private reason")
    _CHECK.assertEqual(on_hold["due_at"], due)
    _CHECK.assertFalse(on_hold["overdue"])
    api.now += 1
    queue = await api.get("first", f"{_COMPLAINTS}?view=overdue")
    _CHECK.assertEqual(queue.json()[0]["status"], "On Hold")
    progress = await _succeeds(api, "first", "progress-note", 6, note="Private")
    await _succeeds(api, "first", "resume", 7)
    resolved = await _succeeds(api, "first", "resolve", 8, summary="Repaired")
    complete = await api.get("first", f"{_COMPLAINTS}?view=completed")
    _CHECK.assertEqual(complete.json()[0]["status"], "Resolved")
    _CHECK.assertEqual((await api.get("owner")).json()["notes"], [])
    await _succeeds(api, "first", "note-visibility", 9,
                    note_id=progress["notes"][0]["id"], shared=True)
    shared = (await api.get("owner")).json()["notes"][0]
    _CHECK.assertEqual(shared["note"], "Private")
    _CHECK.assertNotIn("actor_id", shared)
    denied = await api.action("other", "confirm", 10)
    _CHECK.assertEqual(denied.status_code, 404)
    early = await api.action("admin", "admin-close", 10, reason="No response")
    _CHECK.assertEqual(early.status_code, 409)
    api.now = resolved["resolutions"][0]["response_expires_at"]
    flagged = await api.get("admin", f"{_COMPLAINTS}?view=follow-up")
    _CHECK.assertTrue(flagged.json()[0]["response_expired"])
    reopened = await _succeeds(api, "owner", "more-work", 10, reason="Leak again")
    _CHECK.assertEqual(reopened["due_at"], due)
    _CHECK.assertEqual(reopened["resolutions"][0]["ended_at"], api.now)
    _CHECK.assertEqual((await api.get("first")).status_code, 404)
    await _succeeds(api, "admin", "assign", 11, staff_id="second")
    await _succeeds(api, "second", "accept", 12)
    await _succeeds(api, "second", "start", 13)
    resolved = await _succeeds(api, "second", "resolve", 14, summary="Replaced")
    _CHECK.assertEqual(len(resolved["resolutions"]), 2)
    _CHECK.assertNotEqual(*[item["id"] for item in resolved["resolutions"]])
    api.now = resolved["resolutions"][1]["response_expires_at"]
    closed = await _succeeds(api, "admin", "admin-close", 15, reason="No reply")
    _CHECK.assertEqual(closed["status"], "Closed")
    _CHECK.assertFalse(closed["response_expired"])


async def _counts(database: Database) -> tuple[int, ...]:
    async with database.transaction() as connection:
        row = await connection.exec_driver_sql("""
            SELECT (SELECT COUNT(*) FROM complaint_history),
                   (SELECT COUNT(*) FROM complaint_workflow_event),
                   (SELECT COUNT(*) FROM audit_entry),
                   (SELECT COUNT(*) FROM notification_event),
                   (SELECT COUNT(*) FROM complaint_resolution),
                   (SELECT COUNT(*) FROM attachment)
        """)
        return tuple(row.one())


@pytest.mark.anyio
async def test_competing_commands_commit_at_most_one(api: WorkflowAPI):
    """FEAT-003 TASK-001 AC-002: No second write, audit or notification."""
    before = await _counts(api.database)
    results = await asyncio.gather(
        api.action("admin", "review", 0),
        api.action("admin", "reject", 0, reason="Out of scope"),
    )
    _CHECK.assertEqual(sorted(item.status_code for item in results), [200, 409])
    after = await _counts(api.database)
    _CHECK.assertEqual(tuple(end - start for start, end in zip(before, after)),
                       (1, 1, 1, 1, 0, 0))


@pytest.mark.anyio
async def test_resolution_upload_rollback_and_item_visibility(api: WorkflowAPI):
    """FEAT-003 TASK-001 AC-002: Roll back failed evidence and all writes."""
    await _start(api)
    before = await _counts(api.database)
    output = BytesIO()
    with Image.new("RGB", (2, 2)) as image:
        image.save(output, "PNG")
    payload = {"expected_revision": 4, "summary": "Fixed", "note": "Internal",
               "completion_image": True}
    missing = await api.action("first", "resolve", 4, summary="Fixed",
                               completion_image=True)
    _CHECK.assertEqual(missing.status_code, 422)

    async def submit_image() -> Response:
        return await api.client.post(
            f"{api.path}/actions/resolve", headers=api.auth["first"],
            data={"payload": json.dumps(payload), "purpose": "completion_evidence"},
            files={"files": ("repair.png", output.getvalue(), "image/png")},
        )

    promote = attachments.get_file_promoter()

    def fail_after_promotion(root: Path, key: str) -> None:
        promote(root, key)
        raise OSError("Simulated storage failure")

    def failing_promoter():
        return fail_after_promotion

    api.app.dependency_overrides[attachments.get_file_promoter] = failing_promoter
    try:
        failed = await submit_image()
    finally:
        api.app.dependency_overrides.pop(attachments.get_file_promoter)
    _CHECK.assertEqual(failed.status_code, 503)
    _CHECK.assertEqual(await _counts(api.database), before)
    _CHECK.assertEqual(list(api.root.iterdir()), [])
    unchanged = (await api.get("first")).json()
    _CHECK.assertEqual((unchanged["status"], unchanged["revision"]),
                       ("In Progress", 4))

    resolved = await submit_image()
    _CHECK.assertEqual(resolved.status_code, 200, resolved.text)
    item = resolved.json()["attachments"][0]["id"]
    download = f"/api/v1/attachments/{item}"
    _CHECK.assertEqual((await api.get("owner", download)).status_code, 404)
    visible = await api.client.patch(
        f"{api.path}/attachments/{item}/visibility", headers=api.auth["first"],
        json={"expected_revision": 5, "visibility": "complaint"},
    )
    _CHECK.assertEqual(visible.status_code, 200, visible.text)
    _CHECK.assertEqual((await api.get("owner", download)).status_code, 200)
    _CHECK.assertEqual((await api.get("other", download)).status_code, 404)
    _CHECK.assertEqual((await api.get("owner")).json()["notes"], [])
    closed = await _succeeds(api, "owner", "confirm", 6)
    _CHECK.assertEqual(closed["status"], "Closed")
