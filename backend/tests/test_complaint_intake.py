"""Verify complaint intake and scoped reads through the SQLite-backed API."""

from asyncio import gather
from collections.abc import AsyncIterator
from pathlib import Path
from secrets import token_urlsafe
from typing import NamedTuple
from unittest import TestCase

import pytest
from httpx import ASGITransport, AsyncClient, Response

from api.complaints import IntakeSettings
from api.db import Database
from api.identity_access import IdentitySettings
from api.main import create_app
from api.settings import Settings

_COMPLAINTS = "/api/v1/complaints"
_CONFIG = "/api/v1/admin/maintenance"
_OPTIONS = f"{_COMPLAINTS}/intake-options"
_TEST_GUIDANCE = "Synthetic guidance for the emergency notice test only."
_INTAKE = {
    "title": "Kitchen tap leaks",
    "description": "The tap drips even when it is turned off.",
    "location": "Kitchen sink",
    "category_id": "plumbing",
    "priority_id": "priority",
}
_CHECK = TestCase()


class IntakeAPI(NamedTuple):
    """Keep the client and per-actor session headers together."""

    client: AsyncClient
    owner: dict[str, str]
    other: dict[str, str]
    admin: dict[str, str]
    staff: dict[str, str]


@pytest.fixture
def anyio_backend() -> str:
    """Run the tests on asyncio."""
    return "asyncio"


@pytest.fixture
async def intake_api(
    tmp_path: Path, seed_actor, seed_resident,
) -> AsyncIterator[IntakeAPI]:
    """Start a migrated API with isolated accounts and synthetic guidance."""
    key = token_urlsafe(32)
    app = create_app(
        Settings(
            database_path=tmp_path / "intake.sqlite3",
            attachment_root=tmp_path / "attachments",
            environment="test",
        ),
        identity_settings=IdentitySettings(signing_key=key),
        intake_settings=IntakeSettings(
            approved_emergency_guidance=_TEST_GUIDANCE,
        ),
    )
    async with app.router.lifespan_context(app):
        database = app.state.database
        owner = await seed_resident(database, key)
        other = await seed_actor(database, key, "other", "resident", "unit")
        admin = await seed_actor(database, key, "admin", "admin", None)
        staff = await seed_actor(database, key, "staff", "staff", None)
        await seed_actor(database, key, "unverified", "resident", None)
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver",
        ) as client:
            yield IntakeAPI(client, owner, other, admin, staff)


def _assert_invalid(response: Response, field: str) -> None:
    _CHECK.assertEqual(response.status_code, 422, response.text)
    _CHECK.assertIn(["body", field], [
        error["loc"] for error in response.json()["detail"]
    ])


@pytest.mark.anyio
@pytest.mark.parametrize("field", list(_INTAKE))
async def test_intake_requires_nonblank_fields(
    intake_api: IntakeAPI, field: str,
) -> None:
    """FEAT-002 TASK-004 AC-004: Reject missing and blank intake fields."""
    client, owner, _, _, _ = intake_api
    incomplete = {**_INTAKE}
    incomplete.pop(field)
    headers = {**owner, "Idempotency-Key": "incomplete"}
    for payload in (incomplete, {**_INTAKE, field: ""}):
        response = await client.post(
            _COMPLAINTS, headers=headers, json=payload,
        )
        _assert_invalid(response, field)
    queue = await client.get(_COMPLAINTS, headers=owner)
    _CHECK.assertEqual(queue.status_code, 200)
    _CHECK.assertEqual(queue.json(), [])


@pytest.mark.anyio
@pytest.mark.parametrize(("actor", "changes", "field"), [
    ("owner", {"channel": "Phone"}, "channel"),
    ("owner", {"channel": "Email"}, "channel"),
    ("owner", {"subject_id": "other"}, "subject_id"),
    ("owner", {"unit_id": "unit"}, "unit_id"),
    ("admin", {"subject_id": "resident"}, "channel"),
    ("admin", {"channel": "Phone"}, "subject_id"),
    ("admin", {"channel": "Phone", "subject_id": "unverified"}, "subject_id"),
    ("admin", {"channel": "In person", "subject_id": "staff"}, "subject_id"),
])
async def test_intake_enforces_channel_and_verified_subject(
    intake_api: IntakeAPI, actor: str, changes: dict[str, str], field: str,
) -> None:
    """FEAT-002 TASK-004 AC-004: Reject unsafe channels or subjects."""
    rejected = await intake_api.client.post(
        _COMPLAINTS, json={**_INTAKE, **changes},
        headers={**getattr(intake_api, actor), "Idempotency-Key": "invalid"},
    )
    _assert_invalid(rejected, field)


