"""Exercise identity and property invariants against real SQLite storage."""

from collections.abc import AsyncIterator
from hashlib import sha256
from pathlib import Path
from secrets import token_urlsafe
from unittest import TestCase
from urllib.parse import urlsplit

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from api.db import Database
from api.identity import (
    Credentials,
    IdentitySettings,
    bootstrap_admin,
    get_email_relay,
)
from api.identity_service import AccountView
from api.main import create_app
from api.settings import Settings

AUTH = "/api/v1/auth"
ACCOUNTS = "/api/v1/admin/accounts"
PROPERTY = "/api/v1/admin/property"
ADMIN = "admin@example.com"
CHECK = TestCase()


class CaptureRelay:
    """Capture only the relay contract fields for an isolated test."""

    def __init__(self) -> None:
        self.submissions: list[tuple[str, str, str]] = []
        self.accept = True

    async def submit(self, recipient: str, template: str, link: str) -> bool:
        """Record a submission without sending email."""
        self.submissions.append((recipient, template, link))
        return self.accept

    def last_token(self) -> str:
        """Extract the newest token out of the captured email link."""
        link = self.submissions[-1][2]
        return urlsplit(link).fragment.removeprefix("token=")


@pytest.fixture
def anyio_backend() -> str:
    """Run the SQLite tests on asyncio."""
    return "asyncio"


@pytest.fixture
async def identity_app(tmp_path: Path) -> AsyncIterator[tuple]:
    """Start a clean application with a locally bootstrapped administrator."""
    application = create_app(
        Settings(
            database_path=tmp_path / "identity.sqlite3",
            attachment_root=tmp_path / "attachments",
        ),
        identity_settings=IdentitySettings(
            signing_key=token_urlsafe(32),
            public_origin="https://workspace.example.com",
        ),
    )
    relay = CaptureRelay()
    application.dependency_overrides[get_email_relay] = lambda: relay
    password = token_urlsafe(24)
    try:
        async with application.router.lifespan_context(application):
            database = application.state.database
            await bootstrap_admin(
                database, application.state.identity_settings,
                Credentials(email=ADMIN, password=password), "Administrator",
            )
            async with AsyncClient(
                transport=ASGITransport(app=application),
                base_url="http://testserver",
            ) as client:
                admin = await _login(client, ADMIN.upper(), password)
                yield client, database, relay, admin
    finally:
        application.dependency_overrides.clear()


async def _login(client: AsyncClient, email: str, password: str) -> dict:
    response = await client.post(
        f"{AUTH}/login", json={"email": email, "password": password},
    )
    CHECK.assertEqual(response.status_code, 200)
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


async def _account(
    client: AsyncClient, admin: dict, email: str,
    *, unit_id: str | None = None,
) -> str:
    payload = {"name": email, "email": email}
    if unit_id is not None:
        payload.update({"role": "resident", "unit_id": unit_id})
    else:
        payload.update({"role": "staff", "onboarding_approved": True})
    response = await client.post(ACCOUNTS, headers=admin, json=payload)
    CHECK.assertEqual(response.status_code, 201)
    CHECK.assertEqual(response.json()["state"], "invited")
    return response.json()["id"]


async def _invite(
    client: AsyncClient, relay: CaptureRelay, admin: dict, account_id: str,
) -> str:
    response = await client.post(
        f"{ACCOUNTS}/{account_id}/invite", headers=admin,
    )
    CHECK.assertEqual(response.status_code, 202)
    CHECK.assertEqual(response.json(), {"status": "relay_accepted"})
    return relay.last_token()


async def _activate(
    client: AsyncClient, token: str, password: str, *, expected: int = 204,
) -> None:
    response = await client.post(
        f"{AUTH}/activate", json={"token": token, "password": password},
    )
    CHECK.assertEqual(response.status_code, expected)


async def _create_node(
    client: AsyncClient, admin: dict, kind: str, payload: dict,
) -> dict:
    response = await client.post(
        f"{PROPERTY}/{kind}", headers=admin, json=payload,
    )
    CHECK.assertEqual(response.status_code, 201)
    return response.json()


