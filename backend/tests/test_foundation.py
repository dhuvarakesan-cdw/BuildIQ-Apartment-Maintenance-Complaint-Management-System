"""Verify the preview and persistence foundation using isolated paths."""

from pathlib import Path
from unittest import TestCase

import pytest
from httpx import ASGITransport, AsyncClient

from api.main import create_app
from api.settings import Settings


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
            checks.assertEqual(version.scalar_one(), "20261208_baseline")
            checks.assertEqual(foreign_keys.scalar_one(), 1)