@pytest.mark.anyio
async def test_intake_requires_key_and_supported_role(
    intake_api: IntakeAPI,
) -> None:
    """FEAT-002 TASK-004 AC-004: Reject keyless and staff submissions."""
    client, owner, _, _, staff = intake_api
    missing = await client.post(_COMPLAINTS, json=_INTAKE, headers=owner)
    _CHECK.assertEqual(missing.status_code, 422)
    _CHECK.assertIn(["header", "Idempotency-Key"], [
        error["loc"] for error in missing.json()["detail"]
    ])
    denied = await client.post(
        _COMPLAINTS, json=_INTAKE,
        headers={**staff, "Idempotency-Key": "staff-intake"},
    )
    _CHECK.assertEqual(denied.status_code, 403)


@pytest.mark.anyio
async def test_intake_options_include_configured_emergency_notice(
    intake_api: IntakeAPI,
) -> None:
    """FEAT-002 TASK-004 AC-004: Show the test-only notice without contacts."""
    response = await intake_api.client.get(_OPTIONS, headers=intake_api.owner)
    _CHECK.assertEqual(response.status_code, 200)
    options = response.json()
    _CHECK.assertEqual(options["emergency_guidance"], _TEST_GUIDANCE)
    _CHECK.assertEqual(
        options["emergency_notice"],
        "Complaint intake does not request emergency response.",
    )


@pytest.mark.anyio
async def test_maintenance_configuration_filters_and_preserves_snapshots(
    intake_api: IntakeAPI,
) -> None:
    """FEAT-002 TASK-004 AC-004: Apply new config without rewriting intake."""
    client, owner, _, admin, _ = intake_api
    categories = f"{_CONFIG}/categories"
    priorities = f"{_CONFIG}/priorities"
    denied = await client.get(categories, headers=owner)
    _CHECK.assertEqual(denied.status_code, 403)
    existing = await client.get(_OPTIONS, headers=owner)
    _CHECK.assertEqual(existing.status_code, 200)
    _CHECK.assertIn(
        {"id": "plumbing", "name": "Plumbing", "active": True,
         "target_seconds": None}, existing.json()["categories"],
    )
    _CHECK.assertEqual(existing.json()["priorities"], [{
        "id": "priority", "name": "Test target", "target_seconds": 3600,
        "active": True,
    }])

    category = await client.post(
        categories, headers=admin, json={"name": "Test ventilation"},
    )
    priority = await client.post(
        priorities, headers=admin,
        json={"name": "Test expedited", "target_seconds": 7200},
    )
    _CHECK.assertEqual(category.status_code, 201, category.text)
    _CHECK.assertEqual(priority.status_code, 201, priority.text)
    category_id, priority_id = category.json()["id"], priority.json()["id"]
    updated = await client.get(_OPTIONS, headers=owner)
    _CHECK.assertEqual(updated.status_code, 200)
    _CHECK.assertIn(category_id, {item["id"] for item in updated.json()[
        "categories"
    ]})
    _CHECK.assertIn(priority.json(), updated.json()["priorities"])

    payload = {**_INTAKE, "category_id": category_id,
               "priority_id": priority_id}
    created = await client.post(
        _COMPLAINTS, json=payload,
        headers={**owner, "Idempotency-Key": "new-config"},
    )
    _CHECK.assertEqual(created.status_code, 201, created.text)
    complaint = created.json()
    _CHECK.assertEqual(complaint["category_name"], "Test ventilation")
    _CHECK.assertEqual(complaint["priority_name"], "Test expedited")
    _CHECK.assertEqual(complaint["due_at"] - complaint["submitted_at"], 7200)

    for path, option_id, changes in (
        (categories, category_id, {"name": "Renamed ventilation"}),
        (priorities, priority_id, {"target_seconds": 10800}),
    ):
        retired = await client.patch(
            f"{path}/{option_id}", headers=admin,
            json={**changes, "active": False},
        )
        _CHECK.assertEqual(retired.status_code, 200, retired.text)
        all_options = await client.get(path, headers=admin)
        _CHECK.assertEqual(all_options.status_code, 200)
        _CHECK.assertIn(retired.json(), all_options.json())

    active = await client.get(_OPTIONS, headers=owner)
    _CHECK.assertEqual(active.status_code, 200)
    _CHECK.assertEqual(active.json(), existing.json())
    for field, value in (("category_id", category_id),
                         ("priority_id", priority_id)):
        rejected = await client.post(
            _COMPLAINTS, json={**_INTAKE, field: value},
            headers={**owner, "Idempotency-Key": f"retired-{field}"},
        )
        _assert_invalid(rejected, field)
    detail = await client.get(
        f"{_COMPLAINTS}/{complaint['reference']}", headers=owner,
    )
    _CHECK.assertEqual(detail.status_code, 200)
    snapshot_fields = ("category_name", "priority_name", "target_seconds",
                       "due_at")
    for field in snapshot_fields:
        _CHECK.assertEqual(detail.json()[field], complaint[field])


