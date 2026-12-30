"""Per-subscription rules, with write-only request credentials."""

from typing import Self, cast

import httpx
import soupsieve
from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator

from glean_rss.article_request import http_origin, validate_request_headers


class ArticleFetchOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    force_fulltext: bool = False
    css_selector: str | None = Field(default=None, max_length=512)
    request_origin: str | None = Field(default=None, max_length=2048)

    @model_validator(mode="before")
    @classmethod
    def drop_legacy_headless(cls, data: object) -> object:
        # Ignore legacy `headless` saved in older DB rows or sent by older clients.
        if isinstance(data, dict) and "headless" in data:
            raw = cast(dict[object, object], data)
            return {key: value for key, value in raw.items() if key != "headless"}
        return data

    @field_validator("css_selector")
    @classmethod
    def validate_selector(cls, value: str | None) -> str | None:
        if value is None or not (selector := value.strip()):
            return None
        try:
            soupsieve.compile(selector)
        except soupsieve.SelectorSyntaxError:
            raise ValueError("Invalid CSS selector") from None
        return selector

    @field_validator("request_origin")
    @classmethod
    def validate_origin(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        try:
            url = httpx.URL(value.strip())
        except httpx.InvalidURL:
            raise ValueError("Invalid request origin") from None
        if (
            url.scheme not in {"http", "https"}
            or not url.host
            or url.userinfo
            or url.path != "/"
            or url.query
            or url.fragment
        ):
            raise ValueError("Request origin must be an HTTP(S) origin without a path")
        return http_origin(url)


class ArticleFetchRuleUpdate(ArticleFetchOptions):
    # Omitted secrets keep their current values. Explicit null clears them.
    headers: dict[str, SecretStr] | None = None
    cookie: SecretStr | None = None

    @model_validator(mode="after")
    def validate_credentials(self) -> Self:
        headers = {name: secret.get_secret_value() for name, secret in (self.headers or {}).items()}
        cookie = self.cookie.get_secret_value() if self.cookie is not None else None
        validate_request_headers(headers, cookie)
        if (headers or cookie) and self.request_origin is None:
            raise ValueError("Set a request origin before saving a Cookie or custom headers")
        return self


class ArticleFetchRuleResponse(ArticleFetchOptions):
    has_headers: bool = False
    has_cookie: bool = False
