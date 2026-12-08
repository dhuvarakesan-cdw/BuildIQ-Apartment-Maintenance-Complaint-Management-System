"""Provide shared fixtures for SQLite-backed API tests."""

from collections.abc import Awaitable, Callable
from time import time

import jwt
import pytest

from api.db import Database
from api.identity_access import AUDIENCE, ISSUER

_SeedActor = Callable[
    [Database, str, str, str, str | None], Awaitable[dict[str, str]]
]
_SeedResident = Callable[[Database, str], Awaitable[dict[str, str]]]


@pytest.fixture
def seed_actor() -> _SeedActor:
    """Return a factory for active accounts and persisted sessions."""
    return _seed_actor


async def _seed_actor(
    database: Database, key: str, actor_id: str, role: str,
    unit: str | None,
) -> dict[str, str]:
    now = int(time())
    session = f"{actor_id}-session"
    async with database.transaction(write=True) as connection:
        await connection.exec_driver_sql("""
            INSERT INTO account (id, name, email, role, state,
                                 onboarding_approved, password_hash,
                                 activated_at)
            VALUES (?, ?, ?, ?, 'active', ?, 'unused', 1)
        """, (actor_id, actor_id, f"{actor_id}@example.invalid", role,
              int(role != "resident")))
        if unit is not None:
            await connection.exec_driver_sql("""
                INSERT INTO resident_occupancy
                    (id, account_id, unit_id, verified_by, verified_at)
                VALUES (?, ?, ?, ?, 1)
            """, (f"{actor_id}-occupancy", actor_id, unit, actor_id))
        await connection.exec_driver_sql("""
            INSERT INTO auth_session (id, account_id, expires_at)
            VALUES (?, ?, ?)
        """, (session, actor_id, now + 3600))
    token = jwt.encode({
        "sub": actor_id, "jti": session, "iat": now, "exp": now + 3600,
        "iss": ISSUER, "aud": AUDIENCE,
    }, key, algorithm="HS256")
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
def seed_resident(seed_actor: _SeedActor) -> _SeedResident:
    """Return a factory for a verified resident and intake defaults."""
    async def create_resident(
        database: Database, key: str,
    ) -> dict[str, str]:
        statements = (
            "INSERT INTO building VALUES ('bld', 'Oak')",
            "INSERT INTO block VALUES ('block', 'bld', 'North')",
            "INSERT INTO floor VALUES ('floor', 'block', '1')",
            "INSERT INTO unit VALUES ('unit', 'floor', '01', 'occupied')",
        )
        async with database.transaction(write=True) as connection:
            for statement in statements:
                await connection.exec_driver_sql(statement)
            await connection.exec_driver_sql(
                "INSERT INTO maintenance_priority VALUES (?, ?, ?, ?)",
                ("priority", "Test target", 1, 3600),
            )
        return await seed_actor(database, key, "resident", "resident", "unit")

    return create_resident
