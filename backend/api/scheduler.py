"""Run registered jobs in a process separate from HTTP requests."""

import asyncio
import signal
from collections.abc import Awaitable, Callable

from pydantic import PositiveFloat
from pydantic_settings import BaseSettings, SettingsConfigDict

from api.operations import (
    Operation,
    configure_telemetry,
    observe,
    require_schema,
)
from api.settings import Settings

JOBS: dict[int, Callable[[], Awaitable[None]]] = {}


class SchedulerSettings(BaseSettings):
    """Configure only the independently supervised scheduler."""

    model_config = SettingsConfigDict(
        env_prefix="APP_SCHEDULER_", frozen=True, allow_inf_nan=False,
    )

    interval_seconds: PositiveFloat


async def _run_job(
    job_id: int, job: Callable[[], Awaitable[None]],
) -> None:
    with observe(Operation.JOB, job_id=job_id):
        await job()


async def _schedule(interval: float) -> None:
    loop = asyncio.get_running_loop()
    stopping = asyncio.Event()
    for signum in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(signum, stopping.set)

    while not stopping.is_set():
        with observe(Operation.SCHEDULER):
            for job_id, job in JOBS.items():
                if stopping.is_set():
                    return
                result, = await asyncio.gather(
                    _run_job(job_id, job), return_exceptions=True,
                )
                if isinstance(result, asyncio.CancelledError):
                    raise result
        try:
            await asyncio.wait_for(stopping.wait(), timeout=interval)
        except TimeoutError:
            continue


def main() -> int:
    """Start the worker and return a failure status for the supervisor."""
    configure_telemetry()
    try:
        with observe(Operation.SCHEDULER):
            config = SchedulerSettings()
            require_schema(Settings().database_path)
        asyncio.run(_schedule(config.interval_seconds))
    except (Exception, asyncio.CancelledError) as error:
        raise SystemExit(1) from error
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
