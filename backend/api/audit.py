"""Persist attributable change snapshots within caller transactions."""

import json
from time import time
from uuid import uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection


async def record_audit(
    connection: AsyncConnection, actor: str, action: str,
    target_type: str, target_id: str, details: dict,
) -> None:
    """Record safe change snapshots in the same transaction as the write."""
    await connection.execute(text("""
        INSERT INTO audit_entry
        (id, actor_id, action, target_type, target_id, occurred_at, details)
        VALUES (:id, :actor, :action, :type, :target, :time, :details)
    """), {
        "id": uuid4().hex, "actor": actor, "action": action,
        "type": target_type, "target": target_id, "time": int(time()),
        "details": json.dumps(details),
    })
