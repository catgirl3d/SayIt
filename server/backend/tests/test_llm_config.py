"""LLM config: an empty desktop/web_demo provider means AI is off and stays off."""
from __future__ import annotations

from pathlib import Path

import pytest

from backend.app.config import load_config

ENV_KEYS = (
    "SAYIT_LLM_PROVIDER",
    "SAYIT_WEB_DEMO_LLM_PROVIDER",
    "SAYIT_OPENAI_API_KEY",
    "SAYIT_WEB_DEMO_OPENAI_API_KEY",
    "SAYIT_AZURE_API_KEY",
    "SAYIT_AZURE_ENDPOINT",
    "SAYIT_GROQ_API_KEY",
    "SAYIT_WEB_DEMO_GROQ_API_KEY",
)

NEW_FORMAT = """
llm:
  desktop: {desktop}
  web_demo: {web_demo}
  providers:
    openai:
      base_url: "https://api.openai.com"
      model: "gpt-4o-mini"
"""

LEGACY_DISABLED = """
llm:
  enabled: false
  provider: "azure"
"""


def _load(tmp_path: Path, body: str):
    config_path = tmp_path / "config.yaml"
    config_path.write_text(body, encoding="utf-8")
    return load_config(config_path=str(config_path), env_path=str(tmp_path / "missing.env"))


def _clear_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in ENV_KEYS:
        monkeypatch.delenv(key, raising=False)


def test_empty_desktop_disables_llm_even_with_an_api_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_env(monkeypatch)
    monkeypatch.setenv("SAYIT_OPENAI_API_KEY", "sk-test")
    cfg = _load(tmp_path, NEW_FORMAT.format(desktop='""', web_demo='""'))
    assert cfg.llm.enabled is False
    assert cfg.web_demo.llm.enabled is False


def test_named_desktop_provider_is_used(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_env(monkeypatch)
    monkeypatch.setenv("SAYIT_OPENAI_API_KEY", "sk-test")
    cfg = _load(tmp_path, NEW_FORMAT.format(desktop='"openai"', web_demo='""'))
    assert cfg.llm.enabled is True
    assert cfg.llm.provider == "openai"


def test_empty_desktop_keeps_named_web_demo_with_its_inherited_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_env(monkeypatch)
    monkeypatch.setenv("SAYIT_OPENAI_API_KEY", "sk-test")
    cfg = _load(tmp_path, NEW_FORMAT.format(desktop='""', web_demo='"openai"'))
    assert cfg.llm.enabled is False
    assert cfg.web_demo.llm.enabled is True
    assert cfg.web_demo.llm.provider == "openai"
    assert cfg.web_demo.llm.openai_api_key == "sk-test"


def test_provider_env_override_enables_only_the_empty_desktop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_env(monkeypatch)
    monkeypatch.setenv("SAYIT_OPENAI_API_KEY", "sk-test")
    monkeypatch.setenv("SAYIT_LLM_PROVIDER", "openai")
    cfg = _load(tmp_path, NEW_FORMAT.format(desktop='""', web_demo='""'))
    assert cfg.llm.enabled is True
    assert cfg.llm.provider == "openai"
    assert cfg.web_demo.llm.enabled is False


def test_legacy_disabled_profile_is_not_enabled_by_an_api_key(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_env(monkeypatch)
    monkeypatch.setenv("SAYIT_OPENAI_API_KEY", "sk-test")
    cfg = _load(tmp_path, LEGACY_DISABLED)
    assert cfg.llm.enabled is False


def test_legacy_disabled_profile_is_not_enabled_by_a_provider_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_env(monkeypatch)
    monkeypatch.setenv("SAYIT_OPENAI_API_KEY", "sk-test")
    monkeypatch.setenv("SAYIT_LLM_PROVIDER", "openai")
    cfg = _load(tmp_path, LEGACY_DISABLED)
    assert cfg.llm.enabled is False
