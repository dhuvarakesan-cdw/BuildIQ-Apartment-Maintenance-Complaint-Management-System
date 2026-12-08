"""Configure maintenance intake and expose authorized complaint records."""

from enum import StrEnum
from typing import Annotated, Self
from uuid import uuid4

from fastapi import (
    APIRouter,
    Depends,
    Header,
    HTTPException,
    Request,
    Response,
)
from fastapi.exceptions import RequestValidationError
from pydantic import (
    BaseModel,
    Field,
    StringConstraints,
    ValidationError,
    model_validator,
)
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy import select, text
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncConnection
from sqlalchemy.sql.selectable import TableClause

from .attachments import (
    AttachmentSettings,
    AttachmentView,
    ImageFormat,
    Promoter,
    list_attachments,
    multipart,
    read_json,
    upload_batch,
)
from .audit import record_audit
from .complaint_policy import (
    Channel,
    complaint,
    invalid_field,
    require_complaint,
    require_intake_role,
    scoped_complaints,
)
from .complaint_service import (
    IntakeCommand,
    maintenance_category,
    maintenance_priority,
    submit_intake,
)
from .dependencies import Db
from .errors import NotFound, error_responses
from .identity_access import Bearer, Policy, admin_transaction, require_session
from .schemas import Command, Identifier, Name

router = APIRouter(
    prefix="/complaints", tags=["complaints"],
    responses=error_responses(401, 403, 503),
)
maintenance = APIRouter(
    prefix="/admin/maintenance", tags=["maintenance configuration"],
    responses=error_responses(401, 403, 503),
)

_TargetSeconds = Annotated[int, Field(strict=True, gt=0, le=2_147_483_647)]
_Active = Annotated[bool, Field(strict=True)]
_RetryKey = Annotated[str, Header(
    alias="Idempotency-Key", min_length=1, max_length=128,
    pattern=r"^[!-~]+$",
)]


class IntakeSettings(BaseSettings):
    """Accept only operator-provisioned approved emergency guidance."""

    model_config = SettingsConfigDict(env_prefix="APP_INTAKE_", frozen=True)

    approved_emergency_guidance: Annotated[str, StringConstraints(
        strip_whitespace=True, min_length=1, max_length=4000,
    )] | None = None


def _intake_settings(request: Request) -> IntakeSettings:
    return request.app.state.intake_settings


class Kind(StrEnum):
    """Restrict configuration operations to supported collections."""

    CATEGORIES = "categories"
    PRIORITIES = "priorities"


_CONFIG = {
    Kind.CATEGORIES: maintenance_category,
    Kind.PRIORITIES: maintenance_priority,
}


class ConfigurationView(BaseModel):
    """Show a maintenance option and its target if it is a priority."""

    id: str
    name: str
    active: bool
    target_seconds: int | None = None


class CategoryCreate(Command):
    """Require a name and default new categories to active."""

    name: Name
    active: _Active = True


class PriorityCreate(CategoryCreate):
    """Require a positive target duration for new priorities."""

    target_seconds: _TargetSeconds


class ConfigurationPatch(Command):
    """Accept partial changes to an existing option."""

    name: Name | None = None
    active: _Active | None = None
    target_seconds: _TargetSeconds | None = None

    @model_validator(mode="after")
    def validate_changes(self) -> Self:
        """Reject empty changes and point null values at their fields."""
        if not self.model_fields_set:
            raise ValueError("Specify at least one configuration field.")
        for field in ("name", "active", "target_seconds"):
            if field in self.model_fields_set and getattr(self, field) is None:
                raise invalid_field(field)
        return self


class IntakeUploadPolicy(BaseModel):
    """Describe the enabled image formats and per-file byte limit."""

    allowed_formats: tuple[ImageFormat, ...]
    max_file_bytes: int


class IntakeOptions(BaseModel):
    """List selectable options and distinguish intake from dispatch."""

    categories: list[ConfigurationView]
    priorities: list[ConfigurationView]
    upload_policy: IntakeUploadPolicy
    emergency_guidance: str | None
    emergency_notice: str = (
        "Complaint intake does not request emergency response."
    )


class ComplaintView(BaseModel):
    """Expose shared intake facts and admin-only actor identifiers."""

    reference: str
    title: str
    description: str
    location: str
    channel: Channel
    unit_id: str
    category_id: str
    category_name: str
    priority_id: str
    priority_name: str
    target_seconds: int
    submitted_at: int
    updated_at: int
    due_at: int
    status: str
    subject_id: str | None = None
    submitted_by: str | None = None
    attachments: list[AttachmentView] | None = None


