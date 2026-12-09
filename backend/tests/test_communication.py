"""Verify thread and inbox authorization against real SQLite state."""

import asyncio
from collections.abc import AsyncIterator
from dataclasses import dataclass
from secrets import token_urlsafe
from unittest import TestCase

import pytest
from httpx import ASGITransport, AsyncClient, Response
from sqlalchemy.exc import IntegrityError

from api.complaint_policy import get_workflow_clock
from api.db import Database
from api.identity_access import IdentitySettings
from api.main import create_app
from api.notification_events import write_notification_event
from api.settings import Settings

_CHECK = TestCase()
_COMPLAINTS = "/api/v1/complaints"
_INBOX = "/api/v1/notifications"
_INTAKE = {
    "title": "Sink leak", "description": "Water under sink",
    "location": "Kitchen", "category_id": "plumbing",
    "priority_id": "priority",
}


@dataclass
class CommunicationAPI:
    """Hold the seeded complaint, actors, and request client."""

    client: AsyncClient
    headers: dict[str, dict[str, str]]
    database: Database
    reference: str
    now: int = 1_800_000_000

    @property
    def complaint_path(self) -> str:
        """Return the API path for the seeded complaint."""
        return f"{_COMPLAINTS}/{self.reference}"

    async def request(
        self, actor: str, method: str, path: str, **kwargs,
    ) -> Response:
        """Send a request with the actor's persisted session."""
        return await self.client.request(
            method, path, headers=self.headers[actor], **kwargs,
        )

    async def assignment_action(
        self, action: str, revision: int, **payload,
    ) -> None:
        """Perform a real workflow transition as administrator."""
        result = await self.request(
            "admin", "POST", f"{self.complaint_path}/actions/{action}",
            json={"expected_revision": revision, **payload},
        )
        _CHECK.assertEqual(result.status_code, 200, result.text)


@pytest.fixture
def anyio_backend() -> str:
    """Use the asyncio backend required by SQLite."""
    return "asyncio"


@pytest.fixture
async def api(tmp_path, seed_actor, seed_resident) -> AsyncIterator[
    CommunicationAPI
]:
    """Create a resident complaint with one assigned staff member."""
    key = token_urlsafe(32)
    app = create_app(
        Settings(database_path=tmp_path / "communication.sqlite3",
                 attachment_root=tmp_path / "attachments"),
        identity_settings=IdentitySettings(signing_key=key),
    )
    async with app.router.lifespan_context(app):
        database = app.state.database
        headers = {"resident": await seed_resident(database, key)}
        for account, role, unit in (
            ("admin", "admin", None), ("other-admin", "admin", None),
            ("staff", "staff", None), ("other-staff", "staff", None),
            ("neighbor", "resident", "unit"),
        ):
            headers[account] = await seed_actor(
                database, key, account, role, unit,
            )
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver",
        ) as client:
            created = await client.post(
                _COMPLAINTS,
                headers={**headers["resident"], "Idempotency-Key": "thread"},
                json=_INTAKE,
            )
            _CHECK.assertEqual(created.status_code, 201, created.text)
            state = CommunicationAPI(
                client, headers, database, created.json()["reference"],
            )

            def clock() -> int:
                return state.now

            def clock_dependency():
                return clock

            app.dependency_overrides[get_workflow_clock] = clock_dependency
            try:
                await state.assignment_action("review", 0)
                await state.assignment_action("assign", 1, staff_id="staff")
                yield state
            finally:
                app.dependency_overrides.clear()


def _body(response: Response, status: int = 200) -> dict:
    _CHECK.assertEqual(response.status_code, status, response.text)
    return response.json()


@pytest.mark.anyio
async def test_thread_requires_current_participant(api: CommunicationAPI):
    """Run 2563ad4f26d246598ff327b8c5e93f66 TASK-001 AC-001.

    Also covers TASK-004 AC-004 sender, time, and thread scope.
    Verify participant-only reads/writes and honest plain-text projection.
    """
    path = f"{api.complaint_path}/messages"
    plain_text = "<b>Water under the sink</b>\nStill leaking."
    _body(await api.client.get(path), 401)
    _body(await api.client.post(path, json={"text": plain_text}), 401)
    _body(await api.client.get(_INBOX), 401)
    expected_messages = []
    for message_id, (actor, text) in enumerate((
        ("resident", plain_text),
        ("staff", "I will inspect the sink."),
        ("admin", "The team has been notified."),
    ), start=1):
        expected = {
            "id": message_id,
            "sender": {"name": actor, "role": actor},
            "created_at": api.now,
            "text": text,
        }
        response = await api.request(actor, "POST", path, json={"text": text})
        _CHECK.assertEqual(_body(response, 201), expected)
        expected_messages.append(expected)
        api.now += 1
    for actor in ("neighbor", "other-staff"):
        _body(await api.request(actor, "GET", path), 404)
        _body(await api.request(actor, "POST", path, json={"text": "No"}), 404)
    for invalid in ({"text": " \n\t"}, {"text": "item", "sender_id": "admin"}):
        _body(await api.request("resident", "POST", path, json=invalid), 422)
    page = _body(await api.request("resident", "GET", f"{path}?limit=2"))
    _CHECK.assertEqual(page["items"], expected_messages[1:])
    older = _body(await api.request(
        "resident", "GET", f"{path}?before={page['next_before']}",
    ))
    _CHECK.assertEqual(older["items"], expected_messages[:1])
    _CHECK.assertIsNone(older["next_before"])


