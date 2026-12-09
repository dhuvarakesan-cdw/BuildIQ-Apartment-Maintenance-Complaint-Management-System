"""Expose private complaint threads and a current-scope inbox."""

from typing import Annotated, Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, Query, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import column, func, select, table, text, tuple_
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncConnection
from sqlalchemy.sql import Select

from .complaint_policy import (
    WorkflowClock,
    assignment,
    complaint,
    scoped_complaints,
)
from .dependencies import Db
from .errors import NotFound, error_responses
from .identity_access import Bearer, Policy, require_session
from .notification_events import mark_event_read, scoped_events


def _private_response(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(
    tags=["communication"], responses=error_responses(401, 403, 404, 503),
    dependencies=[Depends(_private_response)],
)
_MESSAGE = table("complaint_message", *(column(field) for field in (
    "complaint_reference", "id", "sender_id", "text", "created_at",
)))
_ACCOUNT = table("account", column("id"), column("name"), column("role"))
_COPY = {
    "complaint_submitted": "Your complaint was submitted.",
    "complaint_assigned": "A complaint was assigned to you.",
    "complaint_status_changed": "Your complaint status changed.",
    "complaint_overdue": "A complaint is overdue.",
    "complaint_response_expired": "A complaint needs management review.",
}
PageSize = Annotated[int, Query(ge=1, le=100)]
MessageCursor = Annotated[int | None, Query(ge=1, le=2**63 - 1)]
EventCursor = Annotated[
    str | None, Query(pattern=r"^[0-9]{1,18}:[0-9a-f]{32}$"),
]


class MessageInput(BaseModel):
    """Require bounded plain text; reject client-supplied sender data."""

    model_config = ConfigDict(extra="forbid")
    text: str = Field(max_length=4000)

    @field_validator("text")
    @classmethod
    def validate_text(cls, value: str) -> str:
        """Reject whitespace-only messages and embedded NUL characters."""
        if not value.strip() or "\x00" in value:
            raise ValueError("A nonblank plain-text message is required.")
        return value


class SenderView(BaseModel):
    """Expose only the sender's display name and role."""

    name: str
    role: Literal["admin", "resident", "staff"]


class MessageView(BaseModel):
    """Return a message with its session-derived sender and server time."""

    id: int
    text: str
    sender: SenderView
    created_at: int


class ThreadPage(BaseModel):
    """Return a chronological slice and the cursor for older messages."""

    items: list[MessageView]
    next_before: int | None


class NotificationView(BaseModel):
    """Return safe copy and a link under the current complaint scope."""

    id: str
    kind: str
    created_at: int
    complaint_reference: str
    message: str
    href: str
    read_at: int | None
    trigger_deadline_at: int | None = None


class InboxPage(BaseModel):
    """Return newest events first and the unread total across all pages."""

    items: list[NotificationView]
    unread_count: int
    next_before: str | None


def _communication_scope(actor: RowMapping) -> Select:
    query = scoped_complaints(actor)
    if actor["role"] == "staff":
        query = query.where(assignment.c.declined_at.is_(None))
    return query.with_only_columns(complaint.c.reference)


async def _require_thread(
    connection: AsyncConnection, actor: RowMapping, reference: str,
) -> None:
    scope = _communication_scope(actor).where(
        complaint.c.reference == reference,
    )
    if (await connection.scalar(scope)) is None:
        raise NotFound


@router.get("/complaints/{reference}/messages", response_model=ThreadPage)
async def list_messages(
    reference: str, database: Db, bearer: Bearer, policy: Policy,
    limit: PageSize = 50, before: MessageCursor = None,
) -> ThreadPage:
    """Read current participants' messages in stable insertion order."""
    async with database.transaction() as connection:
        actor, _ = await require_session(connection, bearer, policy)
        await _require_thread(connection, actor, reference)
        message = _MESSAGE.c
        sender = _ACCOUNT.c
        query = select(
            message.id, message.text, message.created_at,
            sender.name, sender.role,
        ).select_from(_MESSAGE.join(
            _ACCOUNT, message.sender_id == sender.id,
        )).where(message.complaint_reference == reference)
        if before is not None:
            query = query.where(message.id < before)
        result = await connection.execute(
            query.order_by(message.id.desc()).limit(limit + 1),
        )
        rows = result.mappings().all()
    return ThreadPage(
        items=[MessageView(
            id=row["id"], text=row["text"], created_at=row["created_at"],
            sender=SenderView(name=row["name"], role=row["role"]),
        ) for row in reversed(rows[:limit])],
        next_before=rows[limit - 1]["id"] if len(rows) > limit else None,
    )


@router.post(
    "/complaints/{reference}/messages", response_model=MessageView,
    status_code=201,
)
async def post_message(
    reference: str, payload: MessageInput, database: Db, bearer: Bearer,
    policy: Policy, clock: WorkflowClock,
) -> MessageView:
    """Append a message after checking scope in the write transaction."""
    async with database.transaction(write=True) as connection:
        actor, _ = await require_session(connection, bearer, policy)
        await _require_thread(connection, actor, reference)
        now = clock()
        result = await connection.execute(text("""
            INSERT INTO complaint_message
                (complaint_reference, id, sender_id, text, created_at)
            SELECT :reference, COALESCE(MAX(id), 0) + 1,
                   :sender, :text, :created_at
            FROM complaint_message WHERE complaint_reference = :reference
            RETURNING id
        """), {
            "reference": reference, "sender": actor["id"],
            "text": payload.text, "created_at": now,
        })
        return MessageView(
            id=result.scalar_one(), text=payload.text, created_at=now,
            sender=SenderView(name=actor["name"], role=actor["role"]),
        )


def _notification_view(
    row: RowMapping, read_at: int | None = None,
) -> NotificationView:
    reference = row["complaint_reference"]
    return NotificationView(
        id=row["id"], kind=row["kind"], created_at=row["created_at"],
        complaint_reference=reference,
        message=_COPY.get(row["kind"], "A complaint has an update."),
        href=f"/complaints/{quote(reference, safe='')}",
        read_at=row["read_at"] if read_at is None else read_at,
        trigger_deadline_at=row["trigger_deadline_at"],
    )


@router.get("/notifications", response_model=InboxPage)
async def list_notifications(
    database: Db, bearer: Bearer, policy: Policy,
    limit: PageSize = 50, before: EventCursor = None,
) -> InboxPage:
    """Poll scoped events and unread totals without changing storage."""
    async with database.transaction() as connection:
        actor, _ = await require_session(connection, bearer, policy)
        events = scoped_events(actor, _communication_scope(actor)).subquery()
        event = events.c
        result = await connection.execute(
            select(func.count()).select_from(events).where(
                event.read_at.is_(None),
            ),
        )
        unread_count = result.scalar_one()
        query = select(events)
        if before is not None:
            timestamp, event_id = before.split(":", 1)
            query = query.where(
                tuple_(event.created_at, event.id)
                < tuple_(int(timestamp), event_id),
            )
        result = await connection.execute(query.order_by(
            event.created_at.desc(), event.id.desc(),
        ).limit(limit + 1))
        rows = result.mappings().all()
    items = [_notification_view(row) for row in rows[:limit]]
    return InboxPage(
        items=items, unread_count=unread_count,
        next_before=(
            f"{items[-1].created_at}:{items[-1].id}"
            if len(rows) > limit else None
        ),
    )


@router.patch(
    "/notifications/{event_id}/read", response_model=NotificationView,
)
async def read_notification(
    event_id: str, database: Db, bearer: Bearer, policy: Policy,
    clock: WorkflowClock,
) -> NotificationView:
    """Mark an authorized event read once for the current account."""
    async with database.transaction(write=True) as connection:
        actor, _ = await require_session(connection, bearer, policy)
        events = scoped_events(actor, _communication_scope(actor))
        result = await connection.execute(events.where(
            events.selected_columns.id == event_id,
        ))
        row = result.mappings().one_or_none()
        if row is None:
            raise NotFound
        read_at = await mark_event_read(connection, row, actor["id"], clock())
        return _notification_view(row, read_at)
