"""Enforce complaint intake roles and reusable complaint read scope."""

from typing import Literal

from fastapi.exceptions import RequestValidationError
from sqlalchemy import column, func, select, table
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncConnection
from sqlalchemy.sql import Select

from .errors import Forbidden, NotFound
from .identity_service import load_account

Channel = Literal["Portal", "Phone", "In person"]

complaint = table("complaint", *(column(field) for field in (
    "reference", "subject_id", "submitted_by", "unit_id", "channel", "title",
    "description", "location", "category_id", "category_name", "priority_id",
    "priority_name", "target_seconds", "submitted_at", "due_at", "status",
)))
complaint_history = table("complaint_history", *(column(field) for field in (
    "id", "complaint_reference", "actor_id", "from_status", "to_status",
    "occurred_at",
)))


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
    updated_at = func.coalesce(latest_event, complaint.c.submitted_at)
    query = select(complaint, updated_at.label("updated_at"))
    if actor["role"] == "resident":
        return query.where(complaint.c.subject_id == actor["id"])
    if actor["role"] == "admin":
        return query
    raise Forbidden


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
