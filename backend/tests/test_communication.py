"""Verify thread and inbox authorization against real SQLite state."""

from collections.abc import AsyncIterator
from dataclasses import dataclass
from secrets import token_urlsafe
from unittest import TestCase

import pytest
from httpx import ASGITransport, AsyncClient, Response

from api.complaint_policy import get_workflow_clock
from api.db import Database
from api.identity_access import IdentitySettings
from api.main import create_app
from api.notification_events import write_notification_event
from api.settings import Settings

_CHECK = TestCase()
_COMPLAINTS = "/api/v1/complaints"
_INBOX = "/api/v1/notifications"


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
                json={"title": "Sink leak", "description": "Water under sink",
                      "location": "Kitchen", "category_id": "plumbing",
                      "priority_id": "priority"},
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

    Verify participant-only reads/writes and honest plain-text projection.
    """
    path = f"{api.complaint_path}/messages"
    plain_text = "<b>Water under the sink</b>\nStill leaking."
    for actor in ("resident", "staff", "admin"):
        response = await api.request(actor, "POST", path, json={
            "text": plain_text,
        })
        message = _body(response, 201)
        _CHECK.assertEqual(message["sender"], {"name": actor, "role": actor})
        _CHECK.assertEqual(message["created_at"], api.now)
        _CHECK.assertEqual(message["text"], plain_text)
    for actor in ("neighbor", "other-staff"):
        _body(await api.request(actor, "GET", path), 404)
        _body(await api.request(actor, "POST", path, json={"text": "No"}), 404)
    for invalid in ({"text": " \n\t"}, {"text": "item", "sender_id": "admin"}):
        _body(await api.request("resident", "POST", path, json=invalid), 422)
    page = _body(await api.request("resident", "GET", f"{path}?limit=2"))
    _CHECK.assertEqual([item["id"] for item in page["items"]], [2, 3])
    older = _body(await api.request(
        "resident", "GET", f"{path}?before={page['next_before']}",
    ))
    _CHECK.assertEqual([item["id"] for item in older["items"]], [1])
    _CHECK.assertIsNone(older["next_before"])


@pytest.mark.anyio
async def test_reassigned_staff_loses_old_inbox_scope(api: CommunicationAPI):
    """Run 2563ad4f26d246598ff327b8c5e93f66 TASK-001 AC-001.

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
