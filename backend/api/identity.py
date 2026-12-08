"""Manage accounts, verified residency, and revocable bearer sessions."""

from asyncio import get_running_loop, sleep, to_thread
from hashlib import sha256
from secrets import token_urlsafe
from time import time
from typing import Annotated, Literal
from unicodedata import normalize
from uuid import uuid4

import jwt
from fastapi import APIRouter, Depends, Request, Response
from pydantic import (
    AfterValidator,
    BaseModel,
    EmailStr,
    Field,
    SecretStr,
    StrictBool,
    model_validator,
)
from sqlalchemy import text
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncConnection

from .audit import record_audit
from .db import Database
from .dependencies import Db
from .email_relay import RELAY_TIMEOUT_SECONDS, EmailRelay, Template
from .errors import Conflict, Unauthenticated, Unavailable, error_responses
from .identity_access import (
    AUDIENCE,
    ISSUER,
    Bearer,
    IdentitySettings,
    Policy,
    admin_transaction,
    require_session,
    signing_key,
)
from .identity_service import (
    AccountView,
    ManagedAccountView,
    Role,
    apply_account_update,
    can_reissue_invitation,
    is_eligible,
    load_account,
    revoke_sessions,
    verify_unit,
)
from .passwords import PasswordWork, PasswordWorkers, hash_password
from .schemas import Command, Identifier, Name

auth = APIRouter(prefix="/auth", tags=["identity"])
accounts = APIRouter(
    prefix="/admin/accounts", tags=["accounts"],
    responses=error_responses(401, 403, 503),
)


def _normalize_email(value: str) -> str:
    return normalize("NFC", value.casefold())


Email = Annotated[EmailStr, AfterValidator(_normalize_email)]


class RecoveryRequest(Command):
    """Identify a normalized account for neutral recovery."""

    email: Email


class Credentials(RecoveryRequest):
    """Accept a bounded password without exposing it in representations."""

    password: SecretStr = Field(min_length=1, max_length=128)


class SetPassword(Command):
    """Set a new password by redeeming a purpose-specific secret."""

    token: SecretStr = Field(min_length=32, max_length=128)
    password: SecretStr = Field(min_length=15, max_length=128)


class AccountCreate(Command):
    """Create an invited account with explicit eligibility evidence."""

    name: Name
    email: Email
    role: Role
    unit_id: Identifier | None = None
    onboarding_approved: StrictBool = False


class AccountPatch(Command):
    """Change account fields; a null unit ID ends verified occupancy."""

    name: Name | None = None
    email: Email | None = None
    role: Role | None = None
    state: Literal["active", "deactivated"] | None = None
    unit_id: Identifier | None = None
    onboarding_approved: StrictBool | None = None

    @model_validator(mode="after")
    def validate_changes(self) -> "AccountPatch":
        """Reject empty patches and nulls for ordinary account fields."""
        if not self.model_fields_set or any(
            getattr(self, key) is None
            for key in self.model_fields_set - {"unit_id"}
        ):
            raise ValueError("Specify at least one valid account change.")
        return self


class SessionView(BaseModel):
    """Return a bearer JWT and its persisted expiry."""

    access_token: str
    token_type: Literal["bearer"] = "bearer"
    expires_at: int
    account: AccountView


class RecoveryView(BaseModel):
    """Acknowledge requests without confirming the account or delivery."""

    status: Literal["accepted"] = "accepted"


class InvitationView(BaseModel):
    """Confirm that the relay accepted a submission only."""

    status: Literal["relay_accepted"] = "relay_accepted"


def get_email_relay(request: Request) -> EmailRelay:
    """Return the configured relay adapter."""
    return request.app.state.email_relay


Relay = Annotated[EmailRelay, Depends(get_email_relay)]


async def _by_email(
    connection: AsyncConnection, email: str,
) -> RowMapping | None:
    rows = await connection.execute(
        text("SELECT * FROM account_identity WHERE email = :email"),
        {"email": email},
    )
    return rows.mappings().one_or_none()