@pytest.mark.anyio
async def test_reassigned_staff_loses_old_inbox_scope(api: CommunicationAPI):
    """Run 2563ad4f26d246598ff327b8c5e93f66 TASK-001 AC-001.

    Also covers TASK-004 AC-004 reassignment scope on repeat reads.
    Verify reassignment removes old links, unread count, and write access.
    """
    inbox = _body(await api.request("staff", "GET", _INBOX))
    _CHECK.assertEqual(inbox["unread_count"], 1)
    notice, = inbox["items"]
    _CHECK.assertEqual(notice["kind"], "complaint_assigned")
    _CHECK.assertEqual(notice["href"], f"/complaints/{api.reference}")
    _CHECK.assertIsNone(notice["read_at"])
    read = f"{_INBOX}/{notice['id']}/read"
    _body(await api.request("admin", "PATCH", read), 404)
    await api.assignment_action(
        "reassign", 2, staff_id="other-staff", reason="Private reason",
    )
    _CHECK.assertEqual(_body(await api.request("staff", "GET", _INBOX)), {
        "items": [], "unread_count": 0, "next_before": None,
    })
    _body(await api.request("staff", "PATCH", read), 404)
    path = f"{api.complaint_path}/messages"
    _body(await api.request("staff", "GET", path), 404)
    _body(await api.request("staff", "POST", path, json={"text": "No"}), 404)
    _body(await api.request("staff", "GET", api.complaint_path), 404)
    _body(await api.request("other-staff", "GET", path))
    inbox = _body(await api.request("other-staff", "GET", _INBOX))
    _CHECK.assertEqual(inbox["unread_count"], 1)
    _CHECK.assertNotIn("Private reason", str(inbox))
    _body(await api.request("other-staff", "PATCH", read), 404)
    direct = f"{_INBOX}/{inbox['items'][0]['id']}/read"
    first = _body(await api.request("other-staff", "PATCH", direct))
    api.now += 1
    _CHECK.assertEqual(
        _body(await api.request("other-staff", "PATCH", direct)), first,
    )


@pytest.mark.anyio
async def test_admin_audience_read_state_is_per_account(api: CommunicationAPI):
    """Run 2563ad4f26d246598ff327b8c5e93f66 TASK-001 AC-001.

    Also covers TASK-004 AC-004 private unread state and repeat reads.
    Verify administrator-only alerts, stable paging, and private receipts.
    """
    async with api.database.transaction(write=True) as connection:
        for key in ("overdue:first", "overdue:second"):
            await write_notification_event(
                connection, audience="admin",
                complaint_reference=api.reference,
                event_key=key, kind="complaint_overdue", created_at=api.now,
            )
    page = f"{_INBOX}?limit=1"
    inbox = _body(await api.request("admin", "GET", page))
    _CHECK.assertEqual(inbox["unread_count"], 2)
    _CHECK.assertEqual(_body(await api.request("admin", "GET", page)), inbox)
    older = _body(await api.request(
        "admin", "GET", f"{page}&before={inbox['next_before']}",
    ))
    _CHECK.assertEqual(older["unread_count"], 2)
    _CHECK.assertLess(older["items"][0]["id"], inbox["items"][0]["id"])
    _CHECK.assertIsNone(older["next_before"])
    notice = inbox["items"][0]
    read = f"{_INBOX}/{notice['id']}/read"
    resident = _body(await api.request("resident", "GET", _INBOX))
    _CHECK.assertNotIn(
        notice["id"], {item["id"] for item in resident["items"]},
    )
    _body(await api.request("resident", "PATCH", read), 404)
    first = _body(await api.request("admin", "PATCH", read))
    _CHECK.assertEqual(first["read_at"], api.now)
    api.now += 1
    _CHECK.assertEqual(
        _body(await api.request("admin", "PATCH", read)), first,
    )
    mine = _body(await api.request("admin", "GET", page))
    theirs = _body(await api.request("other-admin", "GET", page))
    _CHECK.assertEqual(mine["unread_count"], 1)
    _CHECK.assertEqual(theirs, inbox)


