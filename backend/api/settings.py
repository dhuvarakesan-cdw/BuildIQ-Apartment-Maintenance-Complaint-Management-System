"""Configure application storage and API documentation from the environment."""

from pathlib import Path
from typing import Literal, Self

from pydantic import field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_PROJECT_ROOT = Path(__file__).resolve().parents[2]
_LOCAL_ROOT = _PROJECT_ROOT / ".local"


class Settings(BaseSettings):
    """Keep runtime files outside the backend and frontend trees."""

    model_config = SettingsConfigDict(env_prefix="APP_", frozen=True)

    database_path: Path = _LOCAL_ROOT / "db" / "maintenance.sqlite3"
    attachment_root: Path = _LOCAL_ROOT / "attachments"
    openapi_enabled: bool = False
    environment: Literal["local", "test", "staging", "production"] = "local"

    @field_validator("database_path", "attachment_root")
    @classmethod
    def resolve_storage_path(cls, path: Path) -> Path:
        """Resolve relative paths and existing symlinks."""
        return path.resolve()

    @model_validator(mode="after")
    def validate_storage(self) -> Self:
        """Reject overlapping storage, source, and frontend trees."""
        database_path = self.database_path
        attachment_root = self.attachment_root
        protected_paths = (
            (_PROJECT_ROOT / "backend").resolve(),
            (_PROJECT_ROOT / "frontend").resolve(),
        )
        if any(
            database_path.is_relative_to(path)
            or path.is_relative_to(database_path)
            or attachment_root.is_relative_to(path)
            or path.is_relative_to(attachment_root)
            for path in protected_paths
        ):
            raise ValueError("Storage cannot overlap source or web assets.")
        if (
            database_path.is_relative_to(attachment_root)
            or attachment_root.is_relative_to(database_path)
        ):
            raise ValueError("Database and attachment paths must not overlap.")
        return self
