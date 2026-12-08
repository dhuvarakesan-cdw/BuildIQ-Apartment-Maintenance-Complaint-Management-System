"""Read and maintain the property hierarchy and restricted audit trail."""

import json
from dataclasses import dataclass
from enum import StrEnum
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, Query
from pydantic import BaseModel, model_validator
from sqlalchemy import column, insert, select, table, text, update
from sqlalchemy.engine import RowMapping
from sqlalchemy.ext.asyncio import AsyncConnection
from sqlalchemy.sql.selectable import TableClause

from .audit import record_audit
from .dependencies import Db
from .errors import Conflict, NotFound, error_responses
from .identity_access import Bearer, Policy, admin_transaction
from .identity_service import State
from .schemas import Command, Identifier, Name

router = APIRouter(
    prefix="/admin/property", tags=["property"],
    responses=error_responses(401, 403, 503),
)
OccupancyState = Literal["vacant", "occupied", "unavailable"]


class Kind(StrEnum):
    """Accept only known hierarchy collections in route parameters."""

    BUILDINGS = "buildings"
    BLOCKS = "blocks"
    FLOORS = "floors"
    UNITS = "units"


@dataclass(frozen=True)
class _Level:
    table: TableClause
    label: str
    parent: str | None = None


_LEVELS = {
    Kind.BUILDINGS: _Level(
        table("building", column("id"), column("name")), "name",
    ),
    Kind.BLOCKS: _Level(
        table("block", column("id"), column("name"), column("building_id")),
        "name", "building_id",
    ),
    Kind.FLOORS: _Level(
        table("floor", column("id"), column("number"), column("block_id")),
        "number", "block_id",
    ),
    Kind.UNITS: _Level(
        table("unit", column("id"), column("number"), column("floor_id"),
              column("occupancy_state")), "number", "floor_id",
    ),
}
_PATH = table("unit_path", *(column(field) for field in (
    "id", "number", "occupancy_state", "floor_id", "floor_number",
    "block_id", "block_name", "building_id", "building_name",
)))


class PropertyCommand(Command):
    """Accept labels, hierarchy links, and unit-only occupancy state."""

    name: Name | None = None
    number: Name | None = None
    parent_id: Identifier | None = None
    occupancy_state: OccupancyState | None = None

    @model_validator(mode="after")
    def validate_changes(self) -> "PropertyCommand":
        """Require at least one provided value and reject null changes."""
        if not self.model_fields_set or any(
            getattr(self, field) is None for field in self.model_fields_set
        ):
            raise ValueError("Specify at least one valid property value.")
        return self


class PropertyView(BaseModel):
    """Expose a stable node identifier and its direct parent."""

    id: str
    kind: Kind
    name: str | None = None
    number: str | None = None
    parent_id: str | None = None


class UnitPath(BaseModel):
    """Disambiguate a unit with all ancestor IDs and labels."""

    building_id: str
    building_name: str
    block_id: str
    block_name: str
    floor_id: str
    floor_number: str
    unit_id: str
    unit_number: str


class OccupantView(BaseModel):
    """Expose the verified association and its administrator attribution."""

    occupancy_id: str
    account_id: str
    name: str
    state: State
    verified_at: int
    verified_by: str


class UnitView(PropertyView):
    """Expose a unit's current state and stable property path."""

    occupancy_state: OccupancyState
    path: UnitPath


class UnitDetail(UnitView):
    """Include all currently verified residents of a single unit."""

    residents: list[OccupantView]


class AuditView(BaseModel):
    """Represent a committed, restricted administrative change."""

    id: str
    actor_id: str
    action: str
    target_type: str
    target_id: str
    occurred_at: int
    details: dict


def _view(kind: Kind, row: RowMapping) -> PropertyView | UnitView:
    level = _LEVELS[kind]
    if kind == Kind.UNITS:
        return UnitView(
            id=row["id"], kind=kind, number=row["number"],
            parent_id=row["floor_id"], occupancy_state=row["occupancy_state"],
            path=UnitPath(
                unit_id=row["id"], unit_number=row["number"], **dict(row),
            ),
        )
    return PropertyView(
        id=row["id"], kind=kind, **{level.label: row[level.label]},
        parent_id=row[level.parent] if level.parent else None,
    )


async def _node(
    connection: AsyncConnection, kind: Kind, node_id: str,
) -> PropertyView | UnitView:
    source = _PATH if kind == Kind.UNITS else _LEVELS[kind].table
    result = await connection.execute(
        select(source).where(source.c.id == node_id),
    )
    row = result.mappings().one_or_none()
    if row is None:
        raise NotFound
    return _view(kind, row)


