"""Define common request schema constraints for API domains."""

from typing import Annotated

from pydantic import BaseModel, ConfigDict, StringConstraints

Name = Annotated[str, StringConstraints(
    strip_whitespace=True, min_length=1, max_length=150,
)]
Identifier = Annotated[str, StringConstraints(min_length=1, max_length=64)]


class Command(BaseModel):
    """Reject unexpected inputs on commands."""

    model_config = ConfigDict(extra="forbid")
