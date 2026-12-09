"""Track closed and open scheduled complaint occurrences in the inbox."""

from alembic import op

revision = "20261209_scheduled_complaints"
down_revision = "20261209_communication"


def upgrade() -> None:
    """Add deadline context and enforce one open occurrence per kind."""
    connection = op.get_bind()
    connection.exec_driver_sql(
        "ALTER TABLE notification_event "
        "ADD COLUMN trigger_deadline_at INTEGER",
    )
    connection.exec_driver_sql(
        "ALTER TABLE notification_event ADD COLUMN closed_at INTEGER",
    )
    connection.exec_driver_sql("""
        CREATE UNIQUE INDEX notification_event_open_schedule
        ON notification_event (complaint_reference, kind)
        WHERE trigger_deadline_at IS NOT NULL AND closed_at IS NULL
    """)


def downgrade() -> None:
    """Reject a downgrade that would erase occurrence history."""
    connection = op.get_bind()
    if connection.exec_driver_sql("""
        SELECT EXISTS(SELECT 1 FROM notification_event
                      WHERE trigger_deadline_at IS NOT NULL)
    """).scalar_one():
        raise RuntimeError("Restore a pre-scheduler backup to downgrade.")
    op.drop_index("notification_event_open_schedule")
    connection.exec_driver_sql(
        "ALTER TABLE notification_event DROP COLUMN closed_at",
    )
    connection.exec_driver_sql(
        "ALTER TABLE notification_event DROP COLUMN trigger_deadline_at",
    )
