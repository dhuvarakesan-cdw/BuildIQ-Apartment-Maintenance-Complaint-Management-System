"""Apply account transitions and queries within caller transactions."""

from time import time
from typing import Literal
from uuid import uuid4

from pydantic import BaseModel, EmailStr
from sqlalchemy import text
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncConnection

from .audit import record_audit
from .errors import Conflict, NotFound

Role = Literal["admin", "staff", "resident"]
State = Literal["invited", "active", "deactivated"]


class AccountView(BaseModel):
    """Expose account identity without credentials or session material."""

    id: str
    name: str
    email: EmailStr
    role: Role
    state: State
    onboarding_approved: bool
    unit_id: str | None
    occupancy_id: str | None
    verified_at: int | None
    verified_by: str | None


async def load_account(
    connection: AsyncConnection, account_id: str,
) -> RowMapping:
    """Load an account and its current eligible occupancy."""
    query = text("SELECT * FROM account_identity WHERE id = :id")
    row = (await connection.execute(query, {"id": account_id})).mappings()
    account = row.one_or_none()
    if account is None:
        raise NotFound
    return account


def is_eligible(account: RowMapping) -> bool:
    """Check verified residency or approved onboarding."""
    if account["role"] == "resident":
        return account["occupancy_id"] is not None
    return bool(account["onboarding_approved"])


def can_reissue_invitation(account: RowMapping) -> bool:
    """Check whether the account can receive a new activation link."""
    return account["activated_at"] is None and is_eligible(account)


class ManagedAccountView(AccountView):
    """Expose account action availability to administrators."""

    can_reenable: bool
    can_reissue_invitation: bool

    @classmethod
    def from_row(cls, account: RowMapping) -> "ManagedAccountView":
        """Derive action availability from current persisted account state."""
        return cls.model_validate(dict(account) | {
            "can_reenable": (
                account["state"] == "deactivated"
                and account["activated_at"] is not None
                and is_eligible(account)
            ),
            "can_reissue_invitation": can_reissue_invitation(account),
        })


async def revoke_sessions(
    connection: AsyncConnection, account_id: str, now: int,
) -> None:
    """Revoke all sessions held by an account."""
    await connection.execute(text("""
        UPDATE auth_session SET revoked_at = :now
        WHERE account_id = :account AND revoked_at IS NULL
    """), {"account": account_id, "now": now})


async def verify_unit(
    connection: AsyncConnection, account_id: str, unit_id: str,
    actor: str, now: int,
) -> None:
    """Record verified occupancy for an occupied unit."""
    result = await connection.execute(text("""
        SELECT occupancy_state FROM unit WHERE id = :id
    """), {"id": unit_id})
    state = result.scalar_one_or_none()
    if state is None:
        raise NotFound
    if state != "occupied":
        raise Conflict
    await connection.execute(text("""
        INSERT INTO resident_occupancy
        (id, account_id, unit_id, verified_by, verified_at)
        VALUES (:id, :account, :unit, :actor, :now)
    """), {
        "id": uuid4().hex, "account": account_id, "unit": unit_id,
        "actor": actor, "now": now,
    })


async def _retain_admin(
    connection: AsyncConnection, previous: RowMapping, state: State,
) -> None:
    if previous["role"] != "admin" or previous["state"] != "active":
        return
    if state != "active":
        result = await connection.execute(text("""
            SELECT 1 FROM account WHERE role = 'admin' AND state = 'active'
            AND id <> :id LIMIT 1
        """), {"id": previous["id"]})
        if result.first() is None:
            raise Conflict


async def apply_account_update(
    connection: AsyncConnection, actor: str, account_id: str,
    changes: dict[str, str | bool | None],
) -> ManagedAccountView:
    """Save account changes and a matching audit in the caller transaction."""
    previous = await load_account(connection, account_id)
    updated = dict(previous) | changes
    role_changed = updated["role"] != previous["role"]
    email_changed = updated["email"] != previous["email"]
    unit_changed = updated["unit_id"] != previous["unit_id"]
    approved_changed = (
        updated["onboarding_approved"] != previous["onboarding_approved"]
    )
    eligibility = (
        updated["unit_id"] is not None if updated["role"] == "resident"
        else updated["onboarding_approved"]
    )
    if updated["role"] == "resident" and updated["onboarding_approved"]:
        raise Conflict
    if updated["role"] != "resident" and updated["unit_id"] is not None:
        raise Conflict
    if role_changed and previous["activated_at"] is not None:
        raise Conflict
    if changes.get("state") == "active" and (
        not eligibility or previous["activated_at"] is None
        or email_changed or role_changed
    ):
        raise Conflict
    if email_changed:
        updated["activated_at"] = None
        updated["password_hash"] = None
        if updated["state"] == "active":
            updated["state"] = "invited"
    if updated["state"] == "active" and not eligibility:
        updated["state"] = "deactivated"
    await _retain_admin(connection, previous, updated["state"])

    now = int(time())
    if unit_changed and previous["occupancy_id"] is not None:
        await connection.execute(text("""
            UPDATE resident_occupancy
            SET ended_by = :actor, ended_at = :now
            WHERE id = :id
        """), {
            "actor": actor, "now": now, "id": previous["occupancy_id"],
        })
    await connection.execute(text("""
        UPDATE account SET name = :name, email = :email, role = :role,
            state = :state, onboarding_approved = :onboarding_approved,
            password_hash = :password_hash, activated_at = :activated_at
        WHERE id = :id
    """), updated)
    if unit_changed and updated["unit_id"] is not None:
        await verify_unit(
            connection, account_id, updated["unit_id"], actor, now,
        )
    if (
        role_changed or email_changed or unit_changed or approved_changed
        or updated["state"] != previous["state"]
    ):
        await revoke_sessions(connection, account_id, now)
        await connection.execute(
            text("DELETE FROM account_token WHERE account_id = :id"),
            {"id": account_id},
        )
    account = await load_account(connection, account_id)
    await record_audit(
        connection, actor, "account.updated", "account", account_id,
        {"before": AccountView.model_validate(previous).model_dump(),
         "after": AccountView.model_validate(account).model_dump()},
    )
    return ManagedAccountView.from_row(account)
