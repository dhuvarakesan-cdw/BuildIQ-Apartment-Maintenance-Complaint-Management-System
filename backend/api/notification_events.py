"""Persist and project inbox events inside caller-owned transactions."""

from typing import Literal
from uuid import uuid4

from sqlalchemy import and_, column, func, or_, select, table, text
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncConnection
from sqlalchemy.sql import Select

_EVENT = table("notification_event", *(column(field) for field in (
    "id", "recipient_id", "complaint_reference", "audience", "kind",
    "created_at", "read_at", "trigger_deadline_at", "closed_at",
)))
_ADMIN_READ = table("notification_admin_read", *(column(field) for field in (
    "event_id", "account_id", "read_at",
)))


def scoped_events(actor: RowMapping, references: Select) -> Select:
    """Project events that match both current scope and inbox audience."""
    event = _EVENT.c
    receipt = _ADMIN_READ.c
    audience = event.recipient_id == actor["id"]
    source = _EVENT
    read_at = event.read_at
    if actor["role"] == "admin":
        audience = or_(audience, event.audience == "admin")
        source = _EVENT.outerjoin(_ADMIN_READ, and_(
            receipt.event_id == event.id, receipt.account_id == actor["id"],
        ))
        read_at = func.coalesce(event.read_at, receipt.read_at)
    return select(
        event.id, event.kind, event.complaint_reference, event.created_at,
        event.audience, event.trigger_deadline_at, read_at.label("read_at"),
    ).select_from(source).where(
        audience, event.complaint_reference.in_(references),
        event.closed_at.is_(None),
    )


async def write_notification_event(
    connection: AsyncConnection, *, recipient_id: str | None = None,
    audience: Literal["admin"] | None = None,
    complaint_reference: str, event_key: str, kind: str, created_at: int,
    trigger_deadline_at: int | None = None,
) -> None:
    """Append one event using the caller's transaction and trigger key."""
    await connection.execute(text("""
        INSERT INTO notification_event
            (id, recipient_id, complaint_reference, event_key, kind,
             created_at, audience, trigger_deadline_at)
        VALUES (:id, :recipient, :reference, :key, :kind, :created_at,
                :audience, :deadline)
    """), {
        "id": uuid4().hex, "recipient": recipient_id,
        "reference": complaint_reference, "key": event_key,
        "audience": audience,
        "kind": kind, "created_at": created_at, "deadline": trigger_deadline_at,
    })


def open_scheduled_events(reference, kind: str):
    """Match current timed events, excluding ordinary inbox history."""
    event = _EVENT.c
    return and_(
        event.complaint_reference == reference, event.kind == kind,
        event.trigger_deadline_at.is_not(None), event.closed_at.is_(None),
    )


def has_open_scheduled_event(reference, kind: str):
    """Check for a live occurrence correlated to a complaint query."""
    return select(_EVENT.c.id).where(
        open_scheduled_events(reference, kind),
    ).exists()


async def close_scheduled_event(
    connection: AsyncConnection, reference: str, kind: str, now: int,
) -> None:
    """Retire an obsolete occurrence without deleting the event or receipts."""
    await connection.execute(_EVENT.update().where(
        open_scheduled_events(reference, kind),
    ).values(closed_at=now))


async def mark_event_read(
    connection: AsyncConnection, event: RowMapping, account_id: str, now: int,
) -> int:
    """Set the first read time for an event already scoped to the actor."""
    if event["read_at"] is not None:
        return event["read_at"]
    if event["audience"] == "admin":
        await connection.execute(_ADMIN_READ.insert().values(
            event_id=event["id"], account_id=account_id, read_at=now,
        ))
    else:
        await connection.execute(_EVENT.update().where(
            _EVENT.c.id == event["id"], _EVENT.c.recipient_id == account_id,
        ).values(read_at=now))
    return now
