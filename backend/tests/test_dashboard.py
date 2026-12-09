"""Verify the dashboard against fixed-time, independently seeded records."""

from unittest import TestCase

import pytest
from workflow_support import (
    SUBMITTED_AT,
    WorkflowAPI,
    start_complaint,
    succeeds,
)

_DASHBOARD = "/api/v1/dashboard"
_CHECK = TestCase()


async def _seed_dashboard(api: WorkflowAPI) -> None:
    base = SUBMITTED_AT
    records = (
        ("held", "resident", "Phone", "On Hold", 10, 99),
        ("accepted", "resident", "Portal", "Accepted", 20, 100),
        ("rejected", "resident", "In person", "Rejected", 90, 95),
        ("closed", "resident", "Portal", "Closed", 30, 50),
        ("moved", "other", "Portal", "Assigned", 40, 70),
        ("declined", "other", "Portal", "Assigned", 50, 50),
        ("reopened", "resident", "Portal", "Under Review", 5, 150),
        ("plain", "other", "Portal", "Submitted", 50, 150),
    )
    async with api.database.transaction(write=True) as connection:
        await connection.exec_driver_sql("""
            UPDATE maintenance_category SET name = 'Current plumbing'
            WHERE id = 'plumbing'
        """)
        for ref, subject, channel, status, submitted, due in records:
            submitter = subject if channel == "Portal" else "admin"
            await connection.exec_driver_sql("""
                INSERT INTO complaint VALUES (
                    ?, ?, ?, 'unit', ?, ?, 'Private description', 'Kitchen',
                    'plumbing', 'Previous label', 'priority', 'Test target',
                    3600, ?, ?, ?
                )
            """, (ref, subject, submitter, channel, ref, base + submitted,
                  base + due, status))
        await connection.exec_driver_sql("""
            INSERT INTO complaint_assignment (
                id, complaint_reference, staff_id, assigned_by, assigned_at,
                ended_at, declined_at, decline_reason
            ) VALUES (?, ?, ?, 'admin', ?, ?, ?, ?)
        """, [
            ("held", "held", "first", base + 12, None, None, None),
            ("accepted", "accepted", "first", base + 20, None, None, None),
            ("closed", "closed", "first", base + 32, None, None, None),
            ("old", "moved", "first", base + 42, base + 75, None, None),
            ("new", "moved", "second", base + 75, None, None, None),
            ("declined", "declined", "first", base + 51, None, base + 55,
             "Declined"),
            ("reopened", "reopened", "first", base + 6, base + 85, None,
             None),
        ])
        await connection.exec_driver_sql("""
            INSERT INTO complaint_history VALUES (?, ?, ?, ?, ?, ?)
        """, [
            ("held", "held", "admin", "In Progress", "On Hold", base + 60),
            ("closed", "closed", "resident", "Resolved", "Closed",
             base + 64),
            ("resolved", "reopened", "first", "In Progress", "Resolved",
             base + 83),
            ("reopened", "reopened", "resident", "Resolved", "Under Review",
             base + 85),
        ])
        await connection.exec_driver_sql("""
            INSERT INTO complaint_workflow_event (
                id, complaint_reference, revision, actor_id, command,
                occurred_at, note
            ) VALUES (?, ?, 1, ?, ?, ?, ?)
        """, [
            ("due", "held", "admin", "override-due", base + 70, None),
            ("reassign", "moved", "admin", "reassign", base + 75, None),
            ("private", "accepted", "first", "progress-note", base + 95,
             "Internal note"),
        ])
        await connection.exec_driver_sql("""
            INSERT INTO complaint_workflow VALUES (?, 1, ?)
        """, [("held", base + 70), ("accepted", base + 95)])


def _counts(view: dict) -> dict[str, int]:
    return {key: metric["count"] for key, metric in view["metrics"].items()}


def _references(view: dict) -> list[str]:
    return [row["reference"] for row in view["recent"]]