async def _detail(
    connection: AsyncConnection, kind: Kind, node_id: str,
) -> UnitDetail | PropertyView:
    node = await _node(connection, kind, node_id)
    if not isinstance(node, UnitView):
        return node
    result = await connection.execute(text("""
        SELECT occupancy_id, id AS account_id, name, state,
               verified_at, verified_by
        FROM account_identity WHERE unit_id = :id ORDER BY name, id
    """), {"id": node_id})
    return UnitDetail(
        **node.model_dump(),
        residents=[
            OccupantView.model_validate(row) for row in result.mappings()
        ],
    )


def _values(
    kind: Kind, payload: PropertyCommand, *, creating: bool,
) -> dict:
    level = _LEVELS[kind]
    fields = payload.model_dump(exclude_unset=True)
    allowed = {level.label}
    if level.parent:
        allowed.add("parent_id")
    if kind == Kind.UNITS:
        allowed.add("occupancy_state")
    if fields.keys() - allowed or (
        creating and (
            level.label not in fields
            or (level.parent and "parent_id" not in fields)
        )
    ):
        raise Conflict
    if "parent_id" in fields:
        fields[level.parent] = fields.pop("parent_id")
    return fields


@router.get("/audit", response_model=list[AuditView])
async def list_audit(
    database: Db, bearer: Bearer, policy: Policy,
    target_id: Identifier | None = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 100,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> list[AuditView]:
    """Read restricted audit records without exposing operational secrets."""
    async with admin_transaction(database, bearer, policy) as (connection, _):
        rows = await connection.execute(text("""
            SELECT id, actor_id, action, target_type, target_id,
                   occurred_at, details FROM audit_entry
            WHERE (:target IS NULL OR target_id = :target)
            ORDER BY occurred_at DESC, rowid DESC LIMIT :limit OFFSET :offset
        """), {"target": target_id, "limit": limit, "offset": offset})
        return [
            AuditView(**(dict(row) | {"details": json.loads(row["details"])}))
            for row in rows.mappings()
        ]


@router.get("/{kind}", response_model=list[UnitView | PropertyView],
            responses=error_responses(409))
async def list_nodes(
    kind: Kind, database: Db, bearer: Bearer, policy: Policy,
    parent_id: Identifier | None = None,
) -> list[PropertyView | UnitView]:
    """List all nodes at a level or restrict the list to a parent."""
    async with admin_transaction(database, bearer, policy) as (connection, _):
        level = _LEVELS[kind]
        source = _PATH if kind == Kind.UNITS else level.table
        query = select(source).order_by(source.c[level.label], source.c.id)
        if parent_id is not None:
            if level.parent is None:
                raise Conflict
            query = query.where(source.c[level.parent] == parent_id)
        rows = await connection.execute(query)
        return [_view(kind, row) for row in rows.mappings()]


@router.get("/{kind}/{node_id}", response_model=UnitDetail | PropertyView,
            responses=error_responses(404))
async def get_node(
    kind: Kind, node_id: Identifier, database: Db, bearer: Bearer,
    policy: Policy,
) -> UnitDetail | PropertyView:
    """Read a node and include current occupants for a unit."""
    async with admin_transaction(database, bearer, policy) as (connection, _):
        return await _detail(connection, kind, node_id)


@router.post(
    "/{kind}", status_code=201, response_model=UnitView | PropertyView,
    responses=error_responses(409),
)
async def create_node(
    kind: Kind, payload: PropertyCommand, database: Db,
    bearer: Bearer, policy: Policy,
) -> PropertyView | UnitView:
    """Create a validated node and commit its audit entry atomically."""
    async with admin_transaction(database, bearer, policy, write=True) as (
        connection, actor,
    ):
        level = _LEVELS[kind]
        node_id = uuid4().hex
        fields = _values(kind, payload, creating=True)
        await connection.execute(
            insert(level.table).values(id=node_id, **fields),
        )
        node = await _node(connection, kind, node_id)
        await record_audit(
            connection, actor, "property.created", level.table.name, node_id,
            {"after": node.model_dump(mode="json")},
        )
        return node


@router.patch("/{kind}/{node_id}", response_model=UnitView | PropertyView,
              responses=error_responses(404, 409))
async def update_node(
    kind: Kind, node_id: Identifier, payload: PropertyCommand,
    database: Db, bearer: Bearer, policy: Policy,
) -> PropertyView | UnitView:
    """Save a node's metadata, placement or occupancy and audit the change."""
    async with admin_transaction(database, bearer, policy, write=True) as (
        connection, actor,
    ):
        level = _LEVELS[kind]
        previous = await _node(connection, kind, node_id)
        fields = _values(kind, payload, creating=False)
        await connection.execute(
            update(level.table).where(level.table.c.id == node_id)
            .values(fields),
        )
        node = await _node(connection, kind, node_id)
        await record_audit(
            connection, actor, "property.updated", level.table.name, node_id,
            {"before": previous.model_dump(mode="json"),
             "after": node.model_dump(mode="json")},
        )
        return node
