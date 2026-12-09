"""Expose the scoped dashboard for the authenticated session."""

from fastapi import APIRouter, Response

from .complaint_policy import WorkflowClock
from .dashboard_service import DashboardView, build_dashboard
from .dependencies import Db
from .errors import error_responses
from .identity_access import Bearer, Policy, require_session

router = APIRouter(
    tags=["dashboard"], responses=error_responses(401, 403, 503),
)


@router.get(
    "/dashboard", response_model=DashboardView,
    summary="Read the current dashboard",
)
async def read_dashboard(
    response: Response, database: Db, bearer: Bearer, policy: Policy,
    clock: WorkflowClock,
) -> DashboardView:
    """Authenticate and build the dashboard within one read transaction."""
    response.headers["Cache-Control"] = "private, no-store"
    async with database.transaction() as connection:
        actor, _ = await require_session(connection, bearer, policy)
        return await build_dashboard(actor, connection, clock())
