"""Authenticate persisted sessions inside protected transactions."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from time import time
from typing import Annotated

import jwt
from fastapi import Depends, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import AnyHttpUrl, Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy import text
from sqlalchemy.engine import RowMapping
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncConnection

from .db import Database
from .errors import Conflict, Forbidden, Unauthenticated, Unavailable
from .identity_service import is_eligible

ISSUER = "maintenance-identity"
AUDIENCE = "maintenance-api"
Bearer = Annotated[
    HTTPAuthorizationCredentials | None,
    Depends(HTTPBearer(auto_error=False)),
]


class IdentitySettings(BaseSettings):
    """Set explicit signing, expiry and public link policy."""

    model_config = SettingsConfigDict(
        env_prefix="APP_IDENTITY_", frozen=True, hide_input_in_errors=True,
    )

    signing_key: SecretStr | None = None
    public_origin: AnyHttpUrl | None = None
    session_seconds: int = Field(default=28_800, ge=60, le=86_400)
    activation_seconds: int = Field(default=86_400, ge=60, le=604_800)
    recovery_seconds: int = Field(default=1_800, ge=60, le=3_600)

    @field_validator("signing_key")
    @classmethod
    def validate_key(cls, value: SecretStr | None) -> SecretStr | None:
        """Require a key with enough bytes for HS256 when configured."""
        if value and len(value.get_secret_value().encode()) < 32:
            raise ValueError("Signing key must be at least 32 bytes.")
        return value

    @field_validator("public_origin")
    @classmethod
    def validate_origin(cls, value: AnyHttpUrl | None) -> AnyHttpUrl | None:
        """Prevent request-supplied hosts and non-HTTPS account links."""
        if value and (
            value.scheme != "https" or value.path not in (None, "/")
            or value.username or value.password or value.query is not None
            or value.fragment is not None
        ):
            raise ValueError("Public origin must be an HTTPS origin.")
        return value


def get_identity_settings(request: Request) -> IdentitySettings:
    """Return the configured identity policy."""
    return request.app.state.identity_settings


Policy = Annotated[IdentitySettings, Depends(get_identity_settings)]


def signing_key(policy: IdentitySettings) -> str:
    """Return a configured signing key or refuse the operation."""
    if not policy.signing_key:
        raise Unavailable
    return policy.signing_key.get_secret_value()


async def require_session(
    connection: AsyncConnection, bearer: Bearer, policy: IdentitySettings,
) -> tuple[RowMapping, str]:
    """Authenticate a live session and return its current account and ID."""
    if bearer is None or len(bearer.credentials) > 2048:
        raise Unauthenticated
    try:
        claims = jwt.decode(
            bearer.credentials, signing_key(policy), algorithms=["HS256"],
            issuer=ISSUER, audience=AUDIENCE,
            options={"require": ["sub", "jti", "iat", "exp"]},
        )
    except jwt.InvalidTokenError as exc:
        raise Unauthenticated from exc
    session_id = claims["jti"]
    query = text("""
        SELECT identity.* FROM auth_session AS session
        JOIN account_identity AS identity ON identity.id = session.account_id
        WHERE session.id = :session AND identity.id = :subject
          AND session.revoked_at IS NULL AND session.expires_at > :now
          AND identity.state = 'active'
    """)
    result = await connection.execute(query, {
        "session": session_id, "subject": claims["sub"], "now": int(time()),
    })
    row = result.mappings().one_or_none()
    if row is None or not is_eligible(row):
        raise Unauthenticated
    return row, session_id


@asynccontextmanager
async def admin_transaction(
    database: Database, bearer: Bearer, policy: IdentitySettings,
    *, write: bool = False,
) -> AsyncIterator[tuple[AsyncConnection, str]]:
    """Authorize inside the transaction that reads or writes admin data."""
    try:
        async with database.transaction(write=write) as connection:
            actor, _ = await require_session(connection, bearer, policy)
            if actor["role"] != "admin":
                raise Forbidden
            yield connection, actor["id"]
    except IntegrityError as exc:
        raise Conflict from exc
