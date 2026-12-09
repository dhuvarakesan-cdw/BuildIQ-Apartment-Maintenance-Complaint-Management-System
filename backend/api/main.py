"""Expose the FastAPI entry point and public health endpoint."""

from asyncio import to_thread
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import APIRouter, FastAPI
from pydantic import BaseModel

from . import (
    attachments,
    communication,
    complaints,
    dashboard,
    identity,
    property,
    staff,
)
from .db import Database
from .email_relay import EmailRelay, RelaySettings
from .errors import install_error_handlers
from .passwords import PasswordWorkers
from .settings import Settings
from .workflow import WorkflowSettings

api_v1 = APIRouter(prefix="/api/v1")
api_v1.include_router(identity.auth)
api_v1.include_router(identity.accounts)
api_v1.include_router(property.router)
api_v1.include_router(complaints.router)
api_v1.include_router(staff.router)
api_v1.include_router(complaints.maintenance)
api_v1.include_router(attachments.router)
api_v1.include_router(communication.router)
api_v1.include_router(dashboard.router)


class HealthResponse(BaseModel):
    """Report liveness without divulging infrastructure details."""

    status: Literal["ok"] = "ok"


def create_app(
    settings: Settings | None = None,
    *, identity_settings: identity.IdentitySettings | None = None,
    intake_settings: complaints.IntakeSettings | None = None,
    attachment_settings: attachments.AttachmentSettings | None = None,
    workflow_settings: WorkflowSettings | None = None,
) -> FastAPI:
    """Build an app with injectable runtime paths and no scheduler."""
    config = settings if settings is not None else Settings()
    intake = (
        intake_settings if intake_settings is not None
        else complaints.IntakeSettings()
    )
    upload_policy = (
        attachment_settings if attachment_settings is not None
        else attachments.AttachmentSettings()
    )

    @asynccontextmanager
    async def lifespan(application: FastAPI) -> AsyncIterator[None]:
        if config.environment == "production" and not (
            intake.approved_emergency_guidance
        ):
            raise RuntimeError(
                "Set APP_INTAKE_APPROVED_EMERGENCY_GUIDANCE to approved "
                "emergency instructions before starting in production."
            )
        if config.environment == "production":
            if not upload_policy.no_scan_approved:
                raise RuntimeError(
                    "No-scan attachment handling requires agency approval."
                )
            if not {
                "allowed_formats", "max_file_bytes", "max_files",
                "orphan_grace_seconds",
            }.issubset(upload_policy.model_fields_set):
                raise RuntimeError(
                    "Configure approved APP_ATTACHMENTS_ policy values."
                )
        database = Database(config.database_path)
        try:
            await database.initialize()
            await to_thread(
                config.attachment_root.mkdir,
                mode=0o700,
                parents=True,
                exist_ok=True,
            )
            await attachments.reconcile(
                database, config.attachment_root, upload_policy,
            )
            application.state.database = database
            application.state.settings = config
            passwords = PasswordWorkers()
            application.state.password_workers = passwords
            try:
                yield
            finally:
                await to_thread(passwords.close)
        finally:
            await database.close()

    application = FastAPI(
        title="Apartment Maintenance & Complaint Management System",
        lifespan=lifespan,
        openapi_url="/openapi.json" if config.openapi_enabled else None,
        redoc_url=None,
    )
    application.state.identity_settings = (
        identity_settings if identity_settings is not None
        else identity.IdentitySettings()
    )
    application.state.email_relay = EmailRelay(RelaySettings())
    application.state.intake_settings = intake
    application.state.attachment_settings = upload_policy
    application.state.workflow_settings = (
        workflow_settings if workflow_settings is not None
        else WorkflowSettings()
    )
    install_error_handlers(application)
    application.include_router(api_v1)

    @application.get(
        "/api/health",
        response_model=HealthResponse,
        status_code=200,
        summary="Check API liveness",
        description="Report liveness without disclosing runtime settings.",
        tags=["system"],
    )
    async def health() -> HealthResponse:
        return HealthResponse()

    return application


app = create_app()
