"""Commit complaint intake and replay committed submissions atomically."""

import json
from collections.abc import Callable
from dataclasses import dataclass
from hashlib import sha256
from typing import Annotated
from uuid import uuid4

from fastapi.security import HTTPAuthorizationCredentials
from pydantic import StringConstraints
from sqlalchemy import column, select, table
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncConnection
from sqlalchemy.sql.selectable import TableClause

from .attachments import AttachmentView, UploadBatch, list_attachments
from .complaint_policy import (
    Channel,
    complaint,
    complaint_history,
    invalid_field,
    require_complaint,
    require_intake_role,
    resolve_intake_subject,
)
from .db import Database
from .errors import Conflict
from .identity_access import IdentitySettings, require_session
from .notification_events import write_notification_event
from .schemas import Command, Identifier, Name

maintenance_category = table(
    "maintenance_category", column("id"), column("name"), column("active"),
)
maintenance_priority = table(
    "maintenance_priority", column("id"), column("name"),
    column("active"), column("target_seconds"),
)
_SUBMITTED = "Submitted"
_RETRY = table("complaint_retry", *(column(field) for field in (
    "actor_id", "retry_key", "request_digest", "complaint_reference",
)))



class IntakeCommand(Command):
    """Capture normalized content and assisted intake fields only."""

    title: Name
    description: Annotated[str, StringConstraints(
        strip_whitespace=True, min_length=1, max_length=8000,
    )]
    category_id: Identifier
    priority_id: Identifier
    location: Name
    channel: Channel = "Portal"
    subject_id: Identifier | None = None


@dataclass(frozen=True)
class SubmissionResult:
    """Return the committed record and its authorized projection scope."""

    row: RowMapping
    include_actor_ids: bool
    replayed: bool
    attachments: list[AttachmentView] | None


async def _select_option(
    connection: AsyncConnection, source: TableClause, option_id: str,
    field: str,
) -> RowMapping:
    query = select(source).where(
        source.c.id == option_id, source.c.active == 1,
    )
    row = (await connection.execute(query)).mappings().one_or_none()
    if row is None:
        raise invalid_field(field)
    return row


async def _record_submission(
    connection: AsyncConnection, actor: RowMapping, subject: RowMapping,
    payload: IntakeCommand, retry_key: str, digest: str,
    clock: Callable[[], int],
) -> RowMapping:
    category = await _select_option(
        connection, maintenance_category, payload.category_id, "category_id",
    )
    priority = await _select_option(
        connection, maintenance_priority, payload.priority_id, "priority_id",
    )
    reference = f"CMP-{uuid4().hex}"
    submitted_at = clock()
    target = priority["target_seconds"]
    values = payload.model_dump(exclude={"subject_id"})
    values.update(
        reference=reference, subject_id=subject["id"],
        submitted_by=actor["id"],
        unit_id=subject["unit_id"], category_name=category["name"],
        priority_name=priority["name"], target_seconds=target,
        submitted_at=submitted_at, due_at=submitted_at + target,
        status=_SUBMITTED,
    )
    statement = complaint.insert().values(**values).returning(
        *complaint.c, complaint.c.submitted_at.label("updated_at"),
    )
    row = (await connection.execute(statement)).mappings().one()
    history_id = uuid4().hex
    await connection.execute(complaint_history.insert().values(
        id=history_id, complaint_reference=reference, actor_id=actor["id"],
        to_status=_SUBMITTED, occurred_at=submitted_at,
    ))
    await write_notification_event(
        connection, recipient_id=subject["id"], complaint_reference=reference,
        event_key=history_id, kind="complaint_submitted",
        created_at=submitted_at,
    )
    await connection.execute(_RETRY.insert().values(
        actor_id=actor["id"], retry_key=retry_key, request_digest=digest,
        complaint_reference=reference,
    ))
    return row


async def submit_intake(
    database: Database, bearer: HTTPAuthorizationCredentials | None,
    policy: IdentitySettings, payload: IntakeCommand, retry_key: str,
    batch: UploadBatch, clock: Callable[[], int],
) -> SubmissionResult:
    """Authorize intake, serialize duplicate retries, and commit all writes."""
    intent = payload.model_dump(mode="json")
    if batch.files:
        intent["attachments"] = [upload.intent() for upload in batch.files]
    canonical = json.dumps(intent, sort_keys=True)
    digest = sha256(canonical.encode()).hexdigest()
    async with database.transaction(write=True) as connection:
        actor, _ = await require_session(connection, bearer, policy)
        require_intake_role(actor)
        query = select(_RETRY).where(
            _RETRY.c.actor_id == actor["id"], _RETRY.c.retry_key == retry_key,
        )
        existing = (await connection.execute(query)).mappings().one_or_none()
        if existing is not None and existing["request_digest"] != digest:
            raise Conflict
        subject = await resolve_intake_subject(
            connection, actor, payload.channel, payload.subject_id,
        )
        if existing is not None:
            row = await require_complaint(
                connection, actor, existing["complaint_reference"],
            )
        else:
            row = await _record_submission(
                connection, actor, subject, payload, retry_key, digest,
                clock,
            )
            await batch.publish(connection, row["reference"], actor["id"])
        attachments = None
        if batch.files:
            attachments = await list_attachments(
                connection, batch.root, actor, row["reference"],
            )
        return SubmissionResult(
            row, include_actor_ids=actor["role"] == "admin",
            replayed=existing is not None, attachments=attachments,
        )