async def _hierarchy(client: AsyncClient, admin: dict) -> tuple[dict, dict]:
    building = await _create_node(client, admin, "buildings", {"name": "Oak"})
    block = await _create_node(client, admin, "blocks", {
        "name": "North", "parent_id": building["id"],
    })
    units = []
    for number in ("1", "2"):
        floor = await _create_node(client, admin, "floors", {
            "number": number, "parent_id": block["id"],
        })
        unit = await _create_node(client, admin, "units", {
            "number": "03", "parent_id": floor["id"],
            "occupancy_state": "occupied",
        })
        CHECK.assertEqual(unit["path"], {
            "building_id": building["id"], "building_name": "Oak",
            "block_id": block["id"], "block_name": "North",
            "floor_id": floor["id"], "floor_number": number,
            "unit_id": unit["id"], "unit_number": "03",
        })
        units.append(unit)
    return tuple(units)


async def _snapshot(database: Database) -> tuple:
    queries = (
        "SELECT * FROM account ORDER BY id",
        "SELECT * FROM resident_occupancy ORDER BY id",
        "SELECT * FROM auth_session ORDER BY id",
        "SELECT * FROM account_token ORDER BY digest",
        "SELECT * FROM building ORDER BY id",
        "SELECT * FROM block ORDER BY id",
        "SELECT * FROM floor ORDER BY id",
        "SELECT * FROM unit ORDER BY id",
        "SELECT * FROM audit_entry ORDER BY id",
    )
    async with database.transaction() as connection:
        return tuple([
            (await connection.exec_driver_sql(query)).tuples().all()
            for query in queries
        ])


async def _expire(database: Database, token: str) -> None:
    digest = sha256(token.encode()).hexdigest()
    async with database.transaction(write=True) as connection:
        result = await connection.execute(text("""
            UPDATE account_token SET expires_at = 0 WHERE digest = :digest
        """), {"digest": digest})
        CHECK.assertEqual(result.rowcount, 1)


@pytest.mark.anyio
async def test_invitation_and_session_revocation(identity_app: tuple) -> None:
    """FEAT-001 TASK-003 AC-004: Reject stale links and revoke sessions.

    Run ID: 2ac5bac6fe4f4d9890fdb9a7176c6a9b.
    """
    client, database, relay, admin = identity_app
    email = "staff@example.com"
    password = token_urlsafe(24)
    account_id = await _account(client, admin, email)
    before = await _snapshot(database)
    refused = await client.patch(
        f"{ACCOUNTS}/{account_id}", headers=admin, json={"state": "active"},
    )
    CHECK.assertEqual(refused.status_code, 409)
    sign_in = {"email": email, "password": password}
    invited = await client.post(f"{AUTH}/login", json=sign_in)
    CHECK.assertEqual(invited.status_code, 401)
    CHECK.assertEqual(await _snapshot(database), before)

    expired = await _invite(client, relay, admin, account_id)
    await _expire(database, expired)
    before = await _snapshot(database)
    await _activate(client, expired, password, expected=401)
    CHECK.assertEqual(await _snapshot(database), before)
    superseded = await _invite(client, relay, admin, account_id)
    token = await _invite(client, relay, admin, account_id)
    before = await _snapshot(database)
    for invalid in (token_urlsafe(32), superseded):
        await _activate(client, invalid, password, expected=401)
        CHECK.assertEqual(await _snapshot(database), before)
    await _activate(client, token, password)
    before = await _snapshot(database)
    await _activate(client, token, password, expected=401)
    CHECK.assertEqual(await _snapshot(database), before)

    first = await _login(client, email, password)
    second = await _login(client, email, password)
    logout = await client.post(f"{AUTH}/logout", headers=first)
    CHECK.assertEqual(logout.status_code, 204)
    before = await _snapshot(database)
    CHECK.assertEqual(
        (await client.get(f"{AUTH}/me", headers=first)).status_code, 401,
    )
    CHECK.assertEqual(
        (await client.post(f"{AUTH}/logout", headers=first)).status_code, 401,
    )
    current = await client.get(f"{AUTH}/me", headers=second)
    CHECK.assertEqual(current.status_code, 200)
    CHECK.assertEqual(current.json()["id"], account_id)
    CHECK.assertEqual(await _snapshot(database), before)
    third = await _login(client, email, password)
    deactivated = await client.patch(
        f"{ACCOUNTS}/{account_id}", headers=admin,
        json={"state": "deactivated"},
    )
    CHECK.assertEqual(deactivated.status_code, 200)
    before = await _snapshot(database)
    for session in (first, second, third):
        CHECK.assertEqual(
            (await client.get(f"{AUTH}/me", headers=session)).status_code, 401,
        )
    CHECK.assertEqual(
        (await client.post(f"{AUTH}/login", json=sign_in)).status_code, 401,
    )
    CHECK.assertEqual(await _snapshot(database), before)
    reenabled = await client.patch(
        f"{ACCOUNTS}/{account_id}", headers=admin, json={"state": "active"},
    )
    CHECK.assertEqual(reenabled.status_code, 200)
    for session in (first, second, third):
        stale = await client.get(f"{AUTH}/me", headers=session)
        CHECK.assertEqual(stale.status_code, 401)
    await _login(client, email, password)


