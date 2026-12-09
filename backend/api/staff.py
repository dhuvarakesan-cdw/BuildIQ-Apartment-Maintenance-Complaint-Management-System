"""Manage staff profiles and expose historical assignment records."""

import json
from typing import Annotated, Self

from fastapi import APIRouter
from pydantic import BaseModel, Field, StringConstraints, model_validator
from sqlalchemy import column, func, select, table, text
from sqlalchemy.ext.asyncio import AsyncConnection

from .audit import record_audit
from .complaint_policy import assignment, complaint, current_active_ownership
from .dependencies import Db
from .errors import NotFound, error_responses
from .identity_access import Bearer, Policy, admin_transaction
from .schemas import Command, Identifier, Name

router = APIRouter(
    prefix="/admin/maintenance/staff", tags=["maintenance staff"],
    responses=error_responses(401, 403, 404, 503),
)

_ProfileText = Annotated[str, StringConstraints(
    strip_whitespace=True, min_length=1, max_length=2000,
)]
_ACCOUNT = table("account", *(column(field) for field in (
    "id", "name", "state", "role",
)))
_PROFILE = table("staff_profile", *(column(field) for field in (
    "account_id", "contact", "skills", "responsibilities", "available",
)))
_ACTIVE_COUNT = select(func.count()).select_from(assignment.join(
    complaint, complaint.c.reference == assignment.c.complaint_reference,
)).where(current_active_ownership(
    assignment.c, complaint.c.status, _ACCOUNT.c.id,
)).correlate(_ACCOUNT).scalar_subquery()
_PROFILE_QUERY = select(
    _ACCOUNT.c.id, _ACCOUNT.c.name, _ACCOUNT.c.state, _PROFILE.c.contact,
    func.coalesce(_PROFILE.c.skills, "[]").label("skills"),
    _PROFILE.c.responsibilities, _PROFILE.c.available,
    _ACTIVE_COUNT.label("active_count"),
).select_from(_ACCOUNT.outerjoin(
    _PROFILE, _PROFILE.c.account_id == _ACCOUNT.c.id,
)).where(_ACCOUNT.c.role == "staff").order_by(_ACCOUNT.c.name, _ACCOUNT.c.id)


class StaffProfile(BaseModel):
    """Show staff account state, profile, and current workload to admins."""

    id: str
    name: str
    state: str
    contact: str | None
    skills: list[str]
    responsibilities: str | None
    available: bool | None
    active_count: int


class StaffChanges(Command):
    """Allow nullable profile fields and a bounded skill list."""

    contact: _ProfileText | None = None
    skills: Annotated[list[Name], Field(max_length=40)] = Field(
        default_factory=list,
    )
    responsibilities: _ProfileText | None = None
    available: Annotated[bool, Field(strict=True)] | None = None

    @model_validator(mode="after")
    def require_changes(self) -> Self:
        """Reject requests that only identify an account."""
        if not self.model_fields_set.difference({"staff_id"}):
            raise ValueError("Specify at least one staff profile field.")
        return self


class StaffPatch(StaffChanges):
    """Identify the profile when patching the staff collection."""

    staff_id: Identifier


class AssignmentView(BaseModel):
    """Expose historical assignments without granting complaint access."""

    id: str
    complaint_reference: str
    staff_id: str
    assigned_at: int
    accepted_at: int | None
    declined_at: int | None
    ended_at: int | None
    resolved_at: int | None
    former_staff_id: str | None = None
    assigned_by: str | None = None
    decline_reason: str | None = None


async def _profiles(
    connection: AsyncConnection, staff_id: str | None = None,
) -> list[StaffProfile]:
    query = _PROFILE_QUERY
    if staff_id is not None:
        query = query.where(_ACCOUNT.c.id == staff_id)
    rows = await connection.execute(query)
    return [
        StaffProfile.model_validate({**row, "skills": json.loads(row["skills"])})
        for row in rows.mappings()
    ]


async def _profile(connection: AsyncConnection, staff_id: str) -> StaffProfile:
    profiles = await _profiles(connection, staff_id)
    if not profiles:
        raise NotFound
    return profiles[0]


