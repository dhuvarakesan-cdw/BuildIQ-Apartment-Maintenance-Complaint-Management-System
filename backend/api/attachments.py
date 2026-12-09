"""Validate, store and serve complaint attachments without public paths."""

import os
import re
import stat
from asyncio import to_thread
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from hashlib import sha256
from io import BytesIO
from logging import getLogger
from pathlib import Path
from time import time
from typing import Annotated, Literal
from unicodedata import category, normalize
from urllib.parse import quote
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from PIL import Image
from pydantic import BaseModel, Field
from pydantic_settings import BaseSettings, SettingsConfigDict
from python_multipart.exceptions import MultipartParseError
from sqlalchemy import column, func, select, table
from sqlalchemy.engine import RowMapping
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncConnection
from starlette.datastructures import FormData, UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser
from starlette.requests import ClientDisconnect

from .audit import record_audit
from .complaint_policy import (
    WorkflowClock,
    advance_revision,
    invalid_field,
    require_complaint,
    require_intake_role,
)
from .db import Database
from .dependencies import Db
from .errors import Forbidden, NotFound, Unavailable, error_responses
from .identity_access import Bearer, Policy, require_session
from .schemas import Command, Identifier

router = APIRouter(tags=["attachments"], responses=error_responses(
    401, 403, 404, 503,
))
_LOG = getLogger(__name__)
_KEY = re.compile(r"[0-9a-f]{32}")
_MIB = 1024 * 1024
_FORM_BYTES = 64 * 1024
_PURPOSE = "complaint_intake"
COMPLETION_PURPOSE = "completion_evidence"
Visibility = Literal["private", "complaint"]
_TYPES = {
    "PNG": ("image/png", {".png"}),
    "JPEG": ("image/jpeg", {".jpeg", ".jpg"}),
    "WEBP": ("image/webp", {".webp"}),
}
_CATALOG = table("attachment", *(column(name) for name in (
    "id", "complaint_reference", "uploaded_by", "file_key", "filename",
    "media_type", "size_bytes", "purpose", "visibility", "created_at",
)))


ImageFormat = Literal["PNG", "JPEG", "WEBP"]
FilePromoter = Callable[[Path, str], None]


class AttachmentSettings(BaseSettings):
    """Configure bounded image uploads; require production approval."""

    model_config = SettingsConfigDict(
        env_prefix="APP_ATTACHMENTS_", frozen=True,
    )

    no_scan_approved: bool = False
    max_file_bytes: int = Field(default=5 * _MIB, gt=0, le=16 * _MIB)
    max_files: int = Field(default=4, ge=1, le=8)
    allowed_formats: tuple[ImageFormat, ...] = (
        "PNG", "JPEG", "WEBP",
    )
    orphan_grace_seconds: int = Field(default=86_400, ge=3600)

    @property
    def request_bytes(self) -> int:
        """Limit multipart overhead and aggregate upload size."""
        return min(self.max_file_bytes * self.max_files, 32 * _MIB) + (
            _FORM_BYTES
        )


class AttachmentView(BaseModel):
    """Expose only fields safe for authorized attachment viewers."""

    id: str
    filename: str
    media_type: str
    size_bytes: int
    purpose: str
    created_at: int
    can_change_visibility: bool | None = None


@dataclass(frozen=True)
class StagedFile:
    """Hold validated attachment metadata and retry intent."""

    id: str
    key: str
    filename: str
    media_type: str
    size_bytes: int
    digest: str

    def intent(self) -> tuple[str, str, str, int, str]:
        """Fingerprint the purpose, display name, detected type and bytes."""
        return (
            _PURPOSE, self.filename, self.media_type, self.size_bytes,
            self.digest,
        )