@pytest.mark.anyio
async def test_invitation_relay_handoff(identity_app: tuple) -> None:
    """FEAT-001 TASK-003 AC-004: Report relay handoff, not delivery."""
    client, database, relay, admin = identity_app
    email = "handoff@example.com"
    account_id = await _account(client, admin, email)
    account_url = f"{ACCOUNTS}/{account_id}"
    initial = await client.get(account_url, headers=admin)
    CHECK.assertEqual(initial.status_code, 200)

    relay.accept = False
    before = await _snapshot(database)
    failed = await client.post(f"{account_url}/invite", headers=admin)
    CHECK.assertEqual(failed.status_code, 503)
    CHECK.assertEqual(await _snapshot(database), before)
    CHECK.assertEqual(
        failed.json(), {"detail": "Service temporarily unavailable."},
    )
    CHECK.assertEqual(len(relay.submissions), 1)
    failed_token = relay.last_token()
    await _activate(client, failed_token, token_urlsafe(24), expected=401)
    CHECK.assertEqual(await _snapshot(database), before)

    relay.accept = True
    token = await _invite(client, relay, admin, account_id)
    CHECK.assertNotEqual(token, failed_token)
    recipient, template, link = relay.submissions[-1]
    CHECK.assertEqual(recipient, email)
    CHECK.assertEqual(template, "activation")
    CHECK.assertEqual(
        link, f"https://workspace.example.com/activate#token={token}",
    )
    pending = await client.get(account_url, headers=admin)
    CHECK.assertEqual(pending.status_code, 200)
    CHECK.assertEqual(pending.json(), initial.json())
    await _activate(client, token, token_urlsafe(24))


@pytest.mark.anyio
async def test_recovery_is_neutral_and_revokes_sessions(
    identity_app: tuple,
) -> None:
    """FEAT-001 TASK-003 AC-004: Reset safely and reject stale links.

    Run ID: 2ac5bac6fe4f4d9890fdb9a7176c6a9b.
    """
    client, database, relay, admin = identity_app
    email = "staff@example.com"
    password = token_urlsafe(24)
    account_id = await _account(client, admin, email)
    activation = await _invite(client, relay, admin, account_id)
    before = await _snapshot(database)
    wrong_purpose = await client.post(
        f"{AUTH}/reset-password", json={"token": activation,
                                       "password": password},
    )
    CHECK.assertEqual(wrong_purpose.status_code, 401)
    CHECK.assertEqual(await _snapshot(database), before)
    await _activate(client, activation, password)
    session = await _login(client, email, password)
    before = await _snapshot(database)
    submissions = len(relay.submissions)
    unknown = await client.post(
        f"{AUTH}/forgot-password", json={"email": "unknown@example.com"},
    )
    CHECK.assertEqual(len(relay.submissions), submissions)
    CHECK.assertEqual(await _snapshot(database), before)
    relay.accept = False
    rejected = await client.post(
        f"{AUTH}/forgot-password", json={"email": email},
    )
    CHECK.assertEqual(len(relay.submissions), submissions + 1)
    CHECK.assertEqual(relay.submissions[-1][:2], (email, "password_reset"))
    rejected_token = relay.last_token()
    CHECK.assertEqual(await _snapshot(database), before)
    replacement = token_urlsafe(24)
    failed_reset = await client.post(f"{AUTH}/reset-password", json={
        "token": rejected_token, "password": replacement,
    })
    CHECK.assertEqual(failed_reset.status_code, 401)
    CHECK.assertEqual(await _snapshot(database), before)
    relay.accept = True
    expired_request = await client.post(
        f"{AUTH}/forgot-password", json={"email": email},
    )
    expired = relay.last_token()
    await _expire(database, expired)
    before = await _snapshot(database)
    refused = await client.post(f"{AUTH}/reset-password", json={
        "token": expired, "password": replacement,
    })
    CHECK.assertEqual(refused.status_code, 401)
    CHECK.assertEqual(await _snapshot(database), before)
    superseded_request = await client.post(
        f"{AUTH}/forgot-password", json={"email": email},
    )
    CHECK.assertEqual(len(relay.submissions), submissions + 3)
    superseded = relay.last_token()
    accepted = await client.post(
        f"{AUTH}/forgot-password", json={"email": email},
    )
    for response in (
        unknown, rejected, expired_request, superseded_request, accepted,
    ):
        CHECK.assertEqual(response.status_code, 202)
        CHECK.assertEqual(response.json(), {"status": "accepted"})
    CHECK.assertEqual(len(relay.submissions), submissions + 4)
    token = relay.last_token()
    CHECK.assertNotEqual(token, superseded)
    CHECK.assertEqual(relay.submissions[-1][:2], (email, "password_reset"))
    before = await _snapshot(database)
    refused = await client.post(f"{AUTH}/reset-password", json={
        "token": superseded, "password": replacement,
    })
    CHECK.assertEqual(refused.status_code, 401)
    CHECK.assertEqual(await _snapshot(database), before)
    reset = {"token": token, "password": replacement}
    response = await client.post(f"{AUTH}/reset-password", json=reset)
    CHECK.assertEqual(response.status_code, 204)
    before = await _snapshot(database)
    reused = await client.post(f"{AUTH}/reset-password", json=reset)
    CHECK.assertEqual(reused.status_code, 401)
    CHECK.assertEqual(
        (await client.get(f"{AUTH}/me", headers=session)).status_code, 401,
    )
    old_login = await client.post(f"{AUTH}/login", json={
        "email": email, "password": password,
    })
    CHECK.assertEqual(old_login.status_code, 401)
    CHECK.assertEqual(await _snapshot(database), before)
    await _login(client, email, replacement)