@auth.post("/login", response_model=SessionView,
           responses=error_responses(401, 503))
async def login(
    payload: Credentials, response: Response, database: Db, policy: Policy,
    passwords: PasswordWork,
) -> SessionView:
    """Verify credentials and persist a new independent session."""
    key = signing_key(policy)
    async with database.transaction() as connection:
        candidate = await _by_email(connection, payload.email)
    password_hash = candidate["password_hash"] if candidate else None
    matches = await passwords.verify(
        password_hash, payload.password.get_secret_value(),
    )
    if not matches or not password_hash or candidate is None:
        raise Unauthenticated

    async with database.transaction(write=True) as connection:
        account = await load_account(connection, candidate["id"])
        if (
            password_hash != account["password_hash"]
            or account["email"] != payload.email
            or account["state"] != "active" or not is_eligible(account)
        ):
            raise Unauthenticated
        now = int(time())
        expiry = now + policy.session_seconds
        session_id = uuid4().hex
        await connection.execute(text("""
            INSERT INTO auth_session (id, account_id, expires_at)
            VALUES (:id, :account, :expiry)
        """), {"id": session_id, "account": account["id"], "expiry": expiry})
        token = jwt.encode({
            "sub": account["id"], "jti": session_id, "iat": now,
            "exp": expiry, "iss": ISSUER, "aud": AUDIENCE,
        }, key, algorithm="HS256")
        result = SessionView(
            access_token=token, expires_at=expiry,
            account=AccountView.model_validate(account),
        )
    response.headers["Cache-Control"] = "no-store"
    return result


@auth.get("/me", response_model=AccountView,
          responses=error_responses(401, 503))
async def me(
    response: Response, database: Db, bearer: Bearer, policy: Policy,
) -> AccountView:
    """Resolve account, role and residency from current server records."""
    async with database.transaction() as connection:
        actor, _ = await require_session(connection, bearer, policy)
        response.headers["Cache-Control"] = "no-store"
        return AccountView.model_validate(actor)


@auth.post("/logout", status_code=204, responses=error_responses(401, 503))
async def logout(database: Db, bearer: Bearer, policy: Policy) -> None:
    """Revoke only the presented session."""
    async with database.transaction(write=True) as connection:
        _, session_id = await require_session(connection, bearer, policy)
        await connection.execute(text("""
            UPDATE auth_session SET revoked_at = :now WHERE id = :id
        """), {"now": int(time()), "id": session_id})


async def _issue_token(
    connection: AsyncConnection, account: RowMapping, purpose: Template,
    lifetime: int,
) -> str:
    token = token_urlsafe(32)
    await connection.execute(text("""
        INSERT INTO account_token (digest, account_id, purpose, expires_at)
        VALUES (:digest, :account, :purpose, :expiry)
        ON CONFLICT (account_id, purpose) DO UPDATE SET
            digest = excluded.digest, expires_at = excluded.expires_at
    """), {
        "digest": sha256(token.encode()).hexdigest(), "account": account["id"],
        "purpose": purpose, "expiry": int(time()) + lifetime,
    })
    return token


async def _submit_link(
    relay: EmailRelay, policy: IdentitySettings,
    recipient: str, purpose: Template, token: str,
) -> bool:
    origin = str(policy.public_origin).rstrip("/")
    page = "activate" if purpose == "activation" else "reset-password"
    link = f"{origin}/{page}#token={token}"
    return await relay.submit(recipient, purpose, link)


async def _deliver(
    database: Database, relay: EmailRelay, policy: IdentitySettings,
    recipient: str, purpose: Template, token: str,
) -> bool:
    if await _submit_link(relay, policy, recipient, purpose, token):
        return True
    async with database.transaction(write=True) as connection:
        await connection.execute(
            text("DELETE FROM account_token WHERE digest = :digest"),
            {"digest": sha256(token.encode()).hexdigest()},
        )
    return False


