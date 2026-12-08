"""Provide versioned SQLite storage and shared transaction boundaries."""

from asyncio import to_thread
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import URL, Connection, event
from sqlalchemy.engine.interfaces import DBAPIConnection
from sqlalchemy.ext.asyncio import AsyncConnection, create_async_engine
from sqlalchemy.pool import NullPool


def _configure_sqlite(
    connection: DBAPIConnection, _record: object,
) -> None:
    connection.isolation_level = None
    cursor = connection.cursor()
    try:
        cursor.execute("PRAGMA foreign_keys = ON")
    finally:
        cursor.close()


def _begin_sqlite(connection: Connection) -> None:
    if connection.get_execution_options().get("write_transaction"):
        connection.exec_driver_sql("BEGIN IMMEDIATE")
    else:
        connection.exec_driver_sql("BEGIN")


def _migrate(
    connection: Connection, revision: str, *, downgrade: bool,
) -> None:
    config = Config(attributes={"connection": connection})
    migrations = Path(__file__).with_name("migrations")
    config.set_main_option(
        "script_location", str(migrations).replace("%", "%%"),
    )
    migrate = command.downgrade if downgrade else command.upgrade
    migrate(config, revision)


class Database:
    """Use one short SQLite transaction per unit of work."""

    def __init__(self, path: Path) -> None:
        """Configure the engine without opening a connection."""
        self._path = path
        self._engine = create_async_engine(
            URL.create("sqlite+aiosqlite", database=str(path)),
            poolclass=NullPool,
            hide_parameters=True,
        )
        event.listen(self._engine.sync_engine, "connect", _configure_sqlite)
        event.listen(self._engine.sync_engine, "begin", _begin_sqlite)

    async def initialize(self) -> None:
        """Create the SQLite file and upgrade it to the schema head."""
        await self.migrate("head")

    async def migrate(self, revision: str, *, downgrade: bool = False) -> None:
        """Apply an upgrade or downgrade to the specified schema revision."""
        if downgrade:
            if not await to_thread(self._path.is_file):
                raise FileNotFoundError(
                    f"Database does not exist: {self._path}",
                )
        else:
            await to_thread(
                self._path.parent.mkdir, parents=True, exist_ok=True,
            )
        async with self.transaction(write=True) as connection:
            await connection.run_sync(_migrate, revision, downgrade=downgrade)

    @asynccontextmanager
    async def transaction(
        self, *, write: bool = False,
    ) -> AsyncIterator[AsyncConnection]:
        """Commit on success; roll back all writes on error."""
        async with self._engine.connect() as connection:
            await connection.execution_options(write_transaction=write)
            async with connection.begin():
                yield connection

    async def close(self) -> None:
        """Release engine resources at process shutdown."""
        await self._engine.dispose()
