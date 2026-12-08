"""Submit only account email metadata to the configurable HTTPS relay."""

import logging
from asyncio import timeout
from typing import Literal

import httpx
from pydantic import AnyHttpUrl, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

Template = Literal["activation", "password_reset"]
RELAY_TIMEOUT_SECONDS = 3.0
_LOGGER = logging.getLogger("maintenance.identity")


class RelaySettings(BaseSettings):
    """Read relay credentials from private deployment configuration."""

    model_config = SettingsConfigDict(
        env_prefix="APP_EMAIL_RELAY_", hide_input_in_errors=True,
    )

    url: AnyHttpUrl | None = None
    token: SecretStr | None = None

    @field_validator("url")
    @classmethod
    def require_https(cls, value: AnyHttpUrl | None) -> AnyHttpUrl | None:
        """Require HTTPS without embedded credentials or URL secrets."""
        if value is not None and (
            value.scheme != "https" or value.username or value.password
            or value.query is not None or value.fragment is not None
        ):
            raise ValueError("Configure a plain HTTPS relay endpoint.")
        return value


class EmailRelay:
    """Implement the account email handoff without exposing relay output."""

    def __init__(self, settings: RelaySettings) -> None:
        self._settings = settings

    async def submit(
        self, recipient: str, template: Template, link: str,
    ) -> bool:
        """Return relay acceptance, not a delivery confirmation."""
        settings = self._settings
        if settings.url and settings.token:
            try:
                async with timeout(RELAY_TIMEOUT_SECONDS), httpx.AsyncClient(
                    timeout=RELAY_TIMEOUT_SECONDS, follow_redirects=False,
                    trust_env=False,
                ) as client, client.stream(
                    "POST", str(settings.url),
                    headers={
                        "Authorization": "Bearer "
                        + settings.token.get_secret_value(),
                    },
                    json={
                        "recipient": recipient,
                        "template": template,
                        "link": link,
                    },
                ) as response:
                    if response.is_success:
                        return True
            except (TimeoutError, httpx.HTTPError, ValueError):
                pass
        _LOGGER.warning("Account email relay did not accept the submission.")
        return False