@pytest.mark.anyio
async def test_admin_writes_and_audit_commit_together(
    identity_app: tuple,
) -> None:
    """FEAT-001 TASK-003 AC-004: Enforce hierarchy and atomic audits.

    Run ID: 2ac5bac6fe4f4d9890fdb9a7176c6a9b.
    """
    client, database, relay, admin = identity_app
    unit, other_unit = await _hierarchy(client, admin)
    CHECK.assertNotEqual(unit["id"], other_unit["id"])
    CHECK.assertEqual(unit["number"], other_unit["number"])
    CHECK.assertNotEqual(unit["parent_id"], other_unit["parent_id"])
    before = await _snapshot(database)
    duplicate = await client.post(f"{PROPERTY}/units", headers=admin, json={
        "number": unit["number"], "parent_id": unit["parent_id"],
    })
    CHECK.assertEqual(duplicate.status_code, 409)
    CHECK.assertEqual(await _snapshot(database), before)
    invalid_parent = await client.post(
        f"{PROPERTY}/floors", headers=admin,
        json={"number": "3", "parent_id": unit["path"]["building_id"]},
    )
    CHECK.assertEqual(invalid_parent.status_code, 409)
    CHECK.assertEqual(await _snapshot(database), before)

    email = "resident@example.com"
    account_id = await _account(client, admin, email, unit_id=unit["id"])
    before = await _snapshot(database)
    duplicate_account = await client.post(ACCOUNTS, headers=admin, json={
        "name": "Duplicate", "email": email.upper(), "role": "staff",
    })
    CHECK.assertEqual(duplicate_account.status_code, 409)
    CHECK.assertEqual(await _snapshot(database), before)
    password = token_urlsafe(24)
    await _activate(
        client, await _invite(client, relay, admin, account_id), password,
    )
    resident = await _login(client, email, password)
    staff_email = "authorized-staff@example.com"
    staff_id = await _account(client, admin, staff_email)
    await _activate(
        client, await _invite(client, relay, admin, staff_id), password,
    )
    staff = await _login(client, staff_email, password)
    unit_url = f"{PROPERTY}/units/{unit['id']}"
    account_url = f"{ACCOUNTS}/{account_id}"
    audit_url = f"{PROPERTY}/audit"
    before = await _snapshot(database)
    for headers, status in (({}, 401), (resident, 403), (staff, 403)):
        for path, changes in (
            (unit_url, {"number": "99"}),
            (account_url, {"name": "Not allowed"}),
        ):
            denied = await client.patch(path, headers=headers, json=changes)
            CHECK.assertEqual(denied.status_code, status)
            CHECK.assertEqual(await _snapshot(database), before)
        for path in (ACCOUNTS, unit_url, audit_url):
            denied = await client.get(path, headers=headers)
            CHECK.assertEqual(denied.status_code, status)
    CHECK.assertEqual(await _snapshot(database), before)

    duplicate_update = await client.patch(
        f"{ACCOUNTS}/{staff_id}", headers=admin, json={"email": email.upper()},
    )
    CHECK.assertEqual(duplicate_update.status_code, 409)
    CHECK.assertEqual(await _snapshot(database), before)

    saved = await client.patch(unit_url, headers=admin, json={"number": "08"})
    CHECK.assertEqual(saved.status_code, 200)
    detail = (await client.get(unit_url, headers=admin)).json()
    CHECK.assertEqual(detail["path"], saved.json()["path"])
    CHECK.assertEqual(detail["residents"][0]["account_id"], account_id)
    admin_id = (await client.get(f"{AUTH}/me", headers=admin)).json()["id"]
    CHECK.assertEqual(detail["residents"][0]["verified_by"], admin_id)
    history = await client.get(
        audit_url, headers=admin, params={"target_id": unit["id"]},
    )
    CHECK.assertEqual(history.status_code, 200)
    entries = history.json()
    CHECK.assertEqual(len(entries), 2)
    CHECK.assertEqual(entries[0]["actor_id"], admin_id)
    CHECK.assertEqual(entries[0]["action"], "property.updated")
    CHECK.assertGreater(entries[0]["occurred_at"], 0)
    CHECK.assertEqual(entries[0]["details"], {
        "before": unit, "after": saved.json(),
    })
    previous = await client.get(account_url, headers=admin)
    CHECK.assertEqual(previous.status_code, 200)
    moved = await client.patch(
        account_url, headers=admin, json={"unit_id": other_unit["id"]},
    )
    CHECK.assertEqual(moved.status_code, 200)
    account_history = await client.get(
        audit_url, headers=admin, params={"target_id": account_id},
    )
    CHECK.assertEqual(account_history.status_code, 200)
    change = account_history.json()[0]
    CHECK.assertEqual(change["actor_id"], admin_id)
    CHECK.assertEqual(change["action"], "account.updated")
    CHECK.assertEqual(change["details"], {
        "before": AccountView.model_validate(previous.json()).model_dump(),
        "after": AccountView.model_validate(moved.json()).model_dump(),
    })

    await _force_audit_failure(database)
    before = await _snapshot(database)
    for path, changes in (
        (unit_url, {"occupancy_state": "vacant"}),
        (account_url, {"unit_id": unit["id"]}),
    ):
        rolled_back = await client.patch(path, headers=admin, json=changes)
        CHECK.assertEqual(rolled_back.status_code, 409)
        CHECK.assertEqual(await _snapshot(database), before)


