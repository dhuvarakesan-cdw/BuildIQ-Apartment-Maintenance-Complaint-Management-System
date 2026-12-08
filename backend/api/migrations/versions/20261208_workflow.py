"""Install or remove the maintenance workflow records."""

from pathlib import Path
from sqlite3 import complete_statement

from alembic import op

revision = "20261208_workflow"
down_revision = "20261208_attachments"


def upgrade() -> None:
    """Apply the static schema within Alembic's transaction."""
    schema = Path(__file__).parents[1] / "004_workflow.sql"
    connection = op.get_bind()
    statement = ""
    for line in schema.read_text(encoding="utf-8").splitlines(keepends=True):
        statement += line
        if complete_statement(statement):
            connection.exec_driver_sql(statement)
            statement = ""
    if statement.strip():
        raise ValueError("Incomplete workflow schema statement.")


def downgrade() -> None:
    """Require a backup restore rather than discard workflow records."""
    connection = op.get_bind()
    if connection.exec_driver_sql(
        "SELECT EXISTS(SELECT 1 FROM complaint_workflow) OR "
        "EXISTS(SELECT 1 FROM staff_profile)",
    ).scalar_one():
        raise RuntimeError("Restore a pre-workflow backup to downgrade.")
    op.drop_table("complaint_workflow_event")
    op.drop_table("complaint_resolution")
    op.drop_table("complaint_assignment")
    op.drop_table("complaint_workflow")
    op.drop_table("staff_profile")