async def _producer_counts(database: Database) -> tuple[int, ...]:
    async with database.transaction() as connection:
        result = await connection.exec_driver_sql("""
            SELECT (SELECT COUNT(*) FROM complaint),
                   (SELECT COUNT(*) FROM complaint_retry),
                   (SELECT COUNT(*) FROM complaint_history),
                   (SELECT COUNT(*) FROM complaint_assignment),
                   (SELECT COUNT(*) FROM complaint_workflow_event),
                   (SELECT COUNT(*) FROM audit_entry),
                   (SELECT COUNT(*) FROM notification_event)
        """)
        return tuple(result.one())


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("producer", "recipient", "kind"),
    [
        ("submit", "resident", "complaint_submitted"),
        ("reassign", "other-staff", "complaint_assigned"),
        ("accept", "resident", "complaint_status_changed"),
    ],
)
async def test_notification_insert_failure_rolls_back_producer(
    api: CommunicationAPI, producer: str, recipient: str, kind: str,
):
    """Run 2563ad4f26d246598ff327b8c5e93f66 TASK-004 AC-004.

    Roll back each producer and deliver once on retry, not on polling.
    """
    async def produce() -> Response:
        if producer == "submit":
            return await api.client.post(
                _COMPLAINTS,
                headers={**api.headers["resident"],
                         "Idempotency-Key": "retry-after-failure"},
                json=_INTAKE,
            )
        actor = "admin" if producer == "reassign" else "staff"
        payload = {"expected_revision": 2}
        if producer == "reassign":
            payload.update(staff_id="other-staff", reason="Coverage")
        return await api.request(
            actor, "POST", f"{api.complaint_path}/actions/{producer}",
            json=payload,
        )

    async def read(actor: str, path: str) -> dict:
        return _body(await api.request(actor, "GET", path))

    before = await _producer_counts(api.database)
    detail = await read("admin", api.complaint_path)
    inbox = await read(recipient, _INBOX)
    staff_inbox = await read("staff", _INBOX)
    async with api.database.transaction(write=True) as connection:
        await connection.exec_driver_sql("""
            CREATE TRIGGER fail_notification BEFORE INSERT
            ON notification_event BEGIN
                SELECT RAISE(ABORT, 'injected notification failure');
            END
        """)
    try:
        with pytest.raises(IntegrityError, match="injected notification"):
            await produce()
        _CHECK.assertEqual(await _producer_counts(api.database), before)
        _CHECK.assertEqual(await read("admin", api.complaint_path), detail)
        _CHECK.assertEqual(await read(recipient, _INBOX), inbox)
        _CHECK.assertEqual(await read("staff", _INBOX), staff_inbox)
    finally:
        async with api.database.transaction(write=True) as connection:
            await connection.exec_driver_sql("DROP TRIGGER fail_notification")

    committed = _body(await produce(), 201 if producer == "submit" else 200)
    if producer == "submit":
        retry = _body(await produce())
        _CHECK.assertEqual(retry["reference"], committed["reference"])
    else:
        _body(await produce(), 409)
        _CHECK.assertEqual(committed["revision"], detail["revision"] + 1)

    committed_counts = await _producer_counts(api.database)
    _CHECK.assertEqual(committed_counts[-1], before[-1] + 1)
    seen_ids = {notice["id"] for notice in inbox["items"]}
    committed_path = f"{_COMPLAINTS}/{committed['reference']}"
    for _attempt in range(2):
        current, neighbor, polled_detail = await asyncio.gather(
            read(recipient, _INBOX), read("neighbor", _INBOX),
            read("resident", committed_path),
        )
        _CHECK.assertEqual(polled_detail["revision"], committed["revision"])
        new_notice, = [
            notice for notice in current["items"]
            if notice["id"] not in seen_ids
        ]
        _CHECK.assertEqual(new_notice["kind"], kind)
        _CHECK.assertEqual(new_notice["created_at"], committed["updated_at"])
        _CHECK.assertEqual(
            new_notice["complaint_reference"], committed["reference"],
        )
        _CHECK.assertIsNone(new_notice["read_at"])
        _CHECK.assertEqual(current["unread_count"], inbox["unread_count"] + 1)
        _CHECK.assertEqual(neighbor["items"], [])
    _CHECK.assertEqual(await _producer_counts(api.database), committed_counts)
