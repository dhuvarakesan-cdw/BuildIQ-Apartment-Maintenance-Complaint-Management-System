"""Translate domain failures into safe, consistent HTTP responses."""

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse


class DomainError(Exception):
    """Represent an expected failure without depending on HTTP."""


class Unauthenticated(DomainError):
    """Indicate missing or invalid credentials."""


class Forbidden(DomainError):
    """Indicate that an authenticated caller cannot perform an action."""


class NotFound(DomainError):
    """Indicate that no matching resource exists in the caller's scope."""


class Conflict(DomainError):
    """Indicate a write conflict that requires refreshing state."""


_DOMAIN_RESPONSES = {
    Unauthenticated: (401, "Authentication required."),
    Forbidden: (403, "Action forbidden."),
    NotFound: (404, "Resource not found."),
    Conflict: (409, "Resource conflict. Refresh before retrying."),
}


async def _handle_domain_error(
    _request: Request, exc: DomainError,
) -> JSONResponse:
    status, detail = next(
        (
            _DOMAIN_RESPONSES[error_type]
            for error_type in type(exc).__mro__
            if error_type in _DOMAIN_RESPONSES
        ),
        (500, "Internal server error."),
    )
    headers = {"WWW-Authenticate": "Bearer"} if status == 401 else None
    return JSONResponse(
        {"detail": detail}, status_code=status, headers=headers,
    )


async def _handle_validation_error(
    _request: Request, exc: RequestValidationError,
) -> JSONResponse:
    return JSONResponse(
        {
            "detail": [
                {
                    "loc": error["loc"],
                    "msg": "Invalid value.",
                    "type": error["type"],
                }
                for error in exc.errors()
            ],
        },
        status_code=422,
    )


def install_error_handlers(app: FastAPI) -> None:
    """Register the shared application error contract."""
    app.add_exception_handler(DomainError, _handle_domain_error)
    app.add_exception_handler(
        RequestValidationError, _handle_validation_error,
    )