@pytest.mark.anyio
async def test_dashboard_reconciles_scoped_snapshot(api: WorkflowAPI) -> None:
    """FEAT-005 / TASK-001 / AC-001: reconcile scoped totals and rows."""
    await _seed_dashboard(api)
    api.now = SUBMITTED_AT + 100
    initial = api.path.rsplit("/", 1)[-1]
    views = {}
    for actor, role in (
        ("admin", "admin"), ("owner", "resident"), ("first", "staff"),
        ("second", "staff"),
    ):
        response = await api.get(actor, f"{_DASHBOARD}?role=admin")
        _CHECK.assertEqual(response.status_code, 200, response.text)
        _CHECK.assertEqual(
            response.headers["cache-control"], "private, no-store",
        )
        view = response.json()
        _CHECK.assertEqual(view["as_of"], api.now)
        _CHECK.assertEqual(view["role"], role)
        _CHECK.assertTrue(all(
            metric["label"] for metric in view["metrics"].values()
        ))
        if role != "admin":
            _CHECK.assertEqual(
                set(view), {"role", "as_of", "metrics", "recent"},
            )
        views[actor] = view

    admin = views["admin"]
    _CHECK.assertEqual(_counts(admin), {
        "total": 9, "pending": 6, "in_progress": 1, "resolved": 1,
        "overdue": 3,
    })
    _CHECK.assertEqual(_references(admin), [
        "plain", "declined", "moved", "closed", "accepted",
    ])
    _CHECK.assertEqual(admin["staff_workload"], [
        {"staff_id": "first", "name": "first", "active_count": 2},
        {"staff_id": "second", "name": "second", "active_count": 1},
    ])
    profiles = await api.get("admin", "/api/v1/admin/maintenance/staff")
    _CHECK.assertEqual(profiles.status_code, 200, profiles.text)
    _CHECK.assertEqual({
        row["id"]: row["active_count"] for row in profiles.json()
    }, {
        row["staff_id"]: row["active_count"] for row in admin["staff_workload"]
    })
    groups = {row["category_id"]: row for row in admin["category_counts"]}
    _CHECK.assertEqual(groups["plumbing"], {
        "category_id": "plumbing", "name": "Current plumbing", "count": 8,
    })
    _CHECK.assertEqual(sum(row["count"] for row in groups.values()), 8)

    owner = views["owner"]
    _CHECK.assertEqual(_counts(owner), {
        "total_submitted": 6, "open": 4, "in_progress": 1, "resolved": 1,
    })
    _CHECK.assertEqual(_references(owner), [
        "reopened", "held", "closed", "accepted", initial,
    ])
    _CHECK.assertEqual(owner["recent"][1], {
        "reference": "held", "title": "held", "location": "Kitchen",
        "status": "On Hold", "priority_name": "Test target",
        "updated_at": SUBMITTED_AT + 70, "due_at": SUBMITTED_AT + 99,
    })
    _CHECK.assertEqual(owner["recent"][3]["updated_at"], SUBMITTED_AT + 20)

    first = views["first"]
    _CHECK.assertEqual(_counts(first), {
        "assigned": 3, "pending": 1, "in_progress": 1, "completed": 1,
        "overdue": 1,
    })
    _CHECK.assertEqual(_references(first), ["accepted", "held", "closed"])
    second = views["second"]
    _CHECK.assertEqual(_counts(second), {
        "assigned": 1, "pending": 1, "in_progress": 0, "completed": 0,
        "overdue": 1,
    })
    _CHECK.assertEqual(_references(second), ["moved"])
    _CHECK.assertEqual(second["recent"][0]["updated_at"], SUBMITTED_AT + 75)


@pytest.mark.anyio
async def test_dashboard_ranks_newly_shared_note(api: WorkflowAPI) -> None:
    """FEAT-005 / TASK-001 / AC-001: rank notes when residents see them."""
    await start_complaint(api)
    api.now = SUBMITTED_AT + 1
    detail = await succeeds(api, "first", "progress-note", 4, note="Update")
    note_id = detail["notes"][0]["id"]
    await _seed_dashboard(api)
    api.now = SUBMITTED_AT + 50
    created = await api.client.post(
        "/api/v1/complaints",
        headers={**api.auth["owner"], "Idempotency-Key": "another"},
        json={
            "title": "New leak", "description": "Water under the sink",
            "location": "Kitchen", "category_id": "plumbing",
            "priority_id": "priority",
        },
    )
    _CHECK.assertEqual(created.status_code, 201, created.text)
    reference = api.path.rsplit("/", 1)[-1]
    api.now = SUBMITTED_AT + 100
    before = (await api.get("owner", _DASHBOARD)).json()
    _CHECK.assertEqual(len(before["recent"]), 5)
    _CHECK.assertNotIn(reference, _references(before))
    _CHECK.assertEqual((await api.get("owner")).json()["notes"], [])

    await succeeds(api, "first", "note-visibility", 5,
                   note_id=note_id, shared=True)
    after = (await api.get("owner", _DASHBOARD)).json()
    _CHECK.assertEqual(after["recent"][0]["reference"], reference)
    _CHECK.assertEqual(after["recent"][0]["updated_at"], api.now)
    _CHECK.assertEqual((await api.get("owner")).json()["notes"][0]["id"],
                       note_id)


@pytest.mark.anyio
async def test_dashboard_empty_scope_and_revocation(api: WorkflowAPI) -> None:
    """FEAT-005 / TASK-001 / AC-001: distinguish empty from unauthorized."""
    result = await api.get("first", _DASHBOARD)
    _CHECK.assertEqual(result.status_code, 200, result.text)
    _CHECK.assertEqual(_counts(result.json()), {
        "assigned": 0, "pending": 0, "in_progress": 0, "completed": 0,
        "overdue": 0,
    })
    _CHECK.assertEqual(result.json()["recent"], [])
    async with api.database.transaction(write=True) as connection:
        await connection.exec_driver_sql(
            "UPDATE auth_session SET revoked_at = 1 WHERE account_id = ?",
            ("first",),
        )
    result = await api.get("first", _DASHBOARD)
    _CHECK.assertEqual(result.status_code, 401)
