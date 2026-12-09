"""Enforce complaint intake roles and reusable complaint read scope."""

from collections.abc import Callable
from time import time
from typing import Annotated, Literal

from fastapi import Depends
from fastapi.exceptions import RequestValidationError
from sqlalchemy import and_, column, func, or_, select, table, text
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncConnection
from sqlalchemy.sql import Select

from .errors import Conflict, Forbidden, NotFound
from .identity_service import load_account

Channel = Literal["Portal", "Phone", "In person"]
QueueView = Literal["active", "completed", "overdue", "follow-up"]
ACTIVE_STATUSES = (
    "Submitted", "Under Review", "Assigned", "Accepted", "In Progress",
    "On Hold",
)
COMPLETED_STATUSES = ("Resolved", "Closed")

complaint = table("complaint", *(column(field) for field in (
    "reference", "subject_id", "submitted_by", "unit_id", "channel", "title",
    "description", "location", "category_id", "category_name", "priority_id",
    "priority_name", "target_seconds", "submitted_at", "due_at", "status",
)))
complaint_history = table("complaint_history", *(column(field) for field in (
    "id", "complaint_reference", "actor_id", "from_status", "to_status",
    "occurred_at",
)))
workflow_state = table("complaint_workflow", *(column(field) for field in (
    "complaint_reference", "revision", "updated_at",
)))
workflow_event = table("complaint_workflow_event", *(column(field) for field in (
    "id", "complaint_reference", "revision", "actor_id", "command",
    "occurred_at", "note", "note_shared",
)))
assignment = table("complaint_assignment", *(column(field) for field in (
    "id", "complaint_reference", "staff_id", "declined_at", "ended_at",
)))
resolution = table("complaint_resolution", *(column(field) for field in (
    "id", "complaint_reference", "response_expires_at", "ended_at",
)))


def workflow_time() -> int:
    """Return the current workflow clock in epoch seconds."""
    return int(time())


def get_workflow_clock() -> Callable[[], int]:
    """Supply a clock evaluated after acquiring the transaction lock."""
    return workflow_time


WorkflowClock = Annotated[Callable[[], int], Depends(get_workflow_clock)]


def overdue(now: int):
    """Match active complaints whose current deadline has passed."""
    return and_(complaint.c.status.in_(ACTIVE_STATUSES),
                complaint.c.due_at < now)


def current_active_ownership(ownership, status, staff_id):
    """Match active work currently owned by the given staff account."""
    return and_(
        ownership.staff_id == staff_id,
        ownership.ended_at.is_(None),
        ownership.declined_at.is_(None),
        status.in_(ACTIVE_STATUSES),
    )


def visible_workflow_note(actor: RowMapping):
    """Match shared notes and internal notes the actor may read."""
    notes = workflow_event.c
    if actor["role"] == "admin":
        return notes.note.is_not(None)
    shared = notes.note_shared == 1
    if actor["role"] == "staff":
        shared = or_(shared, notes.actor_id == actor["id"])
    return and_(notes.note.is_not(None), shared)


def response_expired(now: int):
    """Match only the current, expired resolution of unresolved review."""
    return and_(complaint.c.status == "Resolved", resolution.c.id.is_not(None),
                resolution.c.response_expires_at <= now)


def invalid_field(field: str) -> RequestValidationError:
    """Point a safe validation error at the rejected field."""
    return RequestValidationError([{
        "loc": ("body", field), "type": "value_error",
    }])


def require_intake_role(actor: RowMapping) -> None:
    """Limit intake to residents and administrators."""
    if actor["role"] not in {"admin", "resident"}:
        raise Forbidden


async def resolve_intake_subject(
    connection: AsyncConnection, actor: RowMapping, channel: Channel,
    subject_id: str | None,
) -> RowMapping:
    """Resolve a currently verified subject without trusting unit input."""
    require_intake_role(actor)
    if actor["role"] == "resident":
        if channel != "Portal":
            raise invalid_field("channel")
        if subject_id is not None:
            raise invalid_field("subject_id")
        subject = actor
    else:
        if channel == "Portal":
            raise invalid_field("channel")
        if subject_id is None:
            raise invalid_field("subject_id")
        try:
            subject = await load_account(connection, subject_id)
        except NotFound as exc:
            raise invalid_field("subject_id") from exc
    if (
        subject["role"] != "resident" or subject["state"] == "deactivated"
        or subject["occupancy_id"] is None
    ):
        raise invalid_field("subject_id")
    return subject


def scoped_complaints(actor: RowMapping) -> Select:
    """Build a complaint query restricted to records the actor can read."""
    latest_event = select(func.max(complaint_history.c.occurred_at)).where(
        complaint_history.c.complaint_reference == complaint.c.reference,
    ).scalar_subquery()
    source = complaint.outerjoin(workflow_state, (
        workflow_state.c.complaint_reference == complaint.c.reference
    )).outerjoin(assignment, and_(
        assignment.c.complaint_reference == complaint.c.reference,
        assignment.c.ended_at.is_(None),
    )).outerjoin(resolution, and_(
        resolution.c.complaint_reference == complaint.c.reference,
        resolution.c.ended_at.is_(None),
    ))
    updated_at = func.coalesce(
        workflow_state.c.updated_at, latest_event, complaint.c.submitted_at,
    )
    query = select(
        complaint, updated_at.label("updated_at"),
        func.coalesce(workflow_state.c.revision, 0).label("revision"),
        assignment.c.id.label("assignment_id"), assignment.c.staff_id,
        assignment.c.declined_at,
        resolution.c.id.label("resolution_id"),
        resolution.c.response_expires_at,
    ).select_from(source)
    if actor["role"] == "resident":
        return query.where(complaint.c.subject_id == actor["id"])
    if actor["role"] == "admin":
        return query
    if actor["role"] == "staff":
        return query.where(assignment.c.staff_id == actor["id"])
    raise Forbidden


def filter_queue(query: Select, role: str, view: QueueView, now: int) -> Select:
    """Apply current-work predicates without widening complaint scope."""
    if view == "follow-up":
        if role != "admin":
            raise Forbidden
        return query.where(or_(
            and_(complaint.c.status == "Assigned",
                 assignment.c.declined_at.is_not(None)),
            response_expired(now),
        ))
    if view == "completed":
        return query.where(complaint.c.status.in_(COMPLETED_STATUSES))
    if role == "staff":
        query = query.where(assignment.c.declined_at.is_(None))
    return query.where(
        overdue(now) if view == "overdue"
        else complaint.c.status.in_(ACTIVE_STATUSES),
    )


async def advance_revision(
    connection: AsyncConnection, row: RowMapping, expected: int, now: int,
) -> int:
    """Advance a checked complaint revision inside its write transaction."""
    if row["revision"] != expected:
        raise Conflict
    revision = expected + 1
    await connection.execute(text("""
        INSERT INTO complaint_workflow VALUES (:reference, :revision, :now)
        ON CONFLICT (complaint_reference) DO UPDATE SET
            revision = excluded.revision, updated_at = excluded.updated_at
    """), {"reference": row["reference"], "revision": revision, "now": now})
    return revision


async def require_complaint(
    connection: AsyncConnection, actor: RowMapping, reference: str,
) -> RowMapping:
    """Return an authorized complaint or conceal its existence."""
    query = scoped_complaints(actor).where(complaint.c.reference == reference)
    result = await connection.execute(query)
    row = result.mappings().one_or_none()
    if row is None:
        raise NotFound
    return row
