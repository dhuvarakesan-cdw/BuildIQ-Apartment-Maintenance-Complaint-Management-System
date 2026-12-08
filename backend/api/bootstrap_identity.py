"""Provision the first administrator from an authorized operator terminal."""

import sys
import warnings
from asyncio import run
from getpass import GetPassWarning, getpass

from pydantic import TypeAdapter
from sqlalchemy.exc import SQLAlchemyError

from .db import Database
from .errors import DomainError
from .identity import Credentials, IdentitySettings, Name, bootstrap_admin
from .settings import Settings


async def _provision(credentials: Credentials, name: Name) -> None:
    policy = IdentitySettings()
    database = Database(Settings().database_path)
    try:
        await database.initialize()
        await bootstrap_admin(database, policy, credentials, name)
    finally:
        await database.close()


def main() -> int:
    """Read the operator's credentials without accepting shell arguments."""
    if not sys.stdin.isatty() or len(sys.argv) != 1:
        sys.stderr.write("Bootstrap requires an interactive terminal.\n")
        return 1
    try:
        name = TypeAdapter(Name).validate_python(input("Name: "))
        email = input("Email: ")
        with warnings.catch_warnings():
            warnings.simplefilter("error", GetPassWarning)
            password = getpass("Password (at least 15 characters): ")
            confirmation = getpass("Confirm password: ")
        if password != confirmation:
            sys.stderr.write("Passwords do not match.\n")
            return 1
        credentials = Credentials(email=email, password=password)
        run(_provision(credentials, name))
    except (
        DomainError, ValueError, EOFError, GetPassWarning, KeyboardInterrupt,
        OSError, SQLAlchemyError,
    ):
        sys.stderr.write(
            "Bootstrap refused. Check policy and account state.\n",
        )
        return 1
    sys.stdout.write("Initial administrator created.\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
