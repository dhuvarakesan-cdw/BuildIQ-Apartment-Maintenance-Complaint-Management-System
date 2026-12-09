"""Authorize and commit complaint lifecycle commands as a single unit."""

from dataclasses import dataclass
from enum import StrEnum
from typing import Annotated
from uuid import uuid4

from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, Field, StringConstraints, ValidationError
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy import case, null, select, text
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncConnection

from .attachments import COMPLETION_PURPOSE, UploadBatch
from .audit import record_audit
from .complaint_policy import (
    ACTIVE_STATUSES,
    advance_revision,
    complaint,
    complaint_history,
    invalid_field,
    visible_workflow_note,
    workflow_event,
)
from .errors import Conflict, Forbidden, NotFound, Unavailable
from .notification_events import (
    close_scheduled_event,
    write_notification_event,
)
from .scheduled_complaints import OVERDUE_ALERT, RESPONSE_FLAG
from .schemas import Command, Identifier
from .staff import eligible_staff

_WorkText = Annotated[str, StringConstraints(
    strip_whitespace=True, min_length=1, max_length=8000,
)]
_StaffWork = ("Accepted", "In Progress", "On Hold")


class WorkflowSettings(BaseSettings):
    """Use a provisioned response window, not a prototype default."""

    model_config = SettingsConfigDict(env_prefix="APP_WORKFLOW_", frozen=True)

    response_window_seconds: int | None = Field(default=None, gt=0, le=2**31)


class Action(StrEnum):
    """Identify supported lifecycle commands."""

    REVIEW = "review"
    ASSIGN = "assign"
    REASSIGN = "reassign"
    REJECT = "reject"
    ACCEPT = "accept"
    DECLINE = "decline"
    START = "start"
    HOLD = "hold"
    RESUME = "resume"
    RESOLVE = "resolve"
    PROGRESS_NOTE = "progress-note"
    CONFIRM = "confirm"
    MORE_WORK = "more-work"
    ADMIN_CLOSE = "admin-close"
    OVERRIDE_DUE = "override-due"
    NOTE_VISIBILITY = "note-visibility"


class RevisionCommand(Command):
    """Require the complaint revision observed before attempting a write."""

    expected_revision: Annotated[int, Field(strict=True, ge=0, lt=2**63 - 1)]


class ReasonCommand(RevisionCommand):
    """Require a nonblank decision reason."""

    reason: _WorkText


class AssignCommand(RevisionCommand):
    """Name the specific worker chosen by the administrator."""

    staff_id: Identifier


class ReassignCommand(AssignCommand, ReasonCommand):
    """Require a new worker and a reason to retire the old assignment."""


class DueCommand(ReasonCommand):
    """Change the deadline using a UTC epoch timestamp and a reason."""

    due_at: Annotated[int, Field(strict=True, gt=0, le=253_402_300_799)]


class NoteCommand(RevisionCommand):
    """Capture an internal progress note."""

    note: _WorkText


class ResolveCommand(RevisionCommand):
    """Require a public summary and indicate any intended image upload."""

    summary: _WorkText
    note: _WorkText | None = None
    completion_image: Annotated[bool, Field(strict=True)] = False


class NoteVisibilityCommand(RevisionCommand):
    """Change visibility of exactly one progress or resolution note."""

    note_id: Identifier
    shared: Annotated[bool, Field(strict=True)]


@dataclass(frozen=True)
class _Rule:
    role: str
    states: tuple[str, ...]
    target: str | None = None
    schema: type[RevisionCommand] = RevisionCommand


