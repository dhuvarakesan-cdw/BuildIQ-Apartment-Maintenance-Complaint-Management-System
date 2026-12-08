"""Apply explicit Alembic revisions while database writers are stopped."""

from argparse import ArgumentParser
from asyncio import run

from .db import Database
from .settings import Settings


async def _apply_revision(revision: str, *, downgrade: bool) -> None:
    database = Database(Settings().database_path)
    try:
        await database.migrate(revision, downgrade=downgrade)
    finally:
        await database.close()


def main() -> None:
    """Read the migration direction and target revision from the CLI."""
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("direction", choices=("upgrade", "downgrade"))
    parser.add_argument("revision", help="Target Alembic revision")
    arguments = parser.parse_args()
    run(_apply_revision(
        arguments.revision, downgrade=arguments.direction == "downgrade",
    ))


if __name__ == "__main__":
    main()
