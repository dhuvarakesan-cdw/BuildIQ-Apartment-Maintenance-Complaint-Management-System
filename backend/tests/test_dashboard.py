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
        ("resolved", "other", "Portal", "Resolved", 15, 30),
        ("working", "other", "In person", "In Progress", 25, 101),
    )
    async with api.database.transaction(write=True) as connection:
        await connection.exec_driver_sql("""
            UPDATE maintenance_category SET name = 'Current plumbing'
            WHERE id = 'plumbing'
        """)
        for ref, subject, channel, status, submitted, due in records:
            submitter = subject if channel == "Portal" else "admin"
            category = (
                "electrical" if ref in {"rejected", "resolved", "working"}
                else "plumbing"
            )
            await connection.exec_driver_sql("""
                INSERT INTO complaint VALUES (
                    ?, ?, ?, 'unit', ?, ?, 'Private description', 'Kitchen',
                    ?, 'Previous label', 'priority', 'Test target',
                    3600, ?, ?, ?
                )
            """, (ref, subject, submitter, channel, ref, category,
                  base + submitted, base + due, status))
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
            ("resolved", "resolved", "first", base + 16, None, None, None),
            ("working", "working", "second", base + 26, None, None, None),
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
            ("resolved-current", "resolved", "first", "In Progress",
             "Resolved", base + 81),
            ("working", "working", "second", "Accepted", "In Progress",
             base + 45),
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
    """FEAT-005 / TASK-003 / AC-003: Reconcile scoped totals and rows."""
    await _seed_dashboard(api)
    api.now = SUBMITTED_AT + 100
    initial = api.path.rsplit("/", 1)[-1]
    views = {}
    for actor, role in (
        ("admin", "admin"), ("owner", "resident"), ("first", "staff"),
        ("second", "staff"), ("other", "resident"),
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
        "total": 11, "pending": 6, "in_progress": 2, "resolved": 2,
        "overdue": 3,
    })
    _CHECK.assertEqual(_references(admin), [
        "plain", "declined", "moved", "closed", "working",
    ])
    _CHECK.assertEqual(admin["staff_workload"], [
        {"staff_id": "first", "name": "first", "active_count": 2},
        {"staff_id": "second", "name": "second", "active_count": 2},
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
    _CHECK.assertEqual(groups["electrical"], {
        "category_id": "electrical", "name": "Electrical", "count": 2,
    })
    _CHECK.assertEqual(groups["parking"]["count"], 0)
    _CHECK.assertEqual(sum(row["count"] for row in groups.values()), 10)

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

    other = views["other"]
    _CHECK.assertEqual(_counts(other), {
        "total_submitted": 5, "open": 4, "in_progress": 1, "resolved": 1,
    })
    _CHECK.assertEqual(_references(other), [
        "resolved", "plain", "declined", "working", "moved",
    ])

    first = views["first"]
    _CHECK.assertEqual(_counts(first), {
        "assigned": 4, "pending": 1, "in_progress": 1, "completed": 2,
        "overdue": 1,
    })
    _CHECK.assertEqual(_references(first), [
        "accepted", "resolved", "held", "closed",
    ])
    second = views["second"]
    _CHECK.assertEqual(_counts(second), {
        "assigned": 2, "pending": 1, "in_progress": 1, "completed": 0,
        "overdue": 1,
    })
    _CHECK.assertEqual(_references(second), ["moved", "working"])
    _CHECK.assertEqual(second["recent"][0]["updated_at"], SUBMITTED_AT + 75)


@pytest.mark.anyio
async def test_dashboard_due_override_moves_overdue_boundary(
    api: WorkflowAPI,
) -> None:
    """FEAT-005 / TASK-003 / AC-003: Track held work across due dates."""
    await start_complaint(api)
    held = await succeeds(api, "first", "hold", 4, reason="Awaiting parts")
    old_due = held["due_at"]
    new_due = old_due + 100
    reference = api.path.rsplit("/", 1)[-1]

    async def check_dashboards(due_at: int, overdue: int) -> None:
        for actor in ("admin", "first", "owner"):
            response = await api.get(actor, _DASHBOARD)
            _CHECK.assertEqual(response.status_code, 200, response.text)
            view = response.json()
            counts = _counts(view)
            _CHECK.assertEqual(counts["in_progress"], 1)
            if actor == "owner":
                _CHECK.assertNotIn("overdue", counts)
                _CHECK.assertEqual(counts["open"], 1)
            else:
                _CHECK.assertEqual(counts["overdue"], overdue)
            _CHECK.assertEqual(_references(view), [reference])
            _CHECK.assertEqual(view["recent"][0]["status"], "On Hold")
            _CHECK.assertEqual(view["recent"][0]["due_at"], due_at)

    api.now = old_due
    await check_dashboards(old_due, overdue=0)
    api.now = old_due + 1
    await check_dashboards(old_due, overdue=1)

    await succeeds(api, "admin", "override-due", 5, due_at=new_due,
                   reason="Parts delivery delayed")
    await check_dashboards(new_due, overdue=0)
    api.now = new_due + 1
    await check_dashboards(new_due, overdue=1)


@pytest.mark.anyio
async def test_dashboard_empty_for_resident_sharing_unit(
    api: WorkflowAPI,
) -> None:
    """FEAT-005 / TASK-003 / AC-003: Exclude a unit-mate's complaint."""
    response = await api.get("other", _DASHBOARD)
    _CHECK.assertEqual(response.status_code, 200, response.text)
    view = response.json()
    _CHECK.assertEqual(_counts(view), {
        "total_submitted": 0, "open": 0, "in_progress": 0, "resolved": 0,
    })
    _CHECK.assertEqual(_references(view), [])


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
