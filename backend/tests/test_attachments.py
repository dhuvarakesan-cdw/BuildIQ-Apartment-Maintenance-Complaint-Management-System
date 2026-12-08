"""Verify private upload validation and attachment authorization."""

import json
from collections.abc import AsyncIterator
from io import BytesIO
from pathlib import Path
from secrets import token_urlsafe
from time import time
from unittest import TestCase

import jwt
import pytest
from fastapi.exceptions import RequestValidationError
from httpx import ASGITransport, AsyncClient
from PIL import Image
from starlette.datastructures import FormData, Headers, UploadFile
from test_complaint_intake import _seed_resident

from api import attachments
from api.db import Database
from api.identity_access import AUDIENCE, ISSUER, IdentitySettings
from api.main import create_app
from api.settings import Settings

_CHECK = TestCase()
_COMPLAINTS = "/api/v1/complaints"
_INTAKE = {
    "title": "Kitchen tap leaks",
    "description": "The tap drips when off.",
    "location": "Kitchen",
    "category_id": "plumbing",
    "priority_id": "priority",
}


def _png(color: str = "blue") -> bytes:
    output = BytesIO()
    with Image.new("RGB", (2, 2), color) as image:
        image.save(output, "PNG")
    return output.getvalue()


async def _other_resident(database: Database, key: str) -> dict[str, str]:
    now = int(time())
    async with database.transaction(write=True) as connection:
        await connection.exec_driver_sql("""
            INSERT INTO account VALUES ('other', 'Other',
                'other@example.invalid', 'resident', 'active', 0, 'unused', 1)
        """)
        await connection.exec_driver_sql("""
            INSERT INTO resident_occupancy
                (id, account_id, unit_id, verified_by, verified_at)
            VALUES ('other-occupancy', 'other', 'unit', 'resident', 1)
        """)
        await connection.exec_driver_sql("""
            INSERT INTO auth_session (id, account_id, expires_at)
            VALUES ('other-session', 'other', ?)
        """, (now + 3600,))
    token = jwt.encode({
        "sub": "other", "jti": "other-session", "iat": now, "exp": now + 3600,
        "iss": ISSUER, "aud": AUDIENCE,
    }, key, algorithm="HS256")
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
def anyio_backend() -> str:
    """Use the asyncio backend required by the SQLite driver."""
    return "asyncio"


@pytest.fixture
async def setup(tmp_path: Path) -> AsyncIterator[tuple]:
    """Provide a live test API with two independently scoped sessions."""
    key = token_urlsafe(32)
    root = tmp_path / "attachments"
    app = create_app(
        Settings(
            database_path=tmp_path / "test.sqlite3", attachment_root=root,
        ),
        identity_settings=IdentitySettings(signing_key=key),
        attachment_settings=attachments.AttachmentSettings(max_files=2),
    )
    async with app.router.lifespan_context(app):
        database = app.state.database
        owner = await _seed_resident(database, key)
        other = await _other_resident(database, key)
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver",
        ) as client:
            yield client, database, owner, other, root


@pytest.mark.anyio
async def test_rejects_spoofed_image_before_staging(tmp_path: Path) -> None:
    """FEAT-002 TASK-002 AC-002: A spoofed image is never staged."""
    policy = attachments.AttachmentSettings()
    batch = attachments.UploadBatch(tmp_path, policy)
    file = UploadFile(
        BytesIO(b"Not an image"), filename="photo.png",
        headers=Headers({"content-type": "image/png"}),
    )
    form = FormData([("purpose", "complaint_intake"), ("files", file)])
    try:
        with pytest.raises(RequestValidationError) as caught:
            await batch.stage(form, intake=False)
        _CHECK.assertEqual(caught.value.errors()[0]["loc"], (
            "body", "files", 0,
        ))
        _CHECK.assertEqual(list(tmp_path.iterdir()), [])
    finally:
        await form.close()


