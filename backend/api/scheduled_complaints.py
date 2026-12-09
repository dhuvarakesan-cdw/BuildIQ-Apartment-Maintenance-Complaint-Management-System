"""Persist complaint time triggers independently of HTTP traffic."""

from asyncio import sleep
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from functools import partial
from sqlite3 import SQLITE_BUSY, SQLITE_LOCKED
from typing import TypeVar
from uuid import uuid4

from sqlalchemy import select
from sqlalchemy.exc import OperationalError

from api.complaint_policy import (
    complaint,
    overdue,
    resolution,
    response_expired,
    workflow_time,
)
from api.db import Database
from api.notification_events import (
    has_open_scheduled_event,
    write_notification_event,
)

OVERDUE_ALERT = "complaint_overdue"
RESPONSE_FLAG = "complaint_response_expired"
_BATCH_SIZE = 100
_RETRY_DELAYS = (0.05, 0.15)
_Result = TypeVar("_Result")


@dataclass
class ComplaintCheckLag:
    """Summarize committed writes without exposing record identifiers."""

    overdue_lag_seconds: int | None = None
    response_lag_seconds: int | None = None


def _eligible(kind: str, now: int):
    reference = complaint.c.reference
    pending = ~has_open_scheduled_event(reference, kind)
    if kind == OVERDUE_ALERT:
        return select(reference, complaint.c.due_at.label("deadline")).where(
            overdue(now), pending,
        )
    return select(
        reference, resolution.c.response_expires_at.label("deadline"),
        resolution.c.id.label("occurrence"),
    ).select_from(complaint.join(resolution, (
        resolution.c.complaint_reference == reference
    ))).where(
        resolution.c.ended_at.is_(None), response_expired(now), pending,
    )


async def _retry_sqlite(
    operation: Callable[[], Awaitable[_Result]],
) -> _Result:
    delays = (*_RETRY_DELAYS, None)
    for delay in delays:
        try:
            return await operation()
        except OperationalError as error:
            code = getattr(error.orig, "sqlite_errorcode", 0)
            if (
                delay is None
                or (code & 255) not in (SQLITE_BUSY, SQLITE_LOCKED)
            ):
                raise
        await sleep(delay)
    raise AssertionError("SQLite retry loop exited without a result.")


async def _candidates(database: Database, kind: str, now: int) -> list[str]:
    async with database.transaction() as connection:
        rows = await connection.execute(_eligible(kind, now).order_by(
            "deadline", complaint.c.reference,
        ).limit(_BATCH_SIZE))
        return list(rows.scalars())


async def _persist_candidate(
    database: Database, kind: str, reference: str, clock: Callable[[], int],
) -> int | None:
    async with database.transaction(write=True) as connection:
        now = clock()
        rows = await connection.execute(_eligible(kind, now).where(
            complaint.c.reference == reference,
        ))
        current = rows.mappings().one_or_none()
        if current is None:
            return None
        occurrence = (
            uuid4().hex if kind == OVERDUE_ALERT else current["occurrence"]
        )
        deadline = current["deadline"]
        await write_notification_event(
            connection, audience="admin", complaint_reference=reference,
            event_key=f"scheduled:{kind}:{occurrence}", kind=kind,
            created_at=now, trigger_deadline_at=deadline,
        )
    return now - deadline


async def _run_kind(
    database: Database, kind: str, clock: Callable[[], int],
) -> int | None:
    async def discover() -> list[str]:
        return await _candidates(database, kind, clock())

    lags = []
    for reference in await _retry_sqlite(discover):
        lag = await _retry_sqlite(partial(
            _persist_candidate, database, kind, reference, clock,
        ))
        if lag is not None:
            lags.append(lag)
    return max(lags, default=None)


async def check_scheduled_complaints(
    database: Database, clock: Callable[[], int] = workflow_time,
) -> ComplaintCheckLag:
    """Process a bounded batch per trigger from persisted current state."""
    return ComplaintCheckLag(
        overdue_lag_seconds=await _run_kind(database, OVERDUE_ALERT, clock),
        response_lag_seconds=await _run_kind(database, RESPONSE_FLAG, clock),
    )
