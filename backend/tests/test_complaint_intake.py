"""Verify complaint retry behavior with real SQLite transactions."""

from asyncio import gather
from pathlib import Path
from secrets import token_urlsafe
from time import time
from unittest import TestCase

import jwt
import pytest
from httpx import ASGITransport, AsyncClient

from api.db import Database
from api.identity_access import AUDIENCE, ISSUER, IdentitySettings
from api.main import create_app
from api.settings import Settings

_COMPLAINTS = "/api/v1/complaints"
_CHECK = TestCase()


@pytest.fixture
def anyio_backend() -> str:
    """Run the tests on asyncio."""
    return "asyncio"


async def _seed_resident(database: Database, key: str) -> dict[str, str]:
    now = int(time())
    statements = (
        "INSERT INTO building VALUES ('bld', 'Oak')",
        "INSERT INTO block VALUES ('block', 'bld', 'North')",
        "INSERT INTO floor VALUES ('floor', 'block', '1')",
        "INSERT INTO unit VALUES ('unit', 'floor', '01', 'occupied')",
        """INSERT INTO account (id, name, email, role, state,
                               onboarding_approved, password_hash,
                               activated_at)
           VALUES ('resident', 'Resident', 'resident@example.invalid',
                   'resident', 'active', 0, 'unused', 1)""",
        """INSERT INTO resident_occupancy
               (id, account_id, unit_id, verified_by, verified_at)
           VALUES ('occupancy', 'resident', 'unit', 'resident', 1)""",
        """INSERT INTO maintenance_priority
           VALUES ('priority', 'Test target', 1, 3600)""",
    )
    async with database.transaction(write=True) as connection:
        for statement in statements:
            await connection.exec_driver_sql(statement)
        await connection.exec_driver_sql("""
            INSERT INTO auth_session (id, account_id, expires_at)
            VALUES ('session', 'resident', ?)
        """, (now + 3600,))
    token = jwt.encode({
        "sub": "resident", "jti": "session", "iat": now, "exp": now + 3600,
        "iss": ISSUER, "aud": AUDIENCE,
    }, key, algorithm="HS256")
    return {"Authorization": f"Bearer {token}"}


async def _submit(client: AsyncClient, auth: dict[str, str]) -> list[str]:
    payload = {
        "title": "  Kitchen tap leaks  ",
        "description": "The tap drips even when it is turned off.",
        "location": "Kitchen sink",
        "category_id": "plumbing",
        "priority_id": "priority",
    }
    headers = {**auth, "Idempotency-Key": "logical-intake"}
    normalized = {**payload, "title": payload["title"].strip()}
    first, second = await gather(
        client.post(_COMPLAINTS, json=payload, headers=headers),
        client.post(_COMPLAINTS, json=normalized, headers=headers),
    )
    _CHECK.assertCountEqual(
        [first.status_code, second.status_code], [201, 200],
    )
    original = first.json()
    _CHECK.assertEqual(second.json(), original)
    _CHECK.assertEqual(original["title"], normalized["title"])
    _CHECK.assertEqual(original["unit_id"], "unit")
    _CHECK.assertEqual(original["status"], "Submitted")
    _CHECK.assertEqual(original["due_at"] - original["submitted_at"], 3600)
    conflict = await client.post(
        _COMPLAINTS, json={**payload, "location": "Bathroom"}, headers=headers,
    )
    _CHECK.assertEqual(conflict.status_code, 409)
    separate = await client.post(
        _COMPLAINTS, json=payload,
        headers={**auth, "Idempotency-Key": "intentional-second-intake"},
    )
    _CHECK.assertEqual(separate.status_code, 201)
    references = [original["reference"], separate.json()["reference"]]
    _CHECK.assertNotEqual(*references)
    return references


@pytest.mark.anyio
async def test_concurrent_complaint_retry_is_atomic(tmp_path: Path) -> None:
    """FEAT-002 TASK-001 AC-001: Concurrent retries share one reference,
    initial history and confirmation; a new key creates a separate intake.
    """
    signing_key = token_urlsafe(32)
    application = create_app(
        Settings(
            database_path=tmp_path / "intake.sqlite3",
            attachment_root=tmp_path / "attachments",
        ),
        identity_settings=IdentitySettings(signing_key=signing_key),
    )
    async with application.router.lifespan_context(application):
        database: Database = application.state.database
        auth = await _seed_resident(database, signing_key)
        async with AsyncClient(
            transport=ASGITransport(app=application),
            base_url="http://testserver",
        ) as client:
            references = await _submit(client, auth)

        async with database.transaction() as connection:
            complaints = await connection.exec_driver_sql(
                "SELECT reference FROM complaint",
            )
            history = await connection.exec_driver_sql("""
                SELECT complaint_reference, from_status, to_status, actor_id
                FROM complaint_history
            """)
            events = await connection.exec_driver_sql("""
                SELECT complaint_reference, recipient_id, kind
                FROM notification_event
            """)
            retries = await connection.exec_driver_sql(
                "SELECT complaint_reference FROM complaint_retry",
            )
            _CHECK.assertCountEqual(complaints.scalars().all(), references)
            _CHECK.assertCountEqual(retries.scalars().all(), references)
            _CHECK.assertCountEqual(history.all(), [
                (reference, None, "Submitted", "resident")
                for reference in references
            ])
            _CHECK.assertCountEqual(events.all(), [
                (reference, "resident", "complaint_submitted")
                for reference in references
            ])