_RULES = {
    Action.REVIEW: _Rule("admin", ("Submitted",), "Under Review"),
    Action.ASSIGN: _Rule("admin", ("Under Review",), "Assigned",
                         AssignCommand),
    Action.REASSIGN: _Rule("admin", ("Assigned", *_StaffWork), "Assigned",
                           ReassignCommand),
    Action.REJECT: _Rule("admin", ("Submitted", "Under Review"), "Rejected",
                          ReasonCommand),
    Action.ACCEPT: _Rule("staff", ("Assigned",), "Accepted"),
    Action.DECLINE: _Rule("staff", ("Assigned",), schema=ReasonCommand),
    Action.START: _Rule("staff", ("Accepted",), "In Progress"),
    Action.HOLD: _Rule("staff", ("In Progress",), "On Hold", ReasonCommand),
    Action.RESUME: _Rule("staff", ("On Hold",), "In Progress"),
    Action.RESOLVE: _Rule("staff", ("In Progress",), "Resolved",
                          ResolveCommand),
    Action.PROGRESS_NOTE: _Rule("staff", _StaffWork, schema=NoteCommand),
    Action.CONFIRM: _Rule("resident", ("Resolved",), "Closed"),
    Action.MORE_WORK: _Rule("resident", ("Resolved",), "Under Review",
                            ReasonCommand),
    Action.ADMIN_CLOSE: _Rule("admin", ("Resolved",), "Closed", ReasonCommand),
    Action.OVERRIDE_DUE: _Rule("admin", ACTIVE_STATUSES, schema=DueCommand),
    Action.NOTE_VISIBILITY: _Rule("internal", (), schema=NoteVisibilityCommand),
}


class ResolutionView(BaseModel):
    """Expose only the approved summary and occurrence timing."""

    id: str
    summary: str
    resolved_at: int
    response_expires_at: int
    ended_at: int | None = None


class NoteView(BaseModel):
    """Expose a note only in scope, with internal fields scoped separately."""

    id: str
    note: str
    occurred_at: int
    shared: bool
    actor_id: str | None = None


class DecisionView(BaseModel):
    """Represent private operational decisions for administrators."""

    command: Action
    actor_id: str
    occurred_at: int
    reason: str | None = None


def parse_action(action: Action, data: str | bytes) -> RevisionCommand:
    """Validate the exact fields permitted for the selected command."""
    try:
        return _RULES[action].schema.model_validate_json(data)
    except ValidationError as exc:
        errors = [
            {**error, "loc": ("body", *error["loc"])}
            for error in exc.errors(include_input=False)
        ]
        raise RequestValidationError(errors) from exc


def require_action_role(action: Action, role: str) -> None:
    """Deny roles that cannot invoke the action in any state."""
    required = _RULES[action].role
    if required == "internal":
        if role not in {"admin", "staff"}:
            raise Forbidden
    elif role != required:
        raise Forbidden


def authorize_action(
    action: Action, row: RowMapping, actor: RowMapping, now: int,
) -> None:
    """Enforce role, current ownership, state, and expiry eligibility."""
    rule = _RULES[action]
    role = actor["role"]
    require_action_role(action, role)
    if role == "staff" and (
        row["staff_id"] != actor["id"] or row["declined_at"] is not None
    ):
        raise Forbidden
    if rule.states and row["status"] not in rule.states:
        raise Conflict
    if action in {Action.CONFIRM, Action.MORE_WORK, Action.ADMIN_CLOSE}:
        if row["resolution_id"] is None:
            raise Conflict
        if action == Action.ADMIN_CLOSE and row["response_expires_at"] > now:
            raise Conflict


async def _new_assignment(
    connection: AsyncConnection, row: RowMapping, values: dict, staff_id: str,
    action: Action,
) -> None:
    if action == Action.REASSIGN:
        if row["assignment_id"] is None or staff_id == row["staff_id"]:
            raise Conflict
    elif row["assignment_id"] is not None:
        raise Conflict
    if not await eligible_staff(connection, staff_id):
        raise invalid_field("staff_id")
    await _retire_assignment(connection, values)
    await connection.execute(text("""
        INSERT INTO complaint_assignment (id, complaint_reference, staff_id,
            former_staff_id, assigned_by, assigned_at)
        VALUES (:event, :reference, :staff_id, :former_staff_id, :actor, :now)
    """), {**values, "staff_id": staff_id, "former_staff_id": row["staff_id"]})
    await write_notification_event(
        connection, recipient_id=staff_id, complaint_reference=row["reference"],
        event_key=values["event"], kind="complaint_assigned",
        created_at=values["now"],
    )


