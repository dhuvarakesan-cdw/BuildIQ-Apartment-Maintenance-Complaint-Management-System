"""Verify workflow policy, projections, and transactional failure paths."""

import asyncio
import json
from collections.abc import AsyncIterator, Callable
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
_SUBMITTED_AT = 1_800_000_000
_RESPONSE_WINDOW = 60
_ACTIVE = (
    "Submitted", "Under Review", "Assigned", "Accepted", "In Progress",
    "On Hold",
)
_STATUSES = (*_ACTIVE, "Resolved", "Closed", "Rejected")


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


@pytest.fixture
def anyio_backend() -> str:
    """Use the asyncio backend required by the SQLite driver."""
    return "asyncio"


@pytest.fixture
async def api(
    tmp_path, seed_actor, seed_resident,
) -> AsyncIterator[WorkflowAPI]:
    """Create one intake and scoped accounts with real revocable sessions."""
    key = token_urlsafe(32)
    root = tmp_path / "attachments"
    app = create_app(
        Settings(database_path=tmp_path / "test.sqlite3", attachment_root=root,
                 environment="test"),
        identity_settings=IdentitySettings(signing_key=key),
        workflow_settings=WorkflowSettings(
            response_window_seconds=_RESPONSE_WINDOW,
        ),
    )
    async with app.router.lifespan_context(app):
        database = app.state.database
        auth = {"owner": await seed_resident(database, key)}
        for account, role, unit in (
            ("admin", "admin", None), ("first", "staff", None),
            ("second", "staff", None), ("other", "resident", "unit"),
        ):
            auth[account] = await seed_actor(
                database, key, account, role, unit,
            )
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver",
        ) as client:
            state = WorkflowAPI(
                app, client, database, auth, _COMPLAINTS, root, _SUBMITTED_AT,
            )

            def current_time() -> int:
                return state.now

            def clock_dependency() -> Callable[[], int]:
                return current_time

            app.dependency_overrides[get_workflow_clock] = clock_dependency
            try:
                result = await client.post(
                    _COMPLAINTS,
                    headers={**auth["owner"], "Idempotency-Key": "one"},
                    json={
                        "title": "Sink leak",
                        "description": "Water under sink",
                        "location": "Kitchen", "category_id": "plumbing",
                        "priority_id": "priority",
                    },
                )
                _CHECK.assertEqual(result.status_code, 201, result.text)
                row = result.json()
                _CHECK.assertEqual(row["submitted_at"], _SUBMITTED_AT)
                state.path = f"{_COMPLAINTS}/{row['reference']}"
                yield state
            finally:
                app.dependency_overrides.clear()


_ACTION_MATRIX = (
    (Action.REVIEW, {"admin"}, {"Submitted"}),
    (Action.ASSIGN, {"admin"}, {"Under Review"}),
    (Action.REASSIGN, {"admin"},
     {"Assigned", "Accepted", "In Progress", "On Hold"}),
    (Action.REJECT, {"admin"}, {"Submitted", "Under Review"}),
    (Action.ACCEPT, {"staff"}, {"Assigned"}),
    (Action.DECLINE, {"staff"}, {"Assigned"}),
    (Action.START, {"staff"}, {"Accepted"}),
    (Action.HOLD, {"staff"}, {"In Progress"}),
    (Action.RESUME, {"staff"}, {"On Hold"}),
    (Action.RESOLVE, {"staff"}, {"In Progress"}),
    (Action.PROGRESS_NOTE, {"staff"},
     {"Accepted", "In Progress", "On Hold"}),
    (Action.CONFIRM, {"resident"}, {"Resolved"}),
    (Action.MORE_WORK, {"resident"}, {"Resolved"}),
    (Action.ADMIN_CLOSE, {"admin"}, {"Resolved"}),
    (Action.OVERRIDE_DUE, {"admin"}, set(_ACTIVE)),
    (Action.NOTE_VISIBILITY, {"admin", "staff"}, set(_STATUSES)),
)


