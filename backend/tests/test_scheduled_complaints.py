"""Verify durable complaint checks against real workflow writes."""

import asyncio
from unittest import TestCase

import pytest
from workflow_support import WorkflowAPI, start_complaint, succeeds

from api import scheduled_complaints as checks
from api.db import Database

_CHECK = TestCase()
_INBOX = "/api/v1/notifications"


async def _occurrences(database: Database) -> list[tuple]:
    async with database.transaction() as connection:
        rows = await connection.exec_driver_sql("""
            SELECT kind, trigger_deadline_at, closed_at FROM notification_event
            WHERE trigger_deadline_at IS NOT NULL ORDER BY rowid
        """)
        return [tuple(row) for row in rows]


@pytest.mark.anyio
async def test_durable_occurrences_across_workers_and_restart(
    api: WorkflowAPI,
):
    """Run 2563ad4f26d246598ff327b8c5e93f66 TASK-002 AC-002.

    Also covers TASK-004 AC-004 restart, deduplication, and recipient scope.
    Concurrent and restarted workers create one alert or flag per episode.
    """
    started = await start_complaint(api)
    due = started["due_at"]
    api.now = due
    path = api.app.state.settings.database_path

    def clock() -> int:
        return api.now

    async def run_concurrent_checks() -> list[checks.ComplaintCheckLag]:
        worker = Database(path)
        try:
            return await asyncio.gather(
                checks.check_scheduled_complaints(worker, clock),
                checks.check_scheduled_complaints(api.database, clock),
            )
        finally:
            await worker.close()

    async def assert_restart_preserves_event(kind: str, deadline: int) -> dict:
        before = (await api.get("admin", _INBOX)).json()["items"]
        notice, = before
        _CHECK.assertEqual(notice["kind"], kind)
        _CHECK.assertEqual(notice["trigger_deadline_at"], deadline)
        occurrences = await _occurrences(api.database)

        restarted = Database(path)
        try:
            lag = await checks.check_scheduled_complaints(restarted, clock)
            _CHECK.assertIsNone(lag.overdue_lag_seconds)
            _CHECK.assertIsNone(lag.response_lag_seconds)
        finally:
            await restarted.close()

        after = (await api.get("admin", _INBOX)).json()["items"]
        _CHECK.assertEqual(after, before)
        _CHECK.assertEqual(await _occurrences(api.database), occurrences)
        return notice

    await checks.check_scheduled_complaints(api.database, clock)
    _CHECK.assertEqual(await _occurrences(api.database), [])
    api.now += 1
    lags = await run_concurrent_checks()
    _CHECK.assertCountEqual(
        [lag.overdue_lag_seconds for lag in lags], [None, 1],
    )
    await assert_restart_preserves_event(checks.OVERDUE_ALERT, due)

    resolved = await succeeds(api, "first", "resolve", 4, summary="Fixed")
    resolution_time = api.now
    expires = resolved["resolutions"][0]["response_expires_at"]
    api.now = expires
    lags = await run_concurrent_checks()
    _CHECK.assertCountEqual(
        [lag.response_lag_seconds for lag in lags], [None, 0],
    )
    flag = await assert_restart_preserves_event(checks.RESPONSE_FLAG, expires)
    current = (await api.get("admin")).json()
    _CHECK.assertEqual((current["status"], current["revision"]),
                       ("Resolved", resolved["revision"]))
    for actor in ("owner", "first"):
        inbox = (await api.get(actor, _INBOX)).json()
        _CHECK.assertNotIn(
            flag["id"], [item["id"] for item in inbox["items"]],
        )

    await succeeds(api, "owner", "more-work", 5, reason="Leak returned")
    inbox = (await api.get("admin", _INBOX)).json()
    _CHECK.assertEqual(inbox["items"], [])
    for _attempt in range(2):
        await checks.check_scheduled_complaints(api.database, clock)
    _CHECK.assertEqual(await _occurrences(api.database), [
        (checks.OVERDUE_ALERT, due, resolution_time),
        (checks.RESPONSE_FLAG, expires, expires),
        (checks.OVERDUE_ALERT, due, None),
    ])


