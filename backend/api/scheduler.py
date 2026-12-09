"""Run registered jobs in a process separate from HTTP requests."""

import asyncio
import signal
from collections.abc import Awaitable, Callable
from functools import partial
from time import monotonic

from pydantic import PositiveFloat
from pydantic_settings import BaseSettings, SettingsConfigDict

from api.db import Database
from api.operations import (
    Operation,
    configure_telemetry,
    observe,
    require_schema,
)
from api.scheduled_complaints import (
    ComplaintCheckLag,
    check_scheduled_complaints,
)
from api.settings import Settings

_Job = Callable[[], Awaitable[ComplaintCheckLag | None]]
_COMPLAINT_CHECK_JOB = 1
JOBS: dict[int, _Job] = {}


class SchedulerSettings(BaseSettings):
    """Configure only the independently supervised scheduler."""

    model_config = SettingsConfigDict(
        env_prefix="APP_SCHEDULER_", frozen=True, allow_inf_nan=False,
    )

    interval_seconds: PositiveFloat


async def _run_job(
    job_id: int, job: _Job, last_success: float | None,
) -> None:
    with observe(Operation.JOB, job_id=job_id) as observation:
        if last_success is not None:
            observation.previous_success_age_seconds = round(
                monotonic() - last_success, 3,
            )
        lag = await job()
        if lag is not None:
            observation.overdue_lag_seconds = lag.overdue_lag_seconds
            observation.response_lag_seconds = lag.response_lag_seconds


async def _schedule(
    interval: float, jobs: dict[int, _Job] | None = None,
) -> None:
    loop = asyncio.get_running_loop()
    stopping = asyncio.Event()
    for signum in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(signum, stopping.set)

    registered = JOBS if jobs is None else jobs
    successes: dict[int, float] = {}
    while not stopping.is_set():
        with observe(Operation.SCHEDULER):
            for job_id, job in registered.items():
                if stopping.is_set():
                    return
                result, = await asyncio.gather(
                    _run_job(job_id, job, successes.get(job_id)),
                    return_exceptions=True,
                )
                if isinstance(result, asyncio.CancelledError):
                    raise result
                if result is None:
                    successes[job_id] = monotonic()
        try:
            await asyncio.wait_for(stopping.wait(), timeout=interval)
        except TimeoutError:
            continue


async def _serve(interval: float, database: Database) -> None:
    jobs = {
        **JOBS,
        _COMPLAINT_CHECK_JOB: partial(check_scheduled_complaints, database),
    }
    try:
        await _schedule(interval, jobs)
    finally:
        await database.close()


def main() -> int:
    """Start the worker and return a failure status for the supervisor."""
    configure_telemetry()
    try:
        with observe(Operation.SCHEDULER):
            config = SchedulerSettings()
            path = Settings().database_path
            require_schema(path)
        asyncio.run(_serve(config.interval_seconds, Database(path)))
    except (Exception, asyncio.CancelledError) as error:
        raise SystemExit(1) from error
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
