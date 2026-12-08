"""Verify private upload validation and attachment authorization."""

import json
from collections.abc import AsyncIterator
from io import BytesIO
from pathlib import Path
from secrets import token_urlsafe
from typing import NamedTuple
from unittest import TestCase

import pytest
from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from httpx import ASGITransport, AsyncClient
from PIL import Image
from starlette.datastructures import FormData, Headers, UploadFile

from api import attachments
from api.db import Database
from api.identity_access import IdentitySettings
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


class UploadAPI(NamedTuple):
    """Keep the upload API, storage, and scoped sessions together."""

    client: AsyncClient
    database: Database
    owner: dict[str, str]
    other: dict[str, str]
    admin: dict[str, str]
    root: Path
    app: FastAPI


def _png(color: str = "blue") -> bytes:
    output = BytesIO()
    with Image.new("RGB", (2, 2), color) as image:
        image.save(output, "PNG")
    return output.getvalue()


@pytest.fixture
def anyio_backend() -> str:
    """Use the asyncio backend required by the SQLite driver."""
    return "asyncio"


@pytest.fixture
async def setup(
    tmp_path: Path, seed_actor, seed_resident,
) -> AsyncIterator[UploadAPI]:
    """Provide a live test API with independently scoped sessions."""
    key = token_urlsafe(32)
    root = tmp_path / "attachments"
    app = create_app(
        Settings(
            database_path=tmp_path / "test.sqlite3",
            attachment_root=root,
            environment="test",
        ),
        identity_settings=IdentitySettings(signing_key=key),
        attachment_settings=attachments.AttachmentSettings(max_files=2),
    )
    async with app.router.lifespan_context(app):
        database = app.state.database
        owner = await seed_resident(database, key)
        other = await seed_actor(database, key, "other", "resident", "unit")
        admin = await seed_actor(database, key, "admin", "admin", None)
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver",
        ) as client:
            yield UploadAPI(client, database, owner, other, admin, root, app)


@pytest.mark.anyio
async def test_rejects_spoofed_image_before_staging(tmp_path: Path) -> None:
    """FEAT-002 TASK-004 AC-004: Reject mismatched image content."""
    policy = attachments.AttachmentSettings()
    batch = attachments.UploadBatch(
        tmp_path, policy, attachments.get_file_promoter(),
    )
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
    setup: UploadAPI,
) -> None:
    """FEAT-002 TASK-004 AC-004: Roll back files and rows, then retry."""
    client, database, owner, _, _, root, app = setup
    headers = {**owner, "Idempotency-Key": "same-intake"}
    form = {"payload": json.dumps(_INTAKE), "purpose": "complaint_intake"}
    image = _png()
    files = [("files", ("first.png", image, "image/png"))]
    invalid = await client.post(
        _COMPLAINTS, headers=headers, data=form,
        files=[*files, ("files", ("invalid.png", b"bad", "image/png"))],
    )
    _CHECK.assertEqual(invalid.status_code, 422)
    _CHECK.assertEqual(list(root.iterdir()), [])
    _CHECK.assertEqual(await _intake_counts(database), (0, 0, 0, 0, 0))

    promote = attachments.get_file_promoter()
    attempts = 0

    def fail_second(directory: Path, key: str) -> None:
        nonlocal attempts
        attempts += 1
        if attempts == 2:
            raise OSError("Simulated storage failure")
        promote(directory, key)

    def override_promoter() -> attachments.FilePromoter:
        return fail_second

    app.dependency_overrides[attachments.get_file_promoter] = override_promoter
    try:
        failed = await client.post(
            _COMPLAINTS, headers=headers, data=form,
            files=[*files, ("files", ("second.png", image, "image/png"))],
        )
    finally:
        app.dependency_overrides.pop(attachments.get_file_promoter)
    _CHECK.assertEqual(failed.status_code, 503)
    _CHECK.assertEqual(attempts, 2)
    _CHECK.assertEqual(list(root.iterdir()), [])
    _CHECK.assertEqual(await _intake_counts(database), (0, 0, 0, 0, 0))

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
    _CHECK.assertEqual(await _intake_counts(database), (1, 1, 1, 1, 1))


async def _intake_counts(database: Database) -> tuple[int, ...]:
    async with database.transaction() as connection:
        counts = await connection.exec_driver_sql("""
            SELECT (SELECT COUNT(*) FROM complaint),
                   (SELECT COUNT(*) FROM attachment),
                   (SELECT COUNT(*) FROM complaint_history),
                   (SELECT COUNT(*) FROM notification_event),
                   (SELECT COUNT(*) FROM complaint_retry)
        """)
        return tuple(counts.one())


@pytest.mark.anyio
async def test_download_checks_live_session_scope_and_visibility(
    setup: UploadAPI,
) -> None:
    """FEAT-002 TASK-004 AC-004: Enforce approved upload and file scope."""
    client, database, owner, other, admin, root, _ = setup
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
    _CHECK.assertEqual(denied.status_code, 404)
    _CHECK.assertEqual(list(root.iterdir()), [])
    uploaded = await client.post(
        f"{complaint_path}/attachments", headers=owner, **upload_args,
    )
    _CHECK.assertEqual(uploaded.status_code, 201)
    [metadata] = uploaded.json()
    _CHECK.assertNotIn("file_key", metadata)
    path = f"/api/v1/attachments/{metadata['id']}"
    _CHECK.assertEqual((await client.get(path)).status_code, 401)
    _CHECK.assertEqual(
        (await client.get(path, headers=other)).status_code, 404,
    )
    downloaded = await client.get(path, headers=owner)
    _CHECK.assertEqual(downloaded.status_code, 200)
    _CHECK.assertEqual(downloaded.content, image)
    _CHECK.assertTrue(downloaded.headers["content-disposition"].startswith(
        "attachment;",
    ))
    visible = await client.get(complaint_path, headers=owner)
    _CHECK.assertEqual(visible.status_code, 200)
    _CHECK.assertEqual(visible.json()["attachments"], [metadata])

    async with database.transaction(write=True) as connection:
        await connection.exec_driver_sql(
            "UPDATE attachment SET visibility = 'private'",
        )
    detail = await client.get(complaint_path, headers=owner)
    _CHECK.assertEqual(detail.json()["attachments"], [])
    _CHECK.assertEqual(
        (await client.get(path, headers=owner)).status_code, 404,
    )
    admin_download = await client.get(path, headers=admin)
    _CHECK.assertEqual(admin_download.status_code, 200)
    _CHECK.assertEqual(admin_download.content, image)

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