class HistoryView(BaseModel):
    """Expose a status change without leaking internal actor data."""

    from_status: str | None = None
    to_status: str
    occurred_at: int
    actor_id: str | None = None


class ComplaintDetail(ComplaintView):
    """Include the complaint's authorized history and attachments."""

    history: list[HistoryView]
    attachments: list[AttachmentView]


def _project(row: RowMapping, *, include_actor_ids: bool) -> ComplaintView:
    fields = ComplaintView.model_fields.keys() - {
        "subject_id", "submitted_by", "attachments",
    }
    data = {field: row[field] for field in fields}
    if include_actor_ids:
        data.update(
            subject_id=row["subject_id"], submitted_by=row["submitted_by"],
        )
    return ComplaintView.model_validate(data)


async def _read_options(
    connection: AsyncConnection, source: TableClause, *, active_only: bool,
) -> list[ConfigurationView]:
    query = select(source).order_by(source.c.name, source.c.id)
    if active_only:
        query = query.where(source.c.active == 1)
    rows = (await connection.execute(query)).mappings()
    return [ConfigurationView.model_validate(row) for row in rows]


@maintenance.get(
    "/{kind}", response_model=list[ConfigurationView],
    response_model_exclude_none=True,
)
async def list_configuration(
    kind: Kind, database: Db, bearer: Bearer, policy: Policy,
) -> list[ConfigurationView]:
    """List current and retired maintenance options for administrators."""
    async with admin_transaction(database, bearer, policy) as (connection, _):
        return await _read_options(
            connection, _CONFIG[kind], active_only=False,
        )


async def _create_configuration(
    source: TableClause, payload: CategoryCreate | PriorityCreate,
    database: Db, bearer: Bearer, policy: Policy,
) -> ConfigurationView:
    async with admin_transaction(
        database, bearer, policy, write=True,
    ) as (connection, actor_id):
        values = payload.model_dump()
        option_id = uuid4().hex
        await connection.execute(
            source.insert().values(id=option_id, **values),
        )
        await record_audit(
            connection, actor_id, "created", source.name, option_id, values,
        )
        return ConfigurationView(id=option_id, **values)


@maintenance.post(
    "/categories", status_code=201, response_model=ConfigurationView,
    response_model_exclude_none=True, responses=error_responses(409),
)
async def create_category(
    payload: CategoryCreate, database: Db, bearer: Bearer, policy: Policy,
) -> ConfigurationView:
    """Add a maintenance category."""
    return await _create_configuration(
        maintenance_category, payload, database, bearer, policy,
    )


@maintenance.post(
    "/priorities", status_code=201, response_model=ConfigurationView,
    response_model_exclude_none=True, responses=error_responses(409),
)
async def create_priority(
    payload: PriorityCreate, database: Db, bearer: Bearer, policy: Policy,
) -> ConfigurationView:
    """Add a maintenance priority with a positive target in seconds."""
    return await _create_configuration(
        maintenance_priority, payload, database, bearer, policy,
    )


@maintenance.patch(
    "/{kind}/{option_id}", response_model=ConfigurationView,
    response_model_exclude_none=True, responses=error_responses(404, 409),
)
async def update_configuration(
    kind: Kind, option_id: Identifier, payload: ConfigurationPatch,
    database: Db, bearer: Bearer, policy: Policy,
) -> ConfigurationView:
    """Change an option without rewriting snapshots on existing complaints."""
    async with admin_transaction(
        database, bearer, policy, write=True,
    ) as (connection, actor_id):
        values = payload.model_dump(exclude_unset=True)
        if kind is Kind.CATEGORIES and "target_seconds" in values:
            raise invalid_field("target_seconds")
        source = _CONFIG[kind]
        statement = (
            source.update().where(source.c.id == option_id)
            .values(**values).returning(*source.c)
        )
        row = (await connection.execute(statement)).mappings().one_or_none()
        if row is None:
            raise NotFound
        await record_audit(
            connection, actor_id, "updated", source.name, option_id, values,
        )
        return ConfigurationView.model_validate(row)


@router.get("/intake-options", response_model=IntakeOptions)
async def intake_options(
    request: Request, database: Db, bearer: Bearer, policy: Policy,
    settings: Annotated[IntakeSettings, Depends(_intake_settings)],
) -> IntakeOptions:
    """Show active options, upload rules and approved emergency guidance."""
    attachments: AttachmentSettings = request.app.state.attachment_settings
    async with database.transaction() as connection:
        actor, _ = await require_session(connection, bearer, policy)
        require_intake_role(actor)
        return IntakeOptions(
            upload_policy=IntakeUploadPolicy(
                allowed_formats=attachments.allowed_formats,
                max_file_bytes=attachments.max_file_bytes,
            ),
            categories=await _read_options(
                connection, maintenance_category, active_only=True,
            ),
            priorities=await _read_options(
                connection, maintenance_priority, active_only=True,
            ),
            emergency_guidance=settings.approved_emergency_guidance,
        )