@auth.post("/forgot-password", response_model=RecoveryView, status_code=202)
async def recover(
    payload: RecoveryRequest, database: Db, policy: Policy, relay: Relay,
) -> RecoveryView:
    """Request a reset without disclosing eligibility or relay outcome."""
    if policy.public_origin and policy.signing_key:
        clock = get_running_loop().time
        deadline = clock() + RELAY_TIMEOUT_SECONDS + 0.5
        token = None
        async with database.transaction(write=True) as connection:
            account = await _by_email(connection, payload.email)
            if (
                account and account["state"] == "active"
                and is_eligible(account)
            ):
                token = await _issue_token(
                    connection, account, "password_reset",
                    policy.recovery_seconds,
                )
        if token is not None:
            await _deliver(
                database, relay, policy, payload.email, "password_reset",
                token,
            )
        await sleep(max(0, deadline - clock()))
    return RecoveryView()


async def _token_account(
    connection: AsyncConnection, digest: str, purpose: Template,
) -> RowMapping:
    required_state = "invited" if purpose == "activation" else "active"
    rows = await connection.execute(text("""
        SELECT identity.* FROM account_token AS token
        JOIN account_identity AS identity ON identity.id = token.account_id
        WHERE token.digest = :digest AND token.purpose = :purpose
          AND token.expires_at > :now AND identity.state = :state
    """), {
        "digest": digest, "purpose": purpose, "now": int(time()),
        "state": required_state,
    })
    account = rows.mappings().one_or_none()
    if account is None or not is_eligible(account):
        raise Unauthenticated
    return account


async def _redeem(
    payload: SetPassword, database: Database, purpose: Template,
    passwords: PasswordWorkers,
) -> None:
    digest = sha256(payload.token.get_secret_value().encode()).hexdigest()
    async with database.transaction() as connection:
        await _token_account(connection, digest, purpose)
    password_hash = await passwords.hash(payload.password.get_secret_value())
    async with database.transaction(write=True) as connection:
        account = await _token_account(connection, digest, purpose)
        now = int(time())
        await connection.execute(text("""
            UPDATE account SET password_hash = :hash, state = 'active',
                activated_at = coalesce(activated_at, :now) WHERE id = :id
        """), {"hash": password_hash, "now": now, "id": account["id"]})
        await connection.execute(
            text("DELETE FROM account_token WHERE digest = :digest"),
            {"digest": digest},
        )
        await revoke_sessions(connection, account["id"], now)
        action = (
            "account.activated" if purpose == "activation"
            else "account.password_reset"
        )
        await record_audit(
            connection, account["id"], action, "account", account["id"],
            {"state": "active"},
        )


@auth.post("/activate", status_code=204, responses=error_responses(401, 503))
async def activate(
    payload: SetPassword, database: Db, passwords: PasswordWork,
) -> None:
    """Activate only if the invitation and current eligibility agree."""
    await _redeem(payload, database, "activation", passwords)


@auth.post("/reset-password", status_code=204,
           responses=error_responses(401, 503))
async def reset_password(
    payload: SetPassword, database: Db, passwords: PasswordWork,
) -> None:
    """Consume the reset token and revoke all previous sessions."""
    await _redeem(payload, database, "password_reset", passwords)


@accounts.get("", response_model=list[ManagedAccountView])
async def list_accounts(
    database: Db, bearer: Bearer, policy: Policy,
) -> list[ManagedAccountView]:
    """List accounts including invited and deactivated records."""
    async with admin_transaction(database, bearer, policy) as (connection, _):
        rows = await connection.execute(text("""
            SELECT * FROM account_identity ORDER BY name, id
        """))
        return [ManagedAccountView.from_row(row) for row in rows.mappings()]


@accounts.get("/{account_id}", response_model=ManagedAccountView,
              responses=error_responses(404))
async def get_account(
    account_id: Identifier, database: Db, bearer: Bearer, policy: Policy,
) -> ManagedAccountView:
    """Read a single managed account."""
    async with admin_transaction(database, bearer, policy) as (connection, _):
        return ManagedAccountView.from_row(
            await load_account(connection, account_id),
        )