@pytest.mark.parametrize(("action", "roles", "states"), _ACTION_MATRIX)
@pytest.mark.parametrize("status", _STATUSES)
@pytest.mark.parametrize("role", ["admin", "staff", "resident"])
def test_action_role_and_status_matrix(action, roles, states, status, role):
    """FEAT-003 TASK-003 AC-004: Authorize only matrix-approved commands."""
    row = {
        "status": status, "staff_id": "current", "declined_at": None,
        "resolution_id": "occurrence" if status == "Resolved" else None,
        "response_expires_at": _SUBMITTED_AT,
    }
    actor = {"role": role, "id": "current" if role == "staff" else role}
    if role not in roles:
        with pytest.raises(Forbidden):
            authorize_action(action, row, actor, _SUBMITTED_AT)
    elif status not in states:
        with pytest.raises(Conflict):
            authorize_action(action, row, actor, _SUBMITTED_AT)
    else:
        authorize_action(action, row, actor, _SUBMITTED_AT)


def test_policy_rejects_invalid_actor_state_and_expiry() -> None:
    """FEAT-003 TASK-003 AC-004: Check ownership and the expiry boundary."""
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


async def _reach_matrix_status(api: WorkflowAPI, status: str) -> dict:
    if status == "Rejected":
        await _succeeds(api, "admin", "reject", 0, reason="Duplicate")
    elif status != "Submitted":
        steps = [
            ("Under Review", "admin", "review", {}),
            ("Assigned", "admin", "assign", {"staff_id": "first"}),
            ("Accepted", "first", "accept", {}),
            ("In Progress", "first", "start", {}),
        ]
        if status == "On Hold":
            steps.append(("On Hold", "first", "hold", {"reason": "Parts"}))
        else:
            steps.extend([
                ("Resolved", "first", "resolve", {"summary": "Fixed"}),
                ("Closed", "owner", "confirm", {}),
            ])
        for revision, (target, actor, command, payload) in enumerate(steps):
            await _succeeds(api, actor, command, revision, **payload)
            if target == status:
                break
    return (await api.get("admin")).json()


async def _persisted_workflow(database: Database) -> tuple:
    queries = (
        "SELECT * FROM complaint ORDER BY rowid",
        "SELECT * FROM complaint_workflow ORDER BY rowid",
        "SELECT * FROM complaint_history ORDER BY rowid",
        "SELECT * FROM complaint_assignment ORDER BY rowid",
        "SELECT * FROM complaint_resolution ORDER BY rowid",
        "SELECT * FROM complaint_workflow_event ORDER BY rowid",
        "SELECT * FROM attachment ORDER BY rowid",
        "SELECT * FROM audit_entry ORDER BY rowid",
        "SELECT * FROM notification_event ORDER BY rowid",
    )
    async with database.transaction() as connection:
        return tuple([
            (await connection.exec_driver_sql(query)).all()
            for query in queries
        ])


@pytest.mark.anyio
@pytest.mark.parametrize("status", _STATUSES)
async def test_denied_actions_preserve_sqlite_state(api: WorkflowAPI, status):
    """FEAT-003 TASK-003 AC-004: Reject matrix denials without DB changes."""
    detail = await _reach_matrix_status(api, status)
    _CHECK.assertEqual(detail["status"], status)
    data = {
        Action.ASSIGN: {"staff_id": "second"},
        Action.REASSIGN: {"staff_id": "second", "reason": "Coverage"},
        Action.REJECT: {"reason": "Duplicate"},
        Action.DECLINE: {"reason": "Unavailable"},
        Action.HOLD: {"reason": "Parts"},
        Action.RESOLVE: {"summary": "Fixed"},
        Action.PROGRESS_NOTE: {"note": "Inspected"},
        Action.MORE_WORK: {"reason": "Issue persists"},
        Action.ADMIN_CLOSE: {"reason": "No reply"},
        Action.OVERRIDE_DUE: {"due_at": detail["due_at"] + 60,
                              "reason": "Revised target"},
        Action.NOTE_VISIBILITY: {"note_id": "example-note", "shared": True},
    }
    scoped_staff = detail.get("assigned_staff_id")
    actors = (
        ("admin", "admin", True), ("owner", "resident", True),
        ("first", "staff", scoped_staff == "first"),
        ("second", "staff", False), ("other", "resident", False),
    )
    before = await _persisted_workflow(api.database)
    for action, roles, statuses in _ACTION_MATRIX:
        for actor, role, in_scope in actors:
            if not in_scope:
                expected = 404
            elif role not in roles:
                expected = 403
            elif status not in statuses:
                expected = 409
            else:
                continue
            response = await api.action(
                actor, action.value, detail["revision"], **data.get(action, {}),
            )
            case = (status, actor, action.value, response.text)
            _CHECK.assertEqual(response.status_code, expected, case)
            _CHECK.assertEqual(await _persisted_workflow(api.database),
                               before, case)