async def _force_audit_failure(database: Database) -> None:
    async with database.transaction(write=True) as connection:
        await connection.exec_driver_sql("""
            CREATE TRIGGER reject_audit BEFORE INSERT ON audit_entry
            BEGIN SELECT RAISE(ABORT, 'Audit unavailable'); END
        """)


@pytest.mark.anyio
async def test_move_is_scoped_to_one_resident(identity_app: tuple) -> None:
    """TASK-001 AC-001: Moving a resident revokes only their prior access.

    Run ID: 2ac5bac6fe4f4d9890fdb9a7176c6a9b.
    """
    client, _, relay, admin = identity_app
    original, destination = await _hierarchy(client, admin)
    first_email, second_email = "first@example.com", "second@example.com"
    first_id = await _account(
        client, admin, first_email, unit_id=original["id"],
    )
    second_id = await _account(
        client, admin, second_email, unit_id=original["id"],
    )
    first_token = await _invite(client, relay, admin, first_id)
    password = token_urlsafe(24)
    await _activate(
        client, await _invite(client, relay, admin, second_id), password,
    )
    second = await _login(client, second_email, password)
    move = await client.patch(f"{ACCOUNTS}/{first_id}", headers=admin, json={
        "unit_id": destination["id"],
    })
    CHECK.assertEqual(move.status_code, 200)
    await _activate(client, first_token, password, expected=401)
    await _activate(
        client, await _invite(client, relay, admin, first_id), password,
    )
    first = await _login(client, first_email, password)
    first_me = await client.get(f"{AUTH}/me", headers=first)
    second_me = await client.get(f"{AUTH}/me", headers=second)
    CHECK.assertEqual(first_me.json()["unit_id"], destination["id"])
    CHECK.assertEqual(second_me.json()["unit_id"], original["id"])
    ended = await client.patch(
        f"{ACCOUNTS}/{first_id}", headers=admin, json={"unit_id": None},
    )
    CHECK.assertEqual(ended.json()["state"], "deactivated")
    CHECK.assertEqual(
        (await client.get(f"{AUTH}/me", headers=first)).status_code, 401,
    )
    CHECK.assertEqual(
        (await client.get(f"{AUTH}/me", headers=second)).status_code, 200,
    )


