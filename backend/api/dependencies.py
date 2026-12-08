"""Expose shared application dependencies to routes."""

from typing import Annotated

from fastapi import Depends, Request

from .db import Database


def get_database(request: Request) -> Database:
    """Return the shared SQLite database for this request."""
    return request.app.state.database


Db = Annotated[Database, Depends(get_database)]