@pytest.mark.anyio
async def test_failure_leaves_no_attachment_or_intake(
    setup: tuple, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """FEAT-002 TASK-002 AC-002: A failed batch rolls back staged files."""
    client, database, owner, _, root = setup
    headers = {**owner, "Idempotency-Key": "same-intake"}
    form = {"payload": json.dumps(_INTAKE), "purpose": "complaint_intake"}
    image = _png()
    files = [("files", ("first.png", image, "image/png"))]
    invalid = await client.post(
        _COMPLAINTS, headers=headers, data=form,
        files=[*files, ("files", ("invalid.png", b"bad", "image/png"))],
    )
    _CHECK.assertEqual(invalid.status_code, 422)

    promote = attachments._promote

    def fail_second(directory: Path, key: str) -> None:
        if any(path.name[0] != "." for path in directory.iterdir()):
            raise OSError("Simulated storage failure")
        promote(directory, key)

    with monkeypatch.context() as patch:
        patch.setattr(attachments, "_promote", fail_second)
        failed = await client.post(
            _COMPLAINTS, headers=headers, data=form,
            files=[*files, ("files", ("second.png", image, "image/png"))],
        )
    _CHECK.assertEqual(failed.status_code, 503)
    _CHECK.assertEqual(list(root.iterdir()), [])
    async with database.transaction() as connection:
        count = await connection.exec_driver_sql("""
            SELECT (SELECT COUNT(*) FROM complaint),
                   (SELECT COUNT(*) FROM attachment)
        """)
        _CHECK.assertEqual(tuple(count.one()), (0, 0))

    response = await client.post(
        _COMPLAINTS, headers=headers, data=form, files=files,
    )
    _CHECK.assertEqual(response.status_code, 201)
    retry = await client.post(
        _COMPLAINTS, headers=headers, data=form, files=files,
    )
    _CHECK.assertEqual(retry.status_code, 200)
    _CHECK.assertEqual(retry.json(), response.json())
    conflict = await client.post(
        _COMPLAINTS, headers=headers, data=form,
        files=[("files", ("first.png", _png("red"), "image/png"))],
    )
    _CHECK.assertEqual(conflict.status_code, 409)
    _CHECK.assertEqual(len(list(root.iterdir())), 1)


@pytest.mark.anyio
async def test_download_checks_live_session_scope_and_visibility(
    setup: tuple,
) -> None:
    """FEAT-002 TASK-002 AC-002: Only authorized users can download."""
    client, database, owner, other, root = setup
    created = await client.post(
        _COMPLAINTS, headers={**owner, "Idempotency-Key": "download"},
        json=_INTAKE,
    )
    _CHECK.assertEqual(created.status_code, 201)
    complaint_path = f"{_COMPLAINTS}/{created.json()['reference']}"
    image = _png()
    upload_args = {
        "data": {"purpose": "complaint_intake"},
        "files": [("files", ("first.png", image, "image/png"))],
    }
    denied = await client.post(
        f"{complaint_path}/attachments", headers=other, **upload_args,
    )
    uploaded = await client.post(
        f"{complaint_path}/attachments", headers=owner, **upload_args,
    )
    _CHECK.assertEqual(denied.status_code, 404)
    _CHECK.assertEqual(uploaded.status_code, 201)
    [metadata] = uploaded.json()
    _CHECK.assertNotIn("file_key", metadata)
    path = f"/api/v1/attachments/{metadata['id']}"
    _CHECK.assertEqual((await client.get(path)).status_code, 401)
    _CHECK.assertEqual(
        (await client.get(path, headers=other)).status_code, 404,
    )
    downloaded = await client.get(path, headers=owner)
    _CHECK.assertEqual(downloaded.content, image)
    _CHECK.assertTrue(downloaded.headers["content-disposition"].startswith(
        "attachment;",
    ))

    async with database.transaction(write=True) as connection:
        await connection.exec_driver_sql(
            "UPDATE attachment SET visibility = 'private'",
        )
    detail = await client.get(complaint_path, headers=owner)
    _CHECK.assertEqual(detail.json()["attachments"], [])
    _CHECK.assertEqual(
        (await client.get(path, headers=owner)).status_code, 404,
    )

    async with database.transaction(write=True) as connection:
        await connection.exec_driver_sql(
            "UPDATE attachment SET visibility = 'complaint'",
        )
    [stored] = root.iterdir()
    stored.write_bytes(b"incomplete")
    _CHECK.assertEqual(
        (await client.get(path, headers=owner)).status_code, 404,
    )
    stored.write_bytes(image)
    async with database.transaction(write=True) as connection:
        await connection.exec_driver_sql(
            "UPDATE auth_session SET revoked_at = 1",
        )
    _CHECK.assertEqual(
        (await client.get(path, headers=owner)).status_code, 401,
    )