@pytest.mark.anyio
async def test_assignment_decline_reassignment_and_views(api: WorkflowAPI):
    """FEAT-003 TASK-003 AC-004: Keep history but revoke former scope."""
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
    _CHECK.assertTrue(pending.json()[0]["assignment_declined"])
    _CHECK.assertFalse(pending.json()[0]["response_expired"])
    active = await api.get("first", f"{_COMPLAINTS}?view=active")
    _CHECK.assertEqual(active.json(), [])
    updated = await _succeeds(api, "admin", "reassign", 3, staff_id="second",
                              reason="Manual reassignment")
    _CHECK.assertEqual(updated["status"], "Assigned")
    _CHECK.assertEqual(len(updated["history"]), len(declined["history"]))
    _CHECK.assertEqual((await api.get("first")).status_code, 404)
    pending = await api.get("admin", f"{_COMPLAINTS}?view=follow-up")
    _CHECK.assertEqual(pending.json(), [])
    history = await api.get("first", f"{_COMPLAINTS}/assignment-history")
    _CHECK.assertEqual(len(history.json()), 1)
    _CHECK.assertNotIn("decline_reason", history.json()[0])
    history = await api.get("admin", f"{_STAFF}/second/history")
    _CHECK.assertEqual(history.json()[0]["former_staff_id"], "first")
    owner = (await api.get("owner")).json()
    _CHECK.assertNotIn("assigned_staff_id", owner)
    _CHECK.assertNotIn("decisions", owner)
    _CHECK.assertNotIn("actor_id", owner["history"][-1])


@pytest.mark.anyio
@pytest.mark.parametrize("reviewed", [False, True])
async def test_rejection_is_terminal(api: WorkflowAPI, reviewed: bool):
    """FEAT-003 TASK-003 AC-004: Reject early work without leaking reasons."""
    revision = 0
    if reviewed:
        await _succeeds(api, "admin", "review", revision)
        revision += 1
    rejected = await _succeeds(
        api, "admin", "reject", revision, reason="Not maintenance work",
    )
    _CHECK.assertEqual(rejected["status"], "Rejected")
    _CHECK.assertEqual(rejected["decisions"][-1]["reason"],
                       "Not maintenance work")
    before = await _counts(api.database)
    blocked = await api.action("admin", "review", revision + 1)
    _CHECK.assertEqual(blocked.status_code, 409)
    _CHECK.assertEqual(await _counts(api.database), before)
    owner = (await api.get("owner")).json()
    _CHECK.assertEqual(owner["status"], "Rejected")
    _CHECK.assertEqual(owner["revision"], revision + 1)
    _CHECK.assertNotIn("decisions", owner)


async def _start(api: WorkflowAPI) -> dict:
    reviewed = await _succeeds(api, "admin", "review", 0)
    _CHECK.assertEqual(reviewed["status"], "Under Review")
    assigned = await _succeeds(api, "admin", "assign", 1, staff_id="first")
    _CHECK.assertEqual(assigned["status"], "Assigned")
    accepted = await _succeeds(api, "first", "accept", 2)
    _CHECK.assertEqual(accepted["status"], "Accepted")
    started = await _succeeds(api, "first", "start", 3)
    _CHECK.assertEqual(started["status"], "In Progress")
    return started


@pytest.mark.anyio
@pytest.mark.parametrize("status", ["Accepted", "In Progress", "On Hold"])
async def test_reassignment_retires_active_work(api: WorkflowAPI, status):
    """FEAT-003 TASK-003 AC-004: Reassign accepted, started or held work."""
    await _succeeds(api, "admin", "review", 0)
    await _succeeds(api, "admin", "assign", 1, staff_id="first")
    previous = await _succeeds(api, "first", "accept", 2)
    if status in {"In Progress", "On Hold"}:
        previous = await _succeeds(api, "first", "start", 3)
    if status == "On Hold":
        previous = await _succeeds(api, "first", "hold", 4, reason="Parts")
    _CHECK.assertEqual(previous["status"], status)
    revision = previous["revision"]
    before = await _counts(api.database)
    same_worker = await api.action(
        "admin", "reassign", revision, staff_id="first", reason="Retain",
    )
    _CHECK.assertEqual(same_worker.status_code, 409)
    _CHECK.assertEqual(await _counts(api.database), before)
    api.now += 1
    reassigned = await _succeeds(
        api, "admin", "reassign", revision, staff_id="second", reason="Cover",
    )
    _CHECK.assertEqual(reassigned["history"][-1]["from_status"], status)
    _CHECK.assertEqual(reassigned["status"], "Assigned")
    _CHECK.assertEqual(reassigned["due_at"], previous["due_at"])
    denied = await api.action("first", "accept", revision + 1)
    _CHECK.assertEqual(denied.status_code, 404)
    history = await api.get("first", f"{_COMPLAINTS}/assignment-history")
    retired, = history.json()
    _CHECK.assertEqual(retired["accepted_at"], _SUBMITTED_AT)
    _CHECK.assertEqual(retired["ended_at"], api.now)