@dataclass
class UploadBatch:
    """Track staged and promoted files through the database commit."""

    root: Path
    settings: AttachmentSettings
    promote: FilePromoter
    files: list[StagedFile] = field(default_factory=list)
    promoted: set[str] = field(default_factory=set)

    async def stage(
        self, form: FormData, *, intake: bool,
        purpose: str = _PURPOSE,
    ) -> None:
        """Validate all file parts and stage bytes before mutation."""
        expected = {"files", "purpose", "payload"} if intake else {
            "files", "purpose",
        }
        uploads = form.getlist("files")
        purposes = form.getlist("purpose")
        if any(name not in expected for name in form):
            raise invalid_field("files")
        if (uploads or purposes) and purposes != [purpose]:
            raise invalid_field("purpose")
        limit = 1 if purpose == COMPLETION_PURPOSE else self.settings.max_files
        if (
            (not intake and not uploads)
            or len(uploads) > limit
        ):
            raise invalid_field("files")
        for index, upload in enumerate(uploads):
            if not isinstance(upload, UploadFile):
                raise _invalid_file(index)
            data = await upload.read(self.settings.max_file_bytes + 1)
            staged = await to_thread(
                self._validate, upload, data, index,
            )
            self.files.append(staged)
            try:
                await to_thread(_write_stage, self.root, staged.key, data)
            except OSError as exc:
                raise Unavailable from exc

    def _validate(
        self, upload: UploadFile, data: bytes, index: int,
    ) -> StagedFile:
        filename = normalize("NFC", (upload.filename or "").strip())
        if (
            not filename or len(filename) > 160 or filename.startswith(".")
            or any(
                char in "/\\" or category(char).startswith("C")
                for char in filename
            )
            or not data or len(data) > self.settings.max_file_bytes
            or not self.settings.allowed_formats
        ):
            raise _invalid_file(index)
        try:
            with Image.open(
                BytesIO(data), formats=self.settings.allowed_formats,
            ) as image:
                media_type, suffixes = _TYPES[image.format]
                if (
                    Path(filename).suffix.lower() not in suffixes
                    or upload.content_type not in (
                        None, "application/octet-stream", media_type,
                    )
                    or image.width * image.height > 16_000_000
                    or getattr(image, "is_animated", False)
                ):
                    raise _invalid_file(index)
                image.verify()
            with Image.open(
                BytesIO(data), formats=self.settings.allowed_formats,
            ) as image:
                image.load()
        except (
            OSError, SyntaxError, ValueError, Image.DecompressionBombError,
        ) as exc:
            raise _invalid_file(index) from exc
        return StagedFile(
            uuid4().hex, uuid4().hex, filename, media_type, len(data),
            sha256(data).hexdigest(),
        )

    async def publish(
        self, connection: AsyncConnection, reference: str, actor_id: str,
        *, purpose: str = _PURPOSE, visibility: Visibility = "complaint",
    ) -> list[AttachmentView]:
        """Promote durable bytes before adding metadata in the write unit."""
        if not self.files:
            return []
        if purpose == _PURPOSE:
            existing = await connection.scalar(
                select(func.count()).select_from(_CATALOG).where(
                    _CATALOG.c.complaint_reference == reference,
                    _CATALOG.c.purpose == _PURPOSE,
                ),
            )
            if existing + len(self.files) > self.settings.max_files:
                raise invalid_field("files")
        created_at = int(time())
        views = []
        for upload in self.files:
            view = AttachmentView(
                id=upload.id, filename=upload.filename,
                media_type=upload.media_type, purpose=purpose,
                size_bytes=upload.size_bytes, created_at=created_at,
            )
            self.promoted.add(upload.key)
            try:
                await to_thread(self.promote, self.root, upload.key)
            except OSError as exc:
                raise Unavailable from exc
            await connection.execute(_CATALOG.insert().values(
                **view.model_dump(exclude={"can_change_visibility"}),
                complaint_reference=reference,
                uploaded_by=actor_id, file_key=upload.key,
                visibility=visibility,
            ))
            views.append(view)
        return views


def _invalid_file(index: int) -> RequestValidationError:
    return RequestValidationError([{
        "loc": ("body", "files", index), "type": "value_error",
    }])


def _stage_path(root: Path, key: str) -> Path:
    return root / f".stage-{key}"


def _write_stage(root: Path, key: str, data: bytes) -> None:
    descriptor = os.open(
        _stage_path(root, key), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600,
    )
    with os.fdopen(descriptor, "wb") as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())


def _promote(root: Path, key: str) -> None:
    _stage_path(root, key).replace(root / key)
    descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def get_file_promoter() -> FilePromoter:
    """Provide the operation that makes a staged file durable."""
    return _promote


Promoter = Annotated[FilePromoter, Depends(get_file_promoter)]


