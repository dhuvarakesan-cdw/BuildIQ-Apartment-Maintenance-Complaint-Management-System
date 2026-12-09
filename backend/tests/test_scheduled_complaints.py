"""Verify durable complaint checks against real workflow writes."""

import asyncio
from unittest import TestCase

import pytest
from test_workflow import WorkflowAPI, _start, _succeeds, anyio_backend, api

from api import scheduled_complaints as checks
from api.db import Database

__all__ = ["anyio_backend", "api"]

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

    Concurrent and restarted workers create one alert or flag per episode.
    """
    started = await _start(api)
    due = started["due_at"]
    api.now = due
    path = api.app.state.settings.database_path

    def clock() -> int:
        return api.now

    await checks.check_scheduled_complaints(api.database, clock)
    _CHECK.assertEqual(await _occurrences(api.database), [])
    api.now += 1
    worker = Database(path)
    try:
        lags = await asyncio.gather(
            checks.check_scheduled_complaints(worker, clock),
            checks.check_scheduled_complaints(api.database, clock),
        )
        _CHECK.assertCountEqual(
            [lag.overdue_lag_seconds for lag in lags], [None, 1],
        )
    finally:
        await worker.close()
    resolved = await _succeeds(api, "first", "resolve", 4, summary="Fixed")
    resolution_time = api.now
    expires = resolved["resolutions"][0]["response_expires_at"]
    api.now = expires

    restarted = Database(path)
    try:
        lags = await asyncio.gather(
            checks.check_scheduled_complaints(restarted, clock),
            checks.check_scheduled_complaints(api.database, clock),
        )
        _CHECK.assertCountEqual(
            [lag.response_lag_seconds for lag in lags], [None, 0],
        )
        await checks.check_scheduled_complaints(restarted, clock)
        current = (await api.get("admin")).json()
        _CHECK.assertEqual((current["status"], current["revision"]),
                           ("Resolved", resolved["revision"]))
        flag, = (await api.get("admin", _INBOX)).json()["items"]
        _CHECK.assertEqual(flag["kind"], checks.RESPONSE_FLAG)
        _CHECK.assertEqual(flag["trigger_deadline_at"], expires)
        for actor in ("owner", "first"):
            inbox = (await api.get(actor, _INBOX)).json()
            _CHECK.assertNotIn(
                flag["id"], [item["id"] for item in inbox["items"]],
            )

        await _succeeds(api, "owner", "more-work", 5, reason="Leak returned")
        inbox = (await api.get("admin", _INBOX)).json()
        _CHECK.assertEqual(inbox["items"], [])
        for _attempt in range(2):
            await checks.check_scheduled_complaints(restarted, clock)
        _CHECK.assertEqual(await _occurrences(api.database), [
            (checks.OVERDUE_ALERT, due, resolution_time),
            (checks.RESPONSE_FLAG, expires, expires),
            (checks.OVERDUE_ALERT, due, None),
        ])
    finally:
        await restarted.close()


@pytest.mark.anyio
@pytest.mark.parametrize("change", ["resolve", "override-due", "confirm"])
async def test_check_revalidates_after_discovery(api, monkeypatch, change):
    """Run 2563ad4f26d246598ff327b8c5e93f66 TASK-002 AC-002.

    A winning workflow write invalidates a scheduler's stale discovery.
    """
    started = await _start(api)
    api.now = started["due_at"] + 1
    trigger = checks.OVERDUE_ALERT
    if change == "confirm":
        resolved = await _succeeds(api, "first", "resolve", 4, summary="Fixed")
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
                await _succeeds(api, "first", change, 4, summary="Fixed")
            elif change == "confirm":
                await _succeeds(api, "owner", change, 5)
            else:
                await _succeeds(api, "admin", change, 4,
                                due_at=now + 60, reason="New target")
        return candidates

    monkeypatch.setattr(checks, "_candidates", discover_then_write)
    await checks.check_scheduled_complaints(api.database, clock)
    _CHECK.assertEqual(await _occurrences(api.database), [])