@pytest.mark.anyio
async def test_deadlines_resolution_occurrences_and_closure(api: WorkflowAPI):
    """FEAT-003 TASK-003 AC-004: Preserve due dates and flag expiry only."""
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
    progress = await _succeeds(
        api, "first", "progress-note", 6, note="Private",
    )
    resumed = await _succeeds(api, "first", "resume", 7)
    _CHECK.assertEqual(resumed["status"], "In Progress")
    _CHECK.assertEqual(resumed["due_at"], due)
    resolved = await _succeeds(api, "first", "resolve", 8, summary="Repaired")
    _CHECK.assertEqual(resolved["status"], "Resolved")
    _CHECK.assertFalse(resolved["overdue"])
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
    expires_at = resolved["resolutions"][0]["response_expires_at"]
    _CHECK.assertEqual(expires_at, api.now + _RESPONSE_WINDOW)
    api.now = expires_at - 1
    before = await _counts(api.database)
    follow_up = f"{_COMPLAINTS}?view=follow-up"
    _CHECK.assertEqual((await api.get("admin", follow_up)).json(), [])
    early = await api.action("admin", "admin-close", 10, reason="No response")
    _CHECK.assertEqual(early.status_code, 409)
    api.now = expires_at
    flagged = (await api.get("admin", follow_up)).json()
    _CHECK.assertEqual(len(flagged), 1)
    _CHECK.assertTrue(flagged[0]["response_expired"])
    _CHECK.assertEqual((flagged[0]["status"], flagged[0]["revision"]),
                       ("Resolved", 10))
    _CHECK.assertEqual((await api.get("owner", follow_up)).status_code, 403)
    owner = (await api.get("owner")).json()
    _CHECK.assertEqual(owner["status"], "Resolved")
    _CHECK.assertNotIn("response_expired", owner)
    _CHECK.assertEqual(await _counts(api.database), before)
    reopened = await _succeeds(
        api, "owner", "more-work", 10, reason="Leak again",
    )
    _CHECK.assertEqual(reopened["status"], "Under Review")
    _CHECK.assertEqual(reopened["due_at"], due)
    _CHECK.assertTrue(reopened["overdue"])
    _CHECK.assertEqual(reopened["resolutions"][0]["ended_at"], api.now)
    _CHECK.assertEqual((await api.get("admin", follow_up)).json(), [])
    _CHECK.assertEqual((await api.get("first")).status_code, 404)
    await _succeeds(api, "admin", "assign", 11, staff_id="second")
    await _succeeds(api, "second", "accept", 12)
    await _succeeds(api, "second", "start", 13)
    resolved = await _succeeds(
        api, "second", "resolve", 14, summary="Replaced",
    )
    _CHECK.assertEqual(len(resolved["resolutions"]), 2)
    _CHECK.assertNotEqual(*[item["id"] for item in resolved["resolutions"]])
    _CHECK.assertEqual(resolved["resolutions"][1]["response_expires_at"],
                       api.now + _RESPONSE_WINDOW)
    api.now = resolved["resolutions"][1]["response_expires_at"]
    closed = await _succeeds(
        api, "admin", "admin-close", 15, reason="No reply",
    )
    _CHECK.assertEqual(closed["status"], "Closed")
    _CHECK.assertFalse(closed["response_expired"])