async def _retire_assignment(connection: AsyncConnection, values: dict) -> None:
    await connection.execute(text("""
        UPDATE complaint_assignment SET ended_at = :now
        WHERE id = :assignment AND ended_at IS NULL
    """), values)


async def _resolve(
    connection: AsyncConnection, values: dict, payload: ResolveCommand,
    batch: UploadBatch, settings: WorkflowSettings,
) -> str | None:
    window = settings.response_window_seconds
    if window is None:
        raise Unavailable
    if payload.completion_image != bool(batch.files):
        raise invalid_field("completion_image")
    attachments = await batch.publish(
        connection, values["reference"], values["actor"],
        purpose=COMPLETION_PURPOSE, visibility="private",
    )
    attachment_id = attachments[0].id if attachments else None
    await connection.execute(text("""
        INSERT INTO complaint_resolution (id, complaint_reference,
            assignment_id, summary, resolved_at, response_expires_at,
            attachment_id)
        VALUES (:event, :reference, :assignment, :summary, :now, :expires,
            :attachment_id)
    """), {**values, "summary": payload.summary,
           "expires": values["now"] + window, "attachment_id": attachment_id})
    return attachment_id


async def _share_note(
    connection: AsyncConnection, values: dict, payload: NoteVisibilityCommand,
    role: str,
) -> dict:
    params = {**values, "note_id": payload.note_id, "shared": payload.shared}
    query = await connection.execute(text("""
        SELECT actor_id, note_shared FROM complaint_workflow_event
        WHERE id = :note_id AND complaint_reference = :reference
          AND note IS NOT NULL
    """), params)
    item = query.mappings().one_or_none()
    if item is None or (role != "admin" and item["actor_id"] != values["actor"]):
        raise NotFound
    await connection.execute(text("""
        UPDATE complaint_workflow_event SET note_shared = :shared
        WHERE id = :note_id
    """), params)
    return {"note_id": payload.note_id, "old_shared": bool(item["note_shared"]),
            "new_shared": payload.shared}


async def apply_action(
    connection: AsyncConnection, action: Action, row: RowMapping,
    actor: RowMapping, payload: RevisionCommand, batch: UploadBatch,
    settings: WorkflowSettings, now: int,
) -> None:
    """Apply a decision using the caller's serialized write transaction."""
    require_action_role(action, actor["role"])
    if row["revision"] != payload.expected_revision:
        raise Conflict
    authorize_action(action, row, actor, now)
    revision = await advance_revision(
        connection, row, payload.expected_revision, now,
    )
    target = _RULES[action].target or row["status"]
    data = payload.model_dump()
    values = {
        "reference": row["reference"], "actor": actor["id"], "now": now,
        "event": uuid4().hex, "assignment": row["assignment_id"],
        "reason": data.get("reason"), "note": data.get("note"),
        "revision": revision, "command": action.value,
    }
    details = {"event_id": values["event"], "revision": revision,
               "from_status": row["status"], "to_status": target}
    if isinstance(payload, AssignCommand):
        await _new_assignment(connection, row, values, payload.staff_id, action)
        details.update(old_staff_id=row["staff_id"], new_staff_id=payload.staff_id)
    elif action == Action.ACCEPT:
        await connection.execute(text("""
            UPDATE complaint_assignment SET accepted_at = :now
            WHERE id = :assignment
        """), values)
    elif action == Action.DECLINE:
        await connection.execute(text("""
            UPDATE complaint_assignment
            SET declined_at = :now, decline_reason = :reason
            WHERE id = :assignment
        """), values)
    elif isinstance(payload, ResolveCommand):
        details["attachment_id"] = await _resolve(
            connection, values, payload, batch, settings,
        )
    elif isinstance(payload, DueCommand):
        if payload.due_at < row["submitted_at"] or payload.due_at == row["due_at"]:
            raise invalid_field("due_at")
        await connection.execute(complaint.update().where(
            complaint.c.reference == row["reference"],
        ).values(due_at=payload.due_at))
        details.update(old_due_at=row["due_at"], new_due_at=payload.due_at)
        if payload.due_at >= now:
            await close_scheduled_event(
                connection, row["reference"], OVERDUE_ALERT, now,
            )
    elif isinstance(payload, NoteVisibilityCommand):
        details.update(await _share_note(connection, values, payload, actor["role"]))
    if row["status"] == "Resolved" and target != "Resolved":
        await connection.execute(text("""
            UPDATE complaint_resolution SET ended_at = :now WHERE id = :id
        """), {"now": now, "id": row["resolution_id"]})
        await close_scheduled_event(
            connection, row["reference"], RESPONSE_FLAG, now,
        )
        if action == Action.MORE_WORK:
            await _retire_assignment(connection, values)
            details.update(old_staff_id=row["staff_id"], new_staff_id=None)
    if target != row["status"]:
        await _record_status(connection, row, values, target)
        if row["status"] in ACTIVE_STATUSES and target not in ACTIVE_STATUSES:
            await close_scheduled_event(
                connection, row["reference"], OVERDUE_ALERT, now,
            )
    await connection.execute(text("""
        INSERT INTO complaint_workflow_event (id, complaint_reference,
            revision, actor_id, command, occurred_at, reason, note)
        VALUES (:event, :reference, :revision, :actor, :command, :now,
            :reason, :note)
    """), values)
    await record_audit(connection, actor["id"], f"complaint.{action.value}",
                       "complaint", row["reference"], details)


