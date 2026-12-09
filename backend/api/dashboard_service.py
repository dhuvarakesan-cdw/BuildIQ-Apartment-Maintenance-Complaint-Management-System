"""Summarize the current complaint snapshot for the authenticated role."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import and_, case, column, func, or_, select, table
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncConnection
from sqlalchemy.sql.selectable import CTE

from .complaint_policy import (
    ACTIVE_STATUSES,
    COMPLETED_STATUSES,
    assignment,
    complaint_history,
    current_active_ownership,
    scoped_complaints,
    visible_workflow_note,
    workflow_event,
)
from .complaint_service import maintenance_category
from .workflow import Action

_IN_PROGRESS = ("In Progress", "On Hold")
_PENDING = tuple(
    status for status in ACTIVE_STATUSES if status not in _IN_PROGRESS
)
_METRIC_LABELS = {
    "admin": {
        "total": "Total complaints", "pending": "Pending",
        "in_progress": "In progress", "resolved": "Resolved",
        "overdue": "Overdue",
    },
    "resident": {
        "total_submitted": "Total submitted", "open": "Open",
        "in_progress": "In progress", "resolved": "Resolved",
    },
    "staff": {
        "assigned": "Assigned", "pending": "Pending",
        "in_progress": "In progress", "completed": "Completed",
        "overdue": "Overdue",
    },
}
_ACCOUNT = table("account", column("id"), column("name"), column("role"))
_AUDIT = table("audit_entry", *(column(field) for field in (
    "action", "target_type", "target_id", "details",
)))


class DashboardMetric(BaseModel):
    """Label a count computed from current complaint records."""

    label: str
    count: int


class DashboardRow(BaseModel):
    """Expose only the complaint fields needed by the dashboard."""

    reference: str
    title: str
    location: str
    status: str
    priority_name: str
    updated_at: int
    due_at: int


class StaffWorkload(BaseModel):
    """Count currently active work for one staff account."""

    staff_id: str
    name: str
    active_count: int


class CategoryCount(BaseModel):
    """Count complaints by their authoritative category identity."""

    category_id: str
    name: str
    count: int


class _StrictDashboardModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class AdminMetrics(_StrictDashboardModel):
    """Count complaints across the administrator's scope."""

    total: DashboardMetric
    pending: DashboardMetric
    in_progress: DashboardMetric
    resolved: DashboardMetric
    overdue: DashboardMetric


class ResidentMetrics(_StrictDashboardModel):
    """Count complaints for which the resident is the subject."""

    total_submitted: DashboardMetric
    open: DashboardMetric
    in_progress: DashboardMetric
    resolved: DashboardMetric


class StaffMetrics(_StrictDashboardModel):
    """Count complaints currently assigned to the staff member."""

    assigned: DashboardMetric
    pending: DashboardMetric
    in_progress: DashboardMetric
    completed: DashboardMetric
    overdue: DashboardMetric


class _DashboardBase(_StrictDashboardModel):
    as_of: int
    recent: list[DashboardRow]


class AdminDashboard(_DashboardBase):
    """Return administrator metrics and management breakdowns."""

    role: Literal["admin"]
    metrics: AdminMetrics
    staff_workload: list[StaffWorkload]
    category_counts: list[CategoryCount]


class ResidentDashboard(_DashboardBase):
    """Return only the resident's metrics and recent activity."""

    role: Literal["resident"]
    metrics: ResidentMetrics


class StaffDashboard(_DashboardBase):
    """Return only the staff member's metrics and recent activity."""

    role: Literal["staff"]
    metrics: StaffMetrics


DashboardView = Annotated[
    AdminDashboard | ResidentDashboard | StaffDashboard,
    Field(discriminator="role"),
]


async def _metrics(
    connection: AsyncConnection, scope: CTE, role: str, now: int,
) -> dict[str, DashboardMetric]:
    status = scope.c.status
    active = status.in_(ACTIVE_STATUSES)
    completed = status.in_(COMPLETED_STATUSES)
    counts = {
        "total": func.count(),
        "total_submitted": func.count(),
        "assigned": func.count().filter(or_(active, completed)),
        "pending": func.count().filter(status.in_(_PENDING)),
        "open": func.count().filter(active),
        "in_progress": func.count().filter(status.in_(_IN_PROGRESS)),
        "resolved": func.count().filter(completed),
        "completed": func.count().filter(completed),
        "overdue": func.count().filter(active, scope.c.due_at < now),
    }
    labels = _METRIC_LABELS[role]
    query = select(*(counts[key].label(key) for key in labels)).select_from(
        scope,
    )
    totals = (await connection.execute(query)).mappings().one()
    return {
        key: DashboardMetric(label=label, count=totals[key])
        for key, label in labels.items()
    }


