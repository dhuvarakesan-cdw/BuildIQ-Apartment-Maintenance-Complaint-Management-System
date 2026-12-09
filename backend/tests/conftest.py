"""Provide shared fixtures for SQLite-backed API tests."""

from collections.abc import AsyncIterator, Awaitable, Callable
from secrets import token_urlsafe
from time import time
from unittest import TestCase

import jwt
import pytest
from httpx import ASGITransport, AsyncClient
from workflow_support import (
    COMPLAINTS,
    RESPONSE_WINDOW,
    SUBMITTED_AT,
    WorkflowAPI,
)

from api.complaint_policy import get_workflow_clock
from api.db import Database
from api.identity_access import AUDIENCE, ISSUER, IdentitySettings
from api.main import create_app
from api.settings import Settings
from api.workflow import WorkflowSettings

_CHECK = TestCase()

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


@pytest.fixture
def anyio_backend() -> str:
    """Use the asyncio backend required by the SQLite driver."""
    return "asyncio"


@pytest.fixture
async def api(
    tmp_path, seed_actor, seed_resident,
) -> AsyncIterator[WorkflowAPI]:
    """Create one intake and scoped accounts with real revocable sessions."""
    key = token_urlsafe(32)
    root = tmp_path / "attachments"
    app = create_app(
        Settings(database_path=tmp_path / "test.sqlite3", attachment_root=root,
                 environment="test"),
        identity_settings=IdentitySettings(signing_key=key),
        workflow_settings=WorkflowSettings(
            response_window_seconds=RESPONSE_WINDOW,
        ),
    )
    async with app.router.lifespan_context(app):
        database = app.state.database
        auth = {"owner": await seed_resident(database, key)}
        for account, role, unit in (
            ("admin", "admin", None), ("first", "staff", None),
            ("second", "staff", None), ("other", "resident", "unit"),
        ):
            auth[account] = await seed_actor(
                database, key, account, role, unit,
            )
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver",
        ) as client:
            state = WorkflowAPI(
                app, client, database, auth, COMPLAINTS, root, SUBMITTED_AT,
            )

            def current_time() -> int:
                return state.now

            def clock_dependency() -> Callable[[], int]:
                return current_time

            app.dependency_overrides[get_workflow_clock] = clock_dependency
            try:
                result = await client.post(
                    COMPLAINTS,
                    headers={**auth["owner"], "Idempotency-Key": "one"},
                    json={
                        "title": "Sink leak",
                        "description": "Water under sink",
                        "location": "Kitchen", "category_id": "plumbing",
                        "priority_id": "priority",
                    },
                )
                _CHECK.assertEqual(result.status_code, 201, result.text)
                row = result.json()
                _CHECK.assertEqual(row["submitted_at"], SUBMITTED_AT)
                state.path = f"{COMPLAINTS}/{row['reference']}"
                yield state
            finally:
                app.dependency_overrides.clear()