@accounts.post("", response_model=ManagedAccountView, status_code=201,
               responses=error_responses(404, 409))
async def create_account(
    payload: AccountCreate, database: Db, bearer: Bearer, policy: Policy,
) -> ManagedAccountView:
    """Create a pending account; only a redeemed link can activate it."""
    async with admin_transaction(database, bearer, policy, write=True) as (
        connection, actor,
    ):
        if payload.role == "resident" and payload.onboarding_approved:
            raise Conflict
        if payload.role != "resident" and payload.unit_id is not None:
            raise Conflict
        account_id = uuid4().hex
        await connection.execute(text("""
            INSERT INTO account (id, name, email, role, state,
                                 onboarding_approved)
            VALUES (:id, :name, :email, :role, 'invited', :approved)
        """), {
            "id": account_id, "name": payload.name, "email": payload.email,
            "role": payload.role, "approved": payload.onboarding_approved,
        })
        if payload.unit_id is not None:
            await verify_unit(
                connection, account_id, payload.unit_id, actor, int(time()),
            )
        account = await load_account(connection, account_id)
        await record_audit(
            connection, actor, "account.created", "account", account_id,
            {"after": AccountView.model_validate(account).model_dump()},
        )
        return ManagedAccountView.from_row(account)


@accounts.patch("/{account_id}", response_model=ManagedAccountView,
                responses=error_responses(404, 409))
async def update_account(
    account_id: Identifier, payload: AccountPatch,
    database: Db, bearer: Bearer, policy: Policy,
) -> ManagedAccountView:
    """Save changes without transferring another account's access."""
    async with admin_transaction(database, bearer, policy, write=True) as (
        connection, actor,
    ):
        return await apply_account_update(
            connection, actor, account_id,
            payload.model_dump(exclude_unset=True),
        )


@accounts.post("/{account_id}/invite", status_code=202,
               response_model=InvitationView,
               responses=error_responses(404, 409))
async def invite_account(
    account_id: Identifier, database: Db, bearer: Bearer,
    policy: Policy, relay: Relay,
) -> InvitationView:
    """Send or supersede an eligible account's invitation via the relay."""
    async with admin_transaction(database, bearer, policy, write=True) as (
        connection, actor,
    ):
        account = await load_account(connection, account_id)
        if not can_reissue_invitation(account):
            raise Conflict
        if not policy.public_origin:
            raise Unavailable
        await connection.execute(
            text("UPDATE account SET state = 'invited' WHERE id = :id"),
            {"id": account_id},
        )
        token = await _issue_token(
            connection, account, "activation", policy.activation_seconds,
        )
        await record_audit(
            connection, actor, "account.invitation_issued", "account",
            account_id, {"before_state": account["state"], "state": "invited"},
        )
        if not await _submit_link(
            relay, policy, account["email"], "activation", token,
        ):
            raise Unavailable
    return InvitationView()


async def bootstrap_admin(
    database: Database, policy: IdentitySettings, payload: Credentials,
    name: Name,
) -> None:
    """Provision exactly one initial administrator from a local operator."""
    signing_key(policy)
    if len(payload.password.get_secret_value()) < 15:
        raise ValueError("Administrator password must be at least 15 chars.")
    password_hash = await to_thread(
        hash_password, payload.password.get_secret_value(),
    )
    async with database.transaction(write=True) as connection:
        existing = await connection.execute(
            text("SELECT 1 FROM account LIMIT 1"),
        )
        if existing.first() is not None:
            raise Conflict
        admin_id = uuid4().hex
        await connection.execute(text("""
            INSERT INTO account (id, name, email, role, state,
                onboarding_approved, password_hash, activated_at)
            VALUES (:id, :name, :email, 'admin', 'active', 1, :hash, :now)
        """), {
            "id": admin_id, "name": name, "email": payload.email,
            "hash": password_hash, "now": int(time()),
        })
        await record_audit(
            connection, admin_id, "account.bootstrapped", "account", admin_id,
            {"role": "admin", "state": "active"},
        )