@pytest.mark.anyio
async def test_queue_and_history_scope_includes_assisted_submissions(
    intake_api: IntakeAPI,
) -> None:
    """FEAT-002 TASK-004 AC-004: Scope applicant and admin queue/history."""
    client, owner, other, admin, staff = intake_api
    records = []
    for auth, channel, subject in (
        (owner, "Portal", None),
        (admin, "Phone", "resident"),
        (admin, "In person", "other"),
    ):
        response = await client.post(
            _COMPLAINTS,
            json={**_INTAKE, "channel": channel, "subject_id": subject},
            headers={**auth, "Idempotency-Key": f"intake-{len(records)}"},
        )
        _CHECK.assertEqual(response.status_code, 201, response.text)
        record = response.json()
        _CHECK.assertEqual(record["channel"], channel)
        _CHECK.assertEqual(record["unit_id"], "unit")
        records.append(record)

    portal, phone, in_person = records
    for auth, visible in (
        (owner, [portal, phone]), (other, [in_person]), (admin, records),
    ):
        queue = await client.get(_COMPLAINTS, headers=auth)
        _CHECK.assertEqual(queue.status_code, 200)
        newest = sorted(visible, key=_queue_order, reverse=True)
        _CHECK.assertEqual(
            [item["reference"] for item in queue.json()],
            [item["reference"] for item in newest],
        )
    for auth, expected in ((owner, 200), (other, 404), (admin, 200)):
        detail = await client.get(
            f"{_COMPLAINTS}/{phone['reference']}", headers=auth,
        )
        _CHECK.assertEqual(detail.status_code, expected)
        if expected == 200:
            view = detail.json()
            history = [{
                "to_status": "Submitted", "occurred_at": phone["submitted_at"],
            }]
            if auth == admin:
                history[0]["actor_id"] = "admin"
                _CHECK.assertEqual(view["subject_id"], "resident")
                _CHECK.assertEqual(view["submitted_by"], "admin")
            else:
                _CHECK.assertNotIn("subject_id", view)
                _CHECK.assertNotIn("submitted_by", view)
            _CHECK.assertEqual(view["history"], history)
    staff_queue = await client.get(_COMPLAINTS, headers=staff)
    _CHECK.assertEqual(staff_queue.status_code, 200)
    _CHECK.assertEqual(staff_queue.json(), [])


def _queue_order(record: dict) -> tuple[int, str]:
    return record["submitted_at"], record["reference"]


async def _submit(client: AsyncClient, auth: dict[str, str]) -> list[str]:
    payload = {**_INTAKE, "title": "  Kitchen tap leaks  "}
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
    detail = await client.get(
        f"{_COMPLAINTS}/{original['reference']}", headers=auth,
    )
    _CHECK.assertEqual(detail.status_code, 200, detail.text)
    _CHECK.assertEqual(detail.json()["location"], payload["location"])
    separate = await client.post(
        _COMPLAINTS, json=payload,
        headers={**auth, "Idempotency-Key": "intentional-second-intake"},
    )
    _CHECK.assertEqual(separate.status_code, 201)
    references = [original["reference"], separate.json()["reference"]]
    _CHECK.assertNotEqual(*references)
    return references


@pytest.mark.anyio
async def test_concurrent_complaint_retry_is_atomic(
    tmp_path: Path, seed_resident,
) -> None:
    """FEAT-002 TASK-004 AC-004: Concurrent retries share one reference,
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
        auth = await seed_resident(database, signing_key)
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
