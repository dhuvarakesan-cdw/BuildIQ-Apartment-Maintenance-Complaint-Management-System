"""Install and remove the transactional complaint intake schema."""

from pathlib import Path
from sqlite3 import complete_statement

from alembic import op

revision = "20261208_complaint_intake"
down_revision = "20261208_identity_property"


def upgrade() -> None:
    """Apply the static schema inside the migration transaction."""
    schema = Path(__file__).parents[1] / "002_complaint_intake.sql"
    connection = op.get_bind()
    statement = ""
    for line in schema.read_text(encoding="utf-8").splitlines(keepends=True):
        statement += line
        if complete_statement(statement):
            connection.exec_driver_sql(statement)
            statement = ""
    if statement.strip():
        raise ValueError("Incomplete complaint intake schema statement.")


def downgrade() -> None:
    """Remove the intake tables without touching identity records."""
    op.drop_table("notification_event")
    op.drop_table("complaint_retry")
    op.drop_table("complaint_history")
    op.drop_table("complaint")
    op.drop_table("maintenance_priority")
    op.drop_table("maintenance_category")