def _parse_intake(value: str | bytes) -> IntakeCommand:
    try:
        return IntakeCommand.model_validate_json(value)
    except ValidationError as exc:
        raise RequestValidationError([
            {"loc": ("body", *error["loc"]), "type": error["type"]}
            for error in exc.errors(include_input=False)
        ]) from exc


@router.post(
    "", status_code=201, response_model=ComplaintView,
    response_model_exclude_none=True, responses={
        **error_responses(409),
        200: {"model": ComplaintView, "description": "Authorized retry"},
    },
    openapi_extra={"requestBody": {"required": True, "content": {
        "application/json": {"schema": IntakeCommand.model_json_schema()},
        "multipart/form-data": {"schema": {
            "type": "object", "required": ["payload"], "properties": {
                "payload": {"type": "string", "description": "Intake JSON"},
                "purpose": {"type": "string", "const": "complaint_intake"},
                "files": {"type": "array", "items": {
                    "type": "string", "format": "binary",
                }},
            },
        }},
    }}},
)
async def submit_complaint(
    request: Request, retry_key: _RetryKey, response: Response,
    database: Db, bearer: Bearer, policy: Policy, promote: Promoter,
) -> ComplaintView:
    """Commit one intake or replay the record tied to this actor and key."""
    async with database.transaction() as connection:
        actor, _ = await require_session(connection, bearer, policy)
        require_intake_role(actor)
    content_type = request.headers.get("content-type", "application/json")
    media_type = content_type.partition(";")[0].strip().lower()
    async with upload_batch(request, database, promote) as batch:
        if media_type == "multipart/form-data":
            async with multipart(request, batch.settings) as form:
                commands = form.getlist("payload")
                if len(commands) != 1 or not isinstance(commands[0], str):
                    raise invalid_field("payload")
                payload = _parse_intake(commands[0])
                await batch.stage(form, intake=True)
        elif media_type == "application/json":
            payload = _parse_intake(await read_json(request))
        else:
            raise HTTPException(415, "Unsupported intake content type.")
        result = await submit_intake(
            database, bearer, policy, payload, retry_key, batch,
        )
    response.status_code = 200 if result.replayed else 201
    view = _project(result.row, include_actor_ids=result.include_actor_ids)
    return view.model_copy(update={"attachments": result.attachments})


@router.get(
    "", response_model=list[ComplaintView], response_model_exclude_none=True,
)
async def list_complaints(
    database: Db, bearer: Bearer, policy: Policy,
) -> list[ComplaintView]:
    """List complaints visible to the current actor, newest first."""
    async with database.transaction() as connection:
        actor, _ = await require_session(connection, bearer, policy)
        query = scoped_complaints(actor).order_by(
            complaint.c.submitted_at.desc(), complaint.c.reference.desc(),
        )
        rows = (await connection.execute(query)).mappings()
        return [
            _project(row, include_actor_ids=actor["role"] == "admin")
            for row in rows
        ]


@router.get(
    "/{id}", response_model=ComplaintDetail, response_model_exclude_none=True,
    responses=error_responses(404),
)
async def get_complaint(
    id: Identifier, request: Request, database: Db, bearer: Bearer,
    policy: Policy,
) -> ComplaintDetail:
    """Read a scoped complaint and its status history."""
    async with database.transaction() as connection:
        actor, _ = await require_session(connection, bearer, policy)
        row = await require_complaint(connection, actor, id)
        include_actor_ids = actor["role"] == "admin"
        timeline = await connection.execute(text("""
            SELECT from_status, to_status, occurred_at,
                CASE WHEN :admin THEN actor_id END AS actor_id
            FROM complaint_history WHERE complaint_reference = :reference
            ORDER BY occurred_at, from_status IS NOT NULL, id
        """), {"reference": id, "admin": include_actor_ids})
        return ComplaintDetail(
            **_project(row, include_actor_ids=include_actor_ids).model_dump(
                exclude={"attachments"},
            ),
            history=[
                HistoryView.model_validate(event)
                for event in timeline.mappings()
            ],
            attachments=await list_attachments(
                connection, request.app.state.settings.attachment_root,
                actor, id,
            ),
        )