@pytest.mark.anyio
@pytest.mark.parametrize("change", ["resolve", "override-due", "confirm"])
async def test_check_revalidates_after_discovery(api, monkeypatch, change):
    """Run 2563ad4f26d246598ff327b8c5e93f66 TASK-002 AC-002.

    Also covers TASK-004 AC-004 workflow-winning timing races.
    A winning workflow write invalidates a scheduler's stale discovery.
    """
    started = await start_complaint(api)
    api.now = started["due_at"] + 1
    trigger = checks.OVERDUE_ALERT
    if change == "confirm":
        resolved = await succeeds(api, "first", "resolve", 4, summary="Fixed")
        api.now = resolved["resolutions"][0]["response_expires_at"]
        trigger = checks.RESPONSE_FLAG

    def clock() -> int:
        return api.now

    discover = checks._candidates

    async def discover_then_write(database, kind, now):
        candidates = await discover(database, kind, now)
        if kind == trigger:
            _CHECK.assertEqual(len(candidates), 1)
            if change == "resolve":
                await succeeds(api, "first", change, 4, summary="Fixed")
            elif change == "confirm":
                await succeeds(api, "owner", change, 5)
            else:
                await succeeds(api, "admin", change, 4,
                                due_at=now + 60, reason="New target")
        return candidates

    monkeypatch.setattr(checks, "_candidates", discover_then_write)
    await checks.check_scheduled_complaints(api.database, clock)
    _CHECK.assertEqual(await _occurrences(api.database), [])


@pytest.mark.anyio
@pytest.mark.parametrize("change", ["resolve", "override-due", "confirm"])
async def test_workflow_retires_a_check_that_committed_first(
    api: WorkflowAPI, change: str,
):
    """Run 2563ad4f26d246598ff327b8c5e93f66 TASK-004 AC-004.

    Keep the closed occurrence but suppress it after the workflow wins.
    """
    started = await start_complaint(api)
    deadline = started["due_at"]
    trigger = checks.OVERDUE_ALERT
    api.now = deadline + 1
    if change == "confirm":
        resolved = await succeeds(api, "first", "resolve", 4, summary="Fixed")
        deadline = resolved["resolutions"][0]["response_expires_at"]
        api.now = deadline
        trigger = checks.RESPONSE_FLAG

    def clock() -> int:
        return api.now

    await checks.check_scheduled_complaints(api.database, clock)
    _CHECK.assertEqual(await _occurrences(api.database), [
        (trigger, deadline, None),
    ])
    open_inbox = (await api.get("admin", _INBOX)).json()
    _CHECK.assertEqual(open_inbox["unread_count"], 1)
    _CHECK.assertEqual([item["kind"] for item in open_inbox["items"]],
                       [trigger])

    if change == "confirm":
        await succeeds(api, "owner", change, 5)
    elif change == "resolve":
        await succeeds(api, "first", change, 4, summary="Fixed")
    else:
        await succeeds(api, "admin", change, 4,
                        due_at=api.now + 60, reason="New target")

    worker = Database(api.app.state.settings.database_path)
    try:
        for _attempt in range(2):
            lag = await checks.check_scheduled_complaints(worker, clock)
            _CHECK.assertIsNone(lag.overdue_lag_seconds)
            _CHECK.assertIsNone(lag.response_lag_seconds)
            closed_inbox = (await api.get("admin", _INBOX)).json()
            _CHECK.assertEqual(closed_inbox["items"], [])
            _CHECK.assertEqual(closed_inbox["unread_count"], 0)
    finally:
        await worker.close()
    _CHECK.assertEqual(await _occurrences(api.database), [
        (trigger, deadline, api.now),
    ])