def _remove(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        _LOG.warning("Could not remove unpublished attachment bytes.")


@asynccontextmanager
async def upload_batch(
    request: Request, database: Database, promote: FilePromoter,
) -> AsyncIterator[UploadBatch]:
    """Clean staging and remove failed promotions after rollback."""
    batch = UploadBatch(
        request.app.state.settings.attachment_root,
        request.app.state.attachment_settings,
        promote,
    )
    committed = False
    try:
        yield batch
        committed = True
    finally:
        for upload in batch.files:
            await to_thread(_remove, _stage_path(batch.root, upload.key))
        if not committed and batch.promoted:
            try:
                async with database.transaction(write=True) as connection:
                    keys = await connection.scalars(select(
                        _CATALOG.c.file_key,
                    ).where(_CATALOG.c.file_key.in_(batch.promoted)))
                    for key in batch.promoted.difference(keys):
                        await to_thread(_remove, batch.root / key)
            except SQLAlchemyError:
                _LOG.warning("Deferred attachment cleanup to reconciliation.")


class _BodyLimit(MultiPartException):
    """Abort multipart parsing, including its open file handles."""


class _CompleteMultipartParser(MultiPartParser):
    complete = False

    def on_end(self) -> None:
        self.complete = True


async def _bounded_stream(
    request: Request, limit: int,
) -> AsyncIterator[bytes]:
    received = 0
    try:
        async for chunk in request.stream():
            received += len(chunk)
            if received > limit:
                raise _BodyLimit("Request body exceeds the upload limit.")
            yield chunk
    except ClientDisconnect as exc:
        raise MultiPartException("Incomplete request body.") from exc


async def read_json(request: Request) -> bytes:
    """Read a bounded JSON intake command."""
    try:
        return b"".join([
            chunk async for chunk in _bounded_stream(request, _FORM_BYTES)
        ])
    except _BodyLimit as exc:
        raise HTTPException(413, str(exc)) from exc
    except MultiPartException as exc:
        raise invalid_field("payload") from exc


@asynccontextmanager
async def multipart(
    request: Request, settings: AttachmentSettings,
) -> AsyncIterator[FormData]:
    """Parse only a bounded multipart body without public temp files."""
    parser = _CompleteMultipartParser(
        request.headers, _bounded_stream(request, settings.request_bytes),
        max_files=settings.max_files, max_fields=2, max_part_size=_FORM_BYTES,
    )
    parser.spool_max_size = settings.request_bytes
    try:
        form = await parser.parse()
    except _BodyLimit as exc:
        raise HTTPException(413, str(exc)) from exc
    except (MultiPartException, MultipartParseError) as exc:
        raise invalid_field("files") from exc
    try:
        if not parser.complete:
            raise invalid_field("files")
        yield form
    finally:
        await form.close()


def _available(root: Path, row: RowMapping) -> bool:
    key = row["file_key"]
    if not _KEY.fullmatch(key):
        return False
    try:
        entry = (root / key).lstat()
    except OSError:
        return False
    return stat.S_ISREG(entry.st_mode) and entry.st_size == row["size_bytes"]


async def list_attachments(
    connection: AsyncConnection, root: Path, actor: RowMapping,
    reference: str, *, declined: bool | None = None,
) -> list[AttachmentView]:
    """Project usable, visible metadata for an already scoped complaint."""
    query = select(_CATALOG).where(
        _CATALOG.c.complaint_reference == reference,
    ).order_by(_CATALOG.c.created_at, _CATALOG.c.id)
    rows = (await connection.execute(query)).mappings().all()
    return await to_thread(lambda: [
        AttachmentView.model_validate({
            **row,
            "can_change_visibility": (
                _can_change_visibility(actor, row, declined)
                if declined is not None and actor["role"] != "resident"
                else None
            ),
        }) for row in rows
        if _can_view(actor, row) and _available(root, row)
    ])


def _owns_evidence(actor: RowMapping, row: RowMapping) -> bool:
    return (
        actor["role"] == "staff" and actor["id"] == row["uploaded_by"]
        and row["purpose"] == COMPLETION_PURPOSE
    )


def _can_change_visibility(
    actor: RowMapping, row: RowMapping, declined: bool,
) -> bool:
    return row["purpose"] == COMPLETION_PURPOSE and (
        actor["role"] == "admin"
        or (_owns_evidence(actor, row) and not declined)
    )


def _can_view(actor: RowMapping, row: RowMapping) -> bool:
    return (
        row["visibility"] == "complaint" or actor["role"] == "admin"
        or _owns_evidence(actor, row)
    )


def _reconcile(
    root: Path, entries: list[RowMapping], grace_seconds: int,
) -> None:
    tracked = {row["file_key"] for row in entries}
    cutoff = time() - grace_seconds
    for path in root.iterdir():
        key = path.name.removeprefix(".stage-")
        if not _KEY.fullmatch(key) or path.name in tracked:
            continue
        try:
            entry = path.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(entry.st_mode) and entry.st_mtime < cutoff:
            _remove(path)
    if missing := sum(not _available(root, row) for row in entries):
        _LOG.warning("Unavailable attachment catalog entries: %d", missing)


async def reconcile(
    database: Database, root: Path, settings: AttachmentSettings,
) -> None:
    """Remove aged unreferenced bytes and flag incomplete catalog files."""
    async with database.transaction(write=True) as connection:
        rows = (await connection.execute(select(_CATALOG))).mappings().all()
        await to_thread(_reconcile, root, rows, settings.orphan_grace_seconds)


def _read_private(root: Path, row: RowMapping) -> bytes:
    key = row["file_key"]
    if not _KEY.fullmatch(key):
        raise NotFound
    try:
        descriptor = os.open(
            root / key, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
        )
        with os.fdopen(descriptor, "rb") as source:
            entry = os.fstat(source.fileno())
            if (
                not stat.S_ISREG(entry.st_mode)
                or entry.st_size != row["size_bytes"]
            ):
                raise NotFound
            content = source.read(row["size_bytes"] + 1)
    except OSError as exc:
        raise NotFound from exc
    if len(content) != row["size_bytes"]:
        raise NotFound
    return content


@router.post(
    "/complaints/{id}/attachments", status_code=201,
    response_model=list[AttachmentView], response_model_exclude_none=True,
    openapi_extra={"requestBody": {"required": True, "content": {
        "multipart/form-data": {"schema": {
            "type": "object", "required": ["purpose", "files"],
            "properties": {
                "purpose": {"type": "string", "const": _PURPOSE},
                "files": {"type": "array", "items": {
                    "type": "string", "format": "binary",
                }},
            },
        }},
    }}},
)
async def upload_attachments(
    id: Identifier, request: Request, database: Db, bearer: Bearer,
    policy: Policy, promote: Promoter,
) -> list[AttachmentView]:
    """Add complaint-visible files to a complaint in the caller's scope."""
    async with database.transaction() as connection:
        actor, _ = await require_session(connection, bearer, policy)
        require_intake_role(actor)
        await require_complaint(connection, actor, id)
    async with upload_batch(request, database, promote) as batch:
        async with multipart(request, batch.settings) as form:
            await batch.stage(form, intake=False)
        async with database.transaction(write=True) as connection:
            actor, _ = await require_session(connection, bearer, policy)
            require_intake_role(actor)
            await require_complaint(connection, actor, id)
            return await batch.publish(connection, id, actor["id"])


@router.get("/attachments/{id}", response_class=Response)
async def download_attachment(
    id: Identifier, request: Request, database: Db, bearer: Bearer,
    policy: Policy,
) -> Response:
    """Download a visible attachment after rechecking the live session."""
    async with database.transaction() as connection:
        actor, _ = await require_session(connection, bearer, policy)
        result = await connection.execute(
            select(_CATALOG).where(_CATALOG.c.id == id),
        )
        row = result.mappings().one_or_none()
        if row is None:
            raise NotFound
        await require_complaint(connection, actor, row["complaint_reference"])
        if not _can_view(actor, row):
            raise NotFound
        content = await to_thread(
            _read_private, request.app.state.settings.attachment_root, row,
        )
    return Response(content, media_type="application/octet-stream", headers={
        "Content-Disposition": (
            f"attachment; filename*=UTF-8''{quote(row['filename'], safe='')}"
        ),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
    })


class AttachmentVisibility(Command):
    """Request an item-specific visibility change at a known revision."""

    expected_revision: Annotated[int, Field(strict=True, ge=0, lt=2**63 - 1)]
    visibility: Visibility


class AttachmentVisibilityView(AttachmentView):
    """Return the changed item's visibility and complaint revision."""

    visibility: Visibility
    revision: int


@router.patch(
    "/complaints/{id}/attachments/{attachment_id}/visibility",
    response_model=AttachmentVisibilityView, response_model_exclude_none=True,
    responses=error_responses(409),
)
async def change_visibility(
    id: Identifier, attachment_id: Identifier, payload: AttachmentVisibility,
    database: Db, bearer: Bearer, policy: Policy, clock: WorkflowClock,
) -> AttachmentVisibilityView:
    """Change one evidence item's visibility without sharing other records."""
    async with database.transaction(write=True) as connection:
        actor, _ = await require_session(connection, bearer, policy)
        complaint_row = await require_complaint(connection, actor, id)
        query = _CATALOG.select().where(
            _CATALOG.c.id == attachment_id,
            _CATALOG.c.complaint_reference == id,
            _CATALOG.c.purpose == COMPLETION_PURPOSE,
        )
        row = (await connection.execute(query)).mappings().one_or_none()
        if row is None or not _can_view(actor, row):
            raise NotFound
        if not _can_change_visibility(
            actor, row, complaint_row["declined_at"] is not None,
        ):
            raise Forbidden
        revision = await advance_revision(
            connection, complaint_row, payload.expected_revision,
            clock(),
        )
        await connection.execute(_CATALOG.update().where(
            _CATALOG.c.id == attachment_id,
        ).values(visibility=payload.visibility))
        await record_audit(
            connection, actor["id"], "attachment.visibility", "attachment",
            attachment_id, {
                "complaint_reference": id, "revision": revision,
                "old": row["visibility"], "new": payload.visibility,
            },
        )
        return AttachmentVisibilityView.model_validate({
            **row, "visibility": payload.visibility, "revision": revision,
        })
