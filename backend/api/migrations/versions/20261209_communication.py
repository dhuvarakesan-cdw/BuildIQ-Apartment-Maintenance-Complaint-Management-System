"""Install complaint threads and scoped notification read state."""

from pathlib import Path
from sqlite3 import complete_statement

from alembic import op

revision = "20261209_communication"
down_revision = "20261208_workflow"


def upgrade() -> None:
    """Apply the static communication schema in the startup transaction."""
    schema = Path(__file__).parents[1] / "005_communication.sql"
    connection = op.get_bind()
    statement = ""
    for line in schema.read_text(encoding="utf-8").splitlines(keepends=True):
        statement += line
        if complete_statement(statement):
            connection.exec_driver_sql(statement)
            statement = ""
    if statement.strip():
        raise ValueError("Incomplete communication schema statement.")


def downgrade() -> None:
    """Restore the old inbox schema without discarding private records."""
    connection = op.get_bind()
    if connection.exec_driver_sql("""
        SELECT EXISTS(SELECT 1 FROM complaint_message)
            OR EXISTS(
                SELECT 1 FROM notification_event WHERE audience IS NOT NULL
            )
    """).scalar_one():
        raise RuntimeError("Restore a pre-communication backup to downgrade.")
    op.drop_table("notification_admin_read")
    op.drop_table("complaint_message")
    op.rename_table("notification_event", "notification_event_previous")
    connection.exec_driver_sql("""
        CREATE TABLE notification_event (
            id TEXT PRIMARY KEY NOT NULL,
            recipient_id TEXT NOT NULL REFERENCES account(id),
            complaint_reference TEXT NOT NULL REFERENCES complaint(reference),
            event_key TEXT NOT NULL,
            kind TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            read_at INTEGER,
            UNIQUE (recipient_id, event_key)
        )
    """)
    connection.exec_driver_sql("""
        INSERT INTO notification_event
            (id, recipient_id, complaint_reference, event_key, kind,
             created_at, read_at)
        SELECT id, recipient_id, complaint_reference, event_key, kind,
               created_at, read_at
        FROM notification_event_previous ORDER BY rowid
    """)
    op.drop_table("notification_event_previous")
    connection.exec_driver_sql("""
        CREATE INDEX notification_event_inbox
        ON notification_event (recipient_id, created_at DESC, id DESC)
    """)
