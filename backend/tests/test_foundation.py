"""Verify the preview and persistence foundation using isolated paths."""

import asyncio
import json
import logging
import signal
import sqlite3
import sys
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from unittest import TestCase
from uuid import UUID

import pytest
from httpx import ASGITransport, AsyncClient

from api import operations, scheduler
from api.db import Database
from api.main import create_app
from api.operations import RecoveryError, backup, restore, verify
from api.settings import Settings

_RECOVERY_KEY = "a" * 32


@pytest.fixture
def anyio_backend() -> str:
    """Run the async SQLite test on the asyncio backend."""
    return "asyncio"


@pytest.mark.anyio
async def test_preview_initializes_isolated_database(tmp_path: Path) -> None:
    """Verify health, OpenAPI and clean database setup for TASK-001 AC-001.

    Run ID: fd747de261a14e94a5e568c2571c9697.
    """
    database_path = tmp_path / "db" / "test.sqlite3"
    attachment_root = tmp_path / "attachments"
    application = create_app(
        Settings(
            database_path=database_path,
            attachment_root=attachment_root,
            openapi_enabled=True,
        ),
    )
    checks = TestCase()
    checks.assertFalse(database_path.exists())

    async with application.router.lifespan_context(application):
        async with AsyncClient(
            transport=ASGITransport(app=application),
            base_url="http://testserver",
        ) as client:
            health = await client.get("/api/health")
            schema = await client.get("/openapi.json")

        checks.assertEqual(health.status_code, 200)
        checks.assertEqual(health.json(), {"status": "ok"})
        checks.assertEqual(schema.status_code, 200)
        checks.assertIn("get", schema.json()["paths"]["/api/health"])
        checks.assertTrue(database_path.is_file())
        checks.assertTrue(attachment_root.is_dir())

        async with application.state.database.transaction() as connection:
            version = await connection.exec_driver_sql(
                "SELECT version_num FROM alembic_version",
            )
            foreign_keys = await connection.exec_driver_sql(
                "PRAGMA foreign_keys",
            )
            checks.assertEqual(
                version.scalar_one(), "20261209_scheduled_complaints",
            )
            checks.assertEqual(foreign_keys.scalar_one(), 1)


@pytest.fixture
def recovery_source(tmp_path: Path) -> Settings:
    """Create a current database with a synthetic attachment reference."""
    settings = Settings(
        database_path=tmp_path / "resident@example.invalid.sqlite3",
        attachment_root=tmp_path / "private-files",
    )
    payload = b"private complaint https://example.invalid/?token=secret"
    attachment = settings.attachment_root / _RECOVERY_KEY
    attachment.parent.mkdir(parents=True)
    attachment.write_bytes(payload)
    database = Database(settings.database_path)

    async def initialize_schema() -> None:
        try:
            await database.initialize()
        finally:
            await database.close()

    asyncio.run(initialize_schema())
    with (
        closing(sqlite3.connect(settings.database_path)) as connection,
        connection,
    ):
        connection.executescript("""
            INSERT INTO building VALUES ('bld', 'Oak');
            INSERT INTO block VALUES ('block', 'bld', 'North');
            INSERT INTO floor VALUES ('floor', 'block', '1');
            INSERT INTO unit VALUES ('unit', 'floor', '01', 'occupied');
            INSERT INTO account VALUES ('resident', 'Resident',
                'resident@example.invalid', 'resident', 'active', 0,
                'unused', 1);
            INSERT INTO maintenance_priority
            VALUES ('priority', 'Normal', 1, 3600);
            INSERT INTO complaint VALUES ('reference', 'resident', 'resident',
                'unit', 'Portal', 'Title', 'Description', 'Kitchen',
                'plumbing', 'Plumbing', 'priority', 'Normal', 3600, 1, 3601,
                'Submitted');
        """)
        connection.execute("""
            INSERT INTO attachment VALUES ('attachment', 'reference',
                'resident', ?, 'photo.png', 'image/png', ?,
                'complaint_intake', 'complaint', 1)
        """, (_RECOVERY_KEY, len(payload)))
    return settings