async def _record_status(
    connection: AsyncConnection, row: RowMapping, values: dict, target: str,
) -> None:
    await connection.execute(complaint.update().where(
        complaint.c.reference == row["reference"],
    ).values(status=target))
    await connection.execute(complaint_history.insert().values(
        id=values["event"], complaint_reference=row["reference"],
        actor_id=values["actor"], from_status=row["status"], to_status=target,
        occurred_at=values["now"],
    ))
    await write_notification_event(
        connection, recipient_id=row["subject_id"],
        complaint_reference=row["reference"], event_key=values["event"],
        kind="complaint_status_changed", created_at=values["now"],
    )


async def resolution_history(
    connection: AsyncConnection, reference: str,
) -> list[ResolutionView]:
    """Read summaries without joining internal notes or evidence."""
    rows = await connection.execute(text("""
        SELECT id, summary, resolved_at, response_expires_at, ended_at
        FROM complaint_resolution WHERE complaint_reference = :reference
        ORDER BY rowid
    """), {"reference": reference})
    return [ResolutionView.model_validate(row) for row in rows.mappings()]


async def visible_notes(
    connection: AsyncConnection, reference: str, actor: RowMapping,
) -> list[NoteView]:
    """Read only separately authorized notes, masking public authorship."""
    notes = workflow_event.c
    author = notes.actor_id
    if actor["role"] == "staff":
        author = case((notes.actor_id == actor["id"], notes.actor_id))
    elif actor["role"] != "admin":
        author = null()
    query = select(
        notes.id, notes.note, notes.occurred_at,
        notes.note_shared.label("shared"), author.label("actor_id"),
    ).where(
        notes.complaint_reference == reference, visible_workflow_note(actor),
    ).order_by(notes.revision)
    rows = await connection.execute(query)
    return [NoteView.model_validate(row) for row in rows.mappings()]


async def decision_history(
    connection: AsyncConnection, reference: str,
) -> list[DecisionView]:
    """Read decision reasons for an already authorized administrator."""
    rows = await connection.execute(text("""
        SELECT command, actor_id, occurred_at, reason
        FROM complaint_workflow_event WHERE complaint_reference = :reference
        ORDER BY revision
    """), {"reference": reference})
    return [DecisionView.model_validate(row) for row in rows.mappings()]
