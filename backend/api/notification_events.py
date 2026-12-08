"""Persist private inbox events without opening or committing transactions."""

from uuid import uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection


async def write_notification_event(
    connection: AsyncConnection, *, recipient_id: str,
    complaint_reference: str, event_key: str, kind: str, created_at: int,
) -> None:
    """Append one event using the caller's transaction and trigger key."""
    await connection.execute(text("""
        INSERT INTO notification_event
            (id, recipient_id, complaint_reference, event_key, kind,
             created_at)
        VALUES (:id, :recipient, :reference, :key, :kind, :created_at)
    """), {
        "id": uuid4().hex, "recipient": recipient_id,
        "reference": complaint_reference, "key": event_key,
        "kind": kind, "created_at": created_at,
    })