async def eligible_staff(connection: AsyncConnection, staff_id: str) -> bool:
    """Check active account and availability under the assignment lock."""
    allowed = await connection.scalar(text("""
        SELECT 1 FROM account LEFT JOIN staff_profile AS profile
        ON profile.account_id = account.id WHERE account.id = :staff_id
        AND account.role = 'staff' AND account.state = 'active'
        AND COALESCE(profile.available, 1) = 1
    """), {"staff_id": staff_id})
    return allowed is not None


async def assignment_history(
    connection: AsyncConnection, staff_id: str | None, *, admin: bool,
) -> list[AssignmentView]:
    """Return only assignment metadata to staff, not complaint content."""
    rows = await connection.execute(text("""
        SELECT assignment.id, assignment.staff_id,
            assignment.complaint_reference, assignment.assigned_at,
            assignment.accepted_at, assignment.declined_at,
            assignment.ended_at, resolution.resolved_at,
            CASE WHEN :admin THEN assignment.former_staff_id END
                AS former_staff_id,
            CASE WHEN :admin THEN assignment.assigned_by END AS assigned_by,
            CASE WHEN :admin THEN assignment.decline_reason END
                AS decline_reason
        FROM complaint_assignment AS assignment
        LEFT JOIN complaint_resolution AS resolution
            ON resolution.assignment_id = assignment.id
        WHERE (:staff_id IS NULL AND :admin) OR assignment.staff_id = :staff_id
        ORDER BY assignment.assigned_at DESC, assignment.rowid DESC
    """), {"staff_id": staff_id, "admin": admin})
    return [AssignmentView.model_validate(row) for row in rows.mappings()]


@router.get("", response_model=list[StaffProfile])
async def list_staff(
    database: Db, bearer: Bearer, policy: Policy,
) -> list[StaffProfile]:
    """List staff accounts and their profile fields for administrators."""
    async with admin_transaction(database, bearer, policy) as (conn, _):
        return await _profiles(conn)


@router.get("/{id}", response_model=StaffProfile)
async def get_staff(
    id: Identifier, database: Db, bearer: Bearer, policy: Policy,
) -> StaffProfile:
    """Get one staff profile and its current workload."""
    async with admin_transaction(database, bearer, policy) as (conn, _):
        return await _profile(conn, id)


async def _edit_staff(
    database: Db, bearer: Bearer, policy: Policy, staff_id: str,
    payload: StaffChanges,
) -> StaffProfile:
    async with admin_transaction(
        database, bearer, policy, write=True,
    ) as (conn, actor_id):
        before = await _profile(conn, staff_id)
        changes = payload.model_dump(exclude_unset=True, exclude={"staff_id"})
        values = before.model_dump()
        values.update(changes)
        values["skills"] = json.dumps(values["skills"])
        await conn.execute(text("""
            INSERT INTO staff_profile
                (account_id, contact, skills, responsibilities, available)
            VALUES (:id, :contact, :skills, :responsibilities, :available)
            ON CONFLICT (account_id) DO UPDATE SET contact = excluded.contact,
                skills = excluded.skills,
                responsibilities = excluded.responsibilities,
                available = excluded.available
        """), values)
        await record_audit(conn, actor_id, "staff_profile.edit",
                           "staff_profile", staff_id, {
                               "fields": sorted(changes),
                           })
        return await _profile(conn, staff_id)


@router.patch("", response_model=StaffProfile)
async def patch_staff(
    payload: StaffPatch, database: Db, bearer: Bearer, policy: Policy,
) -> StaffProfile:
    """Update the staff profile identified by the command."""
    return await _edit_staff(database, bearer, policy, payload.staff_id, payload)


@router.patch("/{id}", response_model=StaffProfile)
async def patch_staff_detail(
    id: Identifier, payload: StaffChanges, database: Db, bearer: Bearer,
    policy: Policy,
) -> StaffProfile:
    """Update the selected staff profile."""
    return await _edit_staff(database, bearer, policy, id, payload)


@router.get(
    "/{id}/history", response_model=list[AssignmentView],
    response_model_exclude_none=True,
)
async def get_staff_history(
    id: Identifier, database: Db, bearer: Bearer, policy: Policy,
) -> list[AssignmentView]:
    """List the selected staff member's assignments and completion dates."""
    async with admin_transaction(database, bearer, policy) as (conn, _):
        await _profile(conn, id)
        return await assignment_history(conn, id, admin=True)