@pytest.mark.anyio
async def test_deadline_override_audit_and_denied_writes(api: WorkflowAPI):
    """FEAT-003 TASK-003 AC-004: Audit only an authorized deadline change."""
    await _start(api)
    initial = (await api.get("admin")).json()
    before = await _counts(api.database)
    old_due = initial["due_at"]
    new_due = old_due + 100
    for actor, revision, due_at, reason, expected in (
        ("first", 4, new_due, "Staff request", 403),
        ("admin", 3, new_due, "Stale selection", 409),
        ("admin", 4, _SUBMITTED_AT - 1, "Too early", 422),
        ("admin", 4, old_due, "No change", 422),
        ("admin", 4, new_due, "  ", 422),
    ):
        denied = await api.action(
            actor, "override-due", revision, due_at=due_at, reason=reason,
        )
        _CHECK.assertEqual(denied.status_code, expected, denied.text)
    _CHECK.assertEqual(await _counts(api.database), before)
    _CHECK.assertEqual((await api.get("admin")).json()["due_at"], old_due)
    updated = await _succeeds(
        api, "admin", "override-due", 4, due_at=new_due,
        reason="Parts delivery delayed",
    )
    _CHECK.assertEqual(updated["due_at"], new_due)
    _CHECK.assertEqual(updated["history"], initial["history"])
    _CHECK.assertEqual(updated["decisions"][-1]["reason"],
                       "Parts delivery delayed")
    async with api.database.transaction() as connection:
        rows = await connection.exec_driver_sql("""
            SELECT actor_id, target_id, details FROM audit_entry
            WHERE action = 'complaint.override-due'
        """)
        actor, target, raw_details = rows.one()
    details = json.loads(raw_details)
    _CHECK.assertEqual((actor, target), ("admin", updated["reference"]))
    _CHECK.assertEqual(details["revision"], 5)
    _CHECK.assertEqual((details["old_due_at"], details["new_due_at"]),
                       (old_due, new_due))
    after = await _counts(api.database)
    _CHECK.assertEqual(tuple(end - start for start, end in zip(before, after)),
                       (0, 1, 1, 0, 0, 0))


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
    """FEAT-003 TASK-003 AC-004: Race intake decisions without extra writes."""
    before = await _counts(api.database)
    results = await asyncio.gather(
        api.action("admin", "review", 0),
        api.action("admin", "reject", 0, reason="Out of scope"),
    )
    _CHECK.assertEqual(sorted(result.status_code for result in results),
                       [200, 409])
    after = await _counts(api.database)
    _CHECK.assertEqual(tuple(end - start for start, end in zip(before, after)),
                       (1, 1, 1, 1, 0, 0))


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("actor", "command", "reason", "alternative_status"),
    [
        ("admin", "admin-close", "Response expired", "Closed"),
        ("owner", "more-work", "Leak remains", "Under Review"),
    ],
)
async def test_resolution_decision_race(
    api: WorkflowAPI, actor, command, reason, alternative_status,
):
    """FEAT-003 TASK-003 AC-004: Commit one decision per response revision."""
    await _start(api)
    resolved = await _succeeds(api, "first", "resolve", 4, summary="Fixed")
    api.now = resolved["resolutions"][0]["response_expires_at"]
    before = await _counts(api.database)
    confirm, alternative = await asyncio.gather(
        api.action("owner", "confirm", 5),
        api.action(actor, command, 5, reason=reason),
    )
    _CHECK.assertEqual(sorted([confirm.status_code, alternative.status_code]),
                       [200, 409], (confirm.text, alternative.text))
    confirmed = confirm.status_code == 200
    expected_status = "Closed" if confirmed else alternative_status
    stored = (await api.get("admin")).json()
    _CHECK.assertEqual((stored["status"], stored["revision"]),
                       (expected_status, 6))
    _CHECK.assertEqual(stored["decisions"][-1]["command"],
                       "confirm" if confirmed else command)
    _CHECK.assertEqual(stored["history"][-1]["to_status"], expected_status)
    _CHECK.assertEqual(stored["resolutions"][0]["ended_at"], api.now)
    _CHECK.assertFalse(stored["response_expired"])
    after = await _counts(api.database)
    _CHECK.assertEqual(tuple(end - start for start, end in zip(before, after)),
                       (1, 1, 1, 1, 0, 0))