def _note_activity(actor: RowMapping):
    notes = workflow_event.c
    visibility_change = workflow_event.alias("visibility_change")
    change = visibility_change.c
    audit = _AUDIT.c
    audit_event_id = func.json_extract(audit.details, "$.event_id")
    published_at = select(change.occurred_at).select_from(
        visibility_change.join(_AUDIT, audit_event_id == change.id),
    ).where(
        change.complaint_reference == notes.complaint_reference,
        change.command == Action.NOTE_VISIBILITY,
        change.revision > notes.revision,
        audit.target_type == "complaint",
        audit.target_id == notes.complaint_reference,
        audit.action == f"complaint.{Action.NOTE_VISIBILITY}",
        func.json_extract(audit.details, "$.note_id") == notes.id,
        func.json_extract(audit.details, "$.old_shared") == 0,
        func.json_extract(audit.details, "$.new_shared") == 1,
    ).order_by(change.revision.desc()).limit(1).correlate(
        workflow_event,
    ).scalar_subquery()
    newly_visible = notes.note_shared == 1
    if actor["role"] == "staff":
        newly_visible = and_(newly_visible, notes.actor_id != actor["id"])
    return case(
        (newly_visible, func.coalesce(published_at, notes.occurred_at)),
        else_=notes.occurred_at,
    )


def _visible_activity(scope: CTE, actor: RowMapping):
    status_activity = select(func.max(complaint_history.c.occurred_at)).where(
        complaint_history.c.complaint_reference == scope.c.reference,
    ).correlate(scope).scalar_subquery()
    events = workflow_event.c
    lifecycle_commands = [Action.OVERRIDE_DUE]
    if actor["role"] == "staff":
        lifecycle_commands.extend([Action.ASSIGN, Action.REASSIGN])
    visible_command = events.command.in_(lifecycle_commands)
    activity_at = case(
        (visible_command, events.occurred_at), else_=_note_activity(actor),
    )
    workflow_activity = select(func.max(activity_at)).where(
        events.complaint_reference == scope.c.reference,
        or_(visible_command, visible_workflow_note(actor)),
    ).correlate(scope).scalar_subquery()
    submitted = scope.c.submitted_at
    return func.max(
        submitted, func.coalesce(status_activity, submitted),
        func.coalesce(workflow_activity, submitted),
    )


async def _recent(
    connection: AsyncConnection, scope: CTE, actor: RowMapping,
) -> list[DashboardRow]:
    updated_at = scope.c.updated_at
    order_at = scope.c.submitted_at
    if actor["role"] != "admin":
        updated_at = _visible_activity(scope, actor)
        order_at = updated_at
    query = select(
        scope.c.reference, scope.c.title, scope.c.location, scope.c.status,
        scope.c.priority_name, updated_at.label("updated_at"), scope.c.due_at,
    ).where(scope.c.status != "Rejected").order_by(
        order_at.desc(), scope.c.reference.desc(),
    ).limit(5)
    return [
        DashboardRow.model_validate(row)
        for row in (await connection.execute(query)).mappings()
    ]


async def _staff_workload(
    connection: AsyncConnection, scope: CTE,
) -> list[StaffWorkload]:
    accounts = _ACCOUNT.c
    query = select(
        accounts.id.label("staff_id"), accounts.name,
        func.count(scope.c.reference).label("active_count"),
    ).select_from(_ACCOUNT.outerjoin(scope, current_active_ownership(
        scope.c, scope.c.status, accounts.id,
    ))).where(accounts.role == "staff").group_by(
        accounts.id, accounts.name,
    ).order_by(accounts.name, accounts.id)
    return [
        StaffWorkload.model_validate(row)
        for row in (await connection.execute(query)).mappings()
    ]


async def _category_counts(
    connection: AsyncConnection, scope: CTE,
) -> list[CategoryCount]:
    categories = maintenance_category.c
    query = select(
        categories.id.label("category_id"), categories.name,
        func.count(scope.c.reference).label("count"),
    ).select_from(maintenance_category.outerjoin(scope, and_(
        scope.c.category_id == categories.id, scope.c.status != "Rejected",
    ))).group_by(categories.id, categories.name).order_by(
        categories.name, categories.id,
    )
    return [
        CategoryCount.model_validate(row)
        for row in (await connection.execute(query)).mappings()
    ]


async def build_dashboard(
    actor: RowMapping, connection: AsyncConnection, now: int,
) -> DashboardView:
    """Build the actor's read model from one snapshot and clock value."""
    role = actor["role"]
    query = scoped_complaints(actor)
    if role == "staff":
        query = query.where(assignment.c.declined_at.is_(None))
    fields = query.selected_columns
    scope = query.with_only_columns(
        fields.reference, fields.title, fields.location, fields.status,
        fields.priority_name, fields.submitted_at, fields.updated_at,
        fields.due_at, fields.staff_id, fields.declined_at,
        assignment.c.ended_at, fields.category_id,
    ).cte("dashboard_scope")
    metrics = await _metrics(connection, scope, role, now)
    recent = await _recent(connection, scope, actor)
    if role == "admin":
        return AdminDashboard(
            role="admin", as_of=now, recent=recent,
            metrics=AdminMetrics.model_validate(metrics),
            staff_workload=await _staff_workload(connection, scope),
            category_counts=await _category_counts(connection, scope),
        )
    if role == "resident":
        return ResidentDashboard(
            role="resident", as_of=now, recent=recent,
            metrics=ResidentMetrics.model_validate(metrics),
        )
    return StaffDashboard(
        role="staff", as_of=now, recent=recent,
        metrics=StaffMetrics.model_validate(metrics),
    )