def test_recovery_restores_database_and_referenced_file(
    recovery_source: Settings,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """TASK-003 AC-003: Restore intact data and emit metadata only.

    Run ID: fd747de261a14e94a5e568c2571c9697.
    """
    archive = tmp_path / "archive"
    restored = tmp_path / "replacement"
    (recovery_source.attachment_root / "orphan").write_bytes(b"unreferenced")
    checks = TestCase()
    with caplog.at_level(logging.INFO, logger="maintenance.operations"):
        backup(recovery_source, archive, "synthetic-release")
        verify(archive, "synthetic-release")
        restore(archive, restored, "synthetic-release")

    with closing(sqlite3.connect(
        restored / "db" / "maintenance.sqlite3",
    )) as database:
        key, = database.execute("SELECT file_key FROM attachment").fetchone()
    checks.assertEqual(key, _RECOVERY_KEY)
    checks.assertEqual(
        (restored / "attachments" / key).read_bytes(),
        (recovery_source.attachment_root / key).read_bytes(),
    )
    checks.assertFalse((restored / "attachments" / "orphan").exists())

    messages = [json.loads(message) for message in caplog.messages]
    checks.assertEqual(
        [message["event"] for message in messages],
        ["backup", "verify", "restore"],
    )
    for message in messages:
        checks.assertEqual(set(message), {
            "timestamp", "event", "correlation_id", "outcome", "duration_ms",
        })
        checks.assertEqual(UUID(message["correlation_id"]).version, 4)
        checks.assertEqual(message["outcome"], "ok")
        checks.assertGreaterEqual(message["duration_ms"], 0)
    for private in (key, "resident@example.invalid", "token", "https://"):
        checks.assertNotIn(private, caplog.text)


@pytest.mark.parametrize(
    "damage", ["missing", "modified", "no_manifest", "invalid_json", "extra"],
)
def test_recovery_refuses_partial_or_corrupt_set(
    recovery_source: Settings,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    damage: str,
) -> None:
    """TASK-003 AC-003: Refuse damaged sets without exposing private data.

    Run ID: fd747de261a14e94a5e568c2571c9697.
    """
    archive = tmp_path / "archive"
    target = tmp_path / "replacement"
    attachment = archive / "attachments" / _RECOVERY_KEY
    backup(recovery_source, archive, "synthetic-release")
    if damage == "missing":
        attachment.unlink()
    elif damage == "modified":
        attachment.write_bytes(b"unexpected bytes")
    elif damage == "no_manifest":
        (archive / "manifest.json").unlink()
    elif damage == "invalid_json":
        (archive / "manifest.json").write_text("{", encoding="utf-8")
    else:
        (attachment.parent / "unexpected.bin").write_bytes(b"unexpected")

    with caplog.at_level(logging.INFO, logger="maintenance.operations"):
        with pytest.raises(RecoveryError):
            verify(archive, "synthetic-release")
        with pytest.raises(RecoveryError):
            restore(archive, target, "synthetic-release")

    checks = TestCase()
    checks.assertFalse(target.exists())
    checks.assertEqual(
        [json.loads(message)["outcome"] for message in caplog.messages],
        ["error", "error"],
    )
    checks.assertNotIn(attachment.name, caplog.text)
    checks.assertNotIn(str(tmp_path), caplog.text)


def test_backup_does_not_publish_missing_source_attachment(
    recovery_source: Settings,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """TASK-003 AC-003: Refuse to publish an incomplete recovery set.

    Run ID: fd747de261a14e94a5e568c2571c9697.
    """
    key = _RECOVERY_KEY
    (recovery_source.attachment_root / key).unlink()
    archive = tmp_path / "archive"
    with (
        caplog.at_level(logging.INFO, logger="maintenance.operations"),
        pytest.raises(RecoveryError, match="Missing or invalid recovery file"),
    ):
        backup(recovery_source, archive, "synthetic-release")

    checks = TestCase()
    checks.assertFalse(archive.exists())
    record, = map(json.loads, caplog.messages)
    checks.assertEqual(record["event"], "backup")
    checks.assertEqual(record["outcome"], "error")
    checks.assertNotIn(key, caplog.text)


@pytest.mark.parametrize("immutable", [False, True])
def test_recovery_reader_cannot_create_or_modify_database(
    recovery_source: Settings, tmp_path: Path, immutable: bool,
) -> None:
    """TASK-003 AC-003: Open recovery databases without write access.

    Run ID: fd747de261a14e94a5e568c2571c9697.
    """
    checks = TestCase()
    missing = tmp_path / "absent.sqlite3"
    with pytest.raises(sqlite3.OperationalError), closing(
        operations._read_only(missing, immutable=immutable),
    ):
        pytest.fail("A missing database opened successfully.")
    checks.assertFalse(missing.exists())

    with closing(operations._read_only(
        recovery_source.database_path, immutable=immutable,
    )) as database:
        with pytest.raises(sqlite3.OperationalError, match="readonly"):
            database.execute("DELETE FROM attachment")
        checks.assertEqual(
            database.execute("SELECT file_key FROM attachment").fetchall(),
            [(_RECOVERY_KEY,)],
        )


@pytest.mark.parametrize("command", [[], ["backup"]])
def test_recovery_cli_does_not_echo_invalid_arguments(
    command: list[str],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """TASK-003 AC-003: Refuse malformed CLI input with a fixed message.

    Run ID: fd747de261a14e94a5e568c2571c9697.
    """
    private = "resident@example.invalid/private.sqlite3"
    args = [*command, "--release", private, "--writers-stopped", private]
    monkeypatch.setattr(sys, "argv", ["operations", *args, private])
    with pytest.raises(SystemExit) as exit_info:
        operations.main()

    output = capsys.readouterr()
    checks = TestCase()
    checks.assertEqual(exit_info.value.code, 2)
    checks.assertEqual(output.out, "")
    checks.assertEqual(output.err, "Invalid command arguments. See --help.\n")


@pytest.mark.anyio
async def test_scheduler_isolates_failure_and_redacts_job_details(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """TASK-003 AC-003: Scheduler failures log only sanitized metadata.

    Run ID: fd747de261a14e94a5e568c2571c9697.
    """
    private = "resident@example.invalid/private.sqlite3"
    handlers: dict[signal.Signals, Callable[[], None]] = {}

    async def fail() -> None:
        raise ValueError(private)

    async def stop() -> None:
        handlers[signal.SIGTERM]()

    loop = asyncio.get_running_loop()
    monkeypatch.setattr(loop, "add_signal_handler", handlers.__setitem__)
    monkeypatch.setattr(scheduler, "JOBS", {1: fail, 2: stop})
    with caplog.at_level(logging.INFO, logger="maintenance.operations"):
        await asyncio.wait_for(scheduler._schedule(0.01), timeout=1)

    checks = TestCase()
    records = [json.loads(message) for message in caplog.messages]
    job_results = [
        (record["job_id"], record["outcome"])
        for record in records
        if record["event"] == "scheduler_job"
    ]
    checks.assertEqual(job_results, [(1, "error"), (2, "ok")])
    checks.assertNotIn(private, caplog.text)