@pytest.mark.anyio
async def test_role_correction_keeps_occupancy_history(
    identity_app: tuple,
) -> None:
    """TASK-001 AC-002: Audit a role correction without losing history.

    Run ID: 2ac5bac6fe4f4d9890fdb9a7176c6a9b.
    """
    client, database, _, admin = identity_app
    unit, _ = await _hierarchy(client, admin)
    account_id = await _account(
        client, admin, "correction@example.com", unit_id=unit["id"],
    )
    response = await client.patch(
        f"{ACCOUNTS}/{account_id}", headers=admin,
        json={"role": "staff", "unit_id": None, "onboarding_approved": True},
    )
    CHECK.assertEqual(response.status_code, 200)
    account = response.json()
    CHECK.assertEqual(account["role"], "staff")
    CHECK.assertIsNone(account["unit_id"])
    async with database.transaction() as connection:
        history = await connection.execute(text("""
            SELECT unit_id, ended_by, ended_at FROM resident_occupancy
            WHERE account_id = :id
        """), {"id": account_id})
        association = history.mappings().one()
    CHECK.assertEqual(association["unit_id"], unit["id"])
    CHECK.assertIsNotNone(association["ended_at"])
    audit = await client.get(f"{PROPERTY}/audit", headers=admin)
    change = next(entry for entry in audit.json()
                  if entry["action"] == "account.updated")
    CHECK.assertEqual(change["actor_id"], association["ended_by"])
    CHECK.assertEqual(change["details"]["before"]["unit_id"], unit["id"])
    CHECK.assertEqual(
        change["details"]["after"],
        AccountView.model_validate(account).model_dump(),
    )


@pytest.mark.anyio
async def test_current_occupancy_requires_occupied_unit(
    identity_app: tuple,
) -> None:
    """FEAT-001 TASK-003 AC-004: Reject unverified or vacant assignments.

    Run ID: 2ac5bac6fe4f4d9890fdb9a7176c6a9b.
    """
    client, database, relay, admin = identity_app
    occupied, vacant = await _hierarchy(client, admin)
    response = await client.patch(
        f"{PROPERTY}/units/{vacant['id']}", headers=admin,
        json={"occupancy_state": "vacant"},
    )
    CHECK.assertEqual(response.status_code, 200)
    for role in ("resident", "staff"):
        pending = await client.post(ACCOUNTS, headers=admin, json={
            "name": "Pending", "email": f"pending-{role}@example.com",
            "role": role,
        })
        CHECK.assertEqual(pending.status_code, 201)
        pending_id = pending.json()["id"]
        before = await _snapshot(database)
        refused = await client.post(
            f"{ACCOUNTS}/{pending_id}/invite", headers=admin,
        )
        CHECK.assertEqual(refused.status_code, 409)
        CHECK.assertEqual(await _snapshot(database), before)
    CHECK.assertEqual(relay.submissions, [])

    account_id = await _account(
        client, admin, "occupancy@example.com", unit_id=occupied["id"],
    )
    before = await _snapshot(database)
    refused = await client.patch(f"{ACCOUNTS}/{account_id}", headers=admin,
                                 json={"unit_id": vacant["id"]})
    CHECK.assertEqual(refused.status_code, 409)
    CHECK.assertEqual(await _snapshot(database), before)
    parameters = {"account": account_id, "unit": vacant["id"]}
    with pytest.raises(IntegrityError):
        async with database.transaction(write=True) as connection:
            await connection.execute(text("""
                UPDATE resident_occupancy SET unit_id = :unit
                WHERE account_id = :account
            """), parameters)
    response = await client.patch(
        f"{ACCOUNTS}/{account_id}", headers=admin, json={"unit_id": None},
    )
    CHECK.assertEqual(response.status_code, 200)
    with pytest.raises(IntegrityError):
        async with database.transaction(write=True) as connection:
            await connection.execute(text("""
                UPDATE resident_occupancy
                SET unit_id = :unit, ended_by = NULL, ended_at = NULL
                WHERE account_id = :account
            """), parameters)
