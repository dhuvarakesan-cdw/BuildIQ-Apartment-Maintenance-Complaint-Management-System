"""Run API password work outside the server with bounded submissions."""

from asyncio import BoundedSemaphore, Future, get_running_loop, shield
from collections.abc import Callable
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from functools import cache
from multiprocessing import get_context
from secrets import token_urlsafe
from typing import Annotated, TypeVar

from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
from fastapi import Depends, Request

from .errors import Unavailable

_HASHER = PasswordHasher()
_WORKER_COUNT = 2
_Result = TypeVar("_Result")


def hash_password(password: str) -> str:
    """Hash one password with a fresh salt."""
    return _HASHER.hash(password)


@cache
def _dummy_hash() -> str:
    return hash_password(token_urlsafe(32))


def _verify(password_hash: str | None, password: str) -> bool:
    try:
        return _HASHER.verify(password_hash or _dummy_hash(), password)
    except VerifyMismatchError:
        return False


class PasswordWorkers:
    """Limit in-flight Argon2 operations to the dedicated worker count."""

    def __init__(self) -> None:
        """Create a process pool isolated from API connections."""
        self._slots = BoundedSemaphore(_WORKER_COUNT)
        self._pool = ProcessPoolExecutor(
            max_workers=_WORKER_COUNT, mp_context=get_context("spawn"),
            initializer=_dummy_hash,
        )

    def close(self) -> None:
        """Wait for outstanding password work and stop the workers."""
        self._pool.shutdown(cancel_futures=True)

    def _finished(self, future: Future) -> None:
        self._slots.release()
        if not future.cancelled():
            future.exception()

    async def _run(
        self, operation: Callable[..., _Result], *args: str | None,
    ) -> _Result:
        await self._slots.acquire()
        try:
            future = get_running_loop().run_in_executor(
                self._pool, operation, *args,
            )
        except (RuntimeError, OSError) as exc:
            self._slots.release()
            raise Unavailable from exc
        future.add_done_callback(self._finished)
        try:
            return await shield(future)
        except BrokenProcessPool as exc:
            raise Unavailable from exc

    async def hash(self, password: str) -> str:
        """Hash a password on a worker process."""
        return await self._run(hash_password, password)

    async def verify(self, password_hash: str | None, password: str) -> bool:
        """Verify a credential or perform equivalent work for a miss."""
        return await self._run(_verify, password_hash, password)


def get_password_workers(request: Request) -> PasswordWorkers:
    """Return the password workers owned by this application."""
    return request.app.state.password_workers


PasswordWork = Annotated[PasswordWorkers, Depends(get_password_workers)]