@pytest.mark.anyio
async def test_resolution_upload_rollback_and_visibility(api: WorkflowAPI):
    """FEAT-003 TASK-003 AC-004: Roll back failures and scope each file."""
    await _start(api)
    before = await _counts(api.database)
    output = BytesIO()
    with Image.new("RGB", (2, 2)) as image:
        image.save(output, "PNG")
    missing = await api.action("first", "resolve", 4, summary="Fixed",
                               completion_image=True)
    _CHECK.assertEqual(missing.status_code, 422)

    async def submit_image(actor: str, revision: int) -> Response:
        payload = {
            "expected_revision": revision, "summary": "Fixed",
            "note": "Internal", "completion_image": True,
        }
        return await api.client.post(
            f"{api.path}/actions/resolve", headers=api.auth[actor],
            data={
                "payload": json.dumps(payload),
                "purpose": "completion_evidence",
            },
            files={"files": ("repair.png", output.getvalue(), "image/png")},
        )

    promote = attachments.get_file_promoter()

    def fail_after_promotion(root: Path, key: str) -> None:
        promote(root, key)
        raise OSError("Simulated storage failure")

    def failing_promoter():
        return fail_after_promotion

    promoter_dependency = attachments.get_file_promoter
    api.app.dependency_overrides[promoter_dependency] = failing_promoter
    try:
        failed = await submit_image("first", 4)
    finally:
        api.app.dependency_overrides.pop(promoter_dependency)
    _CHECK.assertEqual(failed.status_code, 503)
    _CHECK.assertEqual(await _counts(api.database), before)
    _CHECK.assertEqual(list(api.root.iterdir()), [])
    unchanged = (await api.get("first")).json()
    _CHECK.assertEqual((unchanged["status"], unchanged["revision"]),
                       ("In Progress", 4))

    resolved = await submit_image("first", 4)
    _CHECK.assertEqual(resolved.status_code, 200, resolved.text)
    item = resolved.json()["attachments"][0]["id"]
    download = f"/api/v1/attachments/{item}"
    _CHECK.assertEqual((await api.get("first", download)).status_code, 200)
    _CHECK.assertEqual((await api.get("owner", download)).status_code, 404)
    _CHECK.assertEqual((await api.get("owner")).json()["attachments"], [])
    await _succeeds(api, "owner", "more-work", 5, reason="Still leaking")
    await _succeeds(api, "admin", "assign", 6, staff_id="second")
    _CHECK.assertEqual((await api.get("first")).status_code, 404)
    _CHECK.assertEqual((await api.get("first", download)).status_code, 404)
    _CHECK.assertEqual((await api.get("second", download)).status_code, 404)
    _CHECK.assertEqual((await api.get("second")).json()["notes"], [])
    history = await api.get("first", f"{_COMPLAINTS}/assignment-history")
    _CHECK.assertEqual(len(history.json()), 1)
    await _succeeds(api, "second", "accept", 7)
    await _succeeds(api, "second", "start", 8)
    latest = await submit_image("second", 9)
    _CHECK.assertEqual(latest.status_code, 200, latest.text)
    all_evidence = (await api.get("admin")).json()["attachments"]
    private_item, = {entry["id"] for entry in all_evidence} - {item}
    private_download = f"/api/v1/attachments/{private_item}"
    _CHECK.assertEqual((await api.get("owner")).json()["attachments"], [])
    for evidence_url in (download, private_download):
        denied = await api.get("owner", evidence_url)
        _CHECK.assertEqual(denied.status_code, 404)

    visible = await api.client.patch(
        f"{api.path}/attachments/{item}/visibility", headers=api.auth["admin"],
        json={"expected_revision": 10, "visibility": "complaint"},
    )
    _CHECK.assertEqual(visible.status_code, 200, visible.text)
    _CHECK.assertEqual((await api.get("owner", download)).status_code, 200)
    _CHECK.assertEqual((await api.get("other", download)).status_code, 404)
    _CHECK.assertEqual((await api.get("first", download)).status_code, 404)
    _CHECK.assertEqual((await api.get("second", download)).status_code, 200)
    _CHECK.assertEqual((await api.get("owner", private_download)).status_code,
                       404)
    _CHECK.assertEqual((await api.get("admin", private_download)).status_code,
                       200)
    owner = (await api.get("owner")).json()
    _CHECK.assertEqual([entry["id"] for entry in owner["attachments"]], [item])
    _CHECK.assertEqual(owner["notes"], [])
    _CHECK.assertEqual(len(owner["resolutions"]), 2)
    closed = await _succeeds(api, "owner", "confirm", 11)
    _CHECK.assertEqual(closed["status"], "Closed")
