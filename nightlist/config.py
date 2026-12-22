"""Typed settings loaded from the environment and an optional ``.env`` file.

CLI: ``python -m nightlist.config [--env-file PATH] [--no-validate]`` prints the settings as
JSON with secrets redacted. Missing required values print a JSON error and exit with status 2.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import dataclass, field, fields
from datetime import time
from pathlib import Path
from typing import Any, Mapping, Sequence

from nightlist.pathguard import PathEscapesBase, resolve_within

SECRET_FIELDS = frozenset(
    {"gemini_api_key", "telegram_bot_token", "sonar_token", "tirion_vortex_token", "github_token"}
)

# Keys that must be set for the night crew to run at all. Vortex keys stay optional because
# headless Tirion runs go without Vortex.
REQUIRED_KEYS = (
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_ALLOWED_USER_ID",
    "SONAR_TOKEN",
    "SONAR_ORGANIZATION",
    "GITHUB_TOKEN",
)


class ConfigError(ValueError):
    """Raised when settings are missing or malformed. ``problems`` lists every issue found."""

    def __init__(self, problems: Sequence[str]):
        self.problems = list(problems)
        super().__init__("invalid configuration: " + "; ".join(self.problems))


def parse_dotenv(text: str) -> dict[str, str]:
    """Parse ``KEY=value`` lines. Supports comments, ``export`` and single/double quotes."""
    values: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        key, sep, value = line.partition("=")
        key = key.strip()
        if not sep or not key:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        else:
            value = value.split(" #", 1)[0].rstrip()
        values[key] = value
    return values


def _parse_time(name: str, value: str) -> time:
    try:
        hours, minutes = value.split(":")
        return time(int(hours), int(minutes))
    except ValueError:
        raise ValueError(f"{name} must look like HH:MM, got {value!r}") from None


@dataclass(frozen=True)
class Settings:
    telegram_bot_token: str = field(default="", repr=False)
    telegram_allowed_user_id: int = 0
    sonar_token: str = field(default="", repr=False)
    sonar_organization: str = ""
    github_token: str = field(default="", repr=False)
    omega_model: str = "google:gemini-3.5-flash"
    gemini_api_key: str = field(default="", repr=False)
    tirion_vortex_token: str = field(default="", repr=False)
    tirion_vortex_cloud: str = "eu"
    tirion_vortex_organization: str = ""
    tirion_vortex_project: str = ""
    night_start: time = time(22, 0)
    night_stop_new_work: time = time(6, 0)
    max_parallel_builders: int = 2
    tirion_task_timeout_seconds: int = 1200
    night_budget_usd: float = 10.0
    runs_dir: Path = Path("runs")
    data_dir: Path = Path("data")

    def to_dict(self, redact: bool = True) -> dict[str, Any]:
        """JSON-friendly view. Secrets become ``"***"`` (or ``""`` when unset) unless redact=False."""
        out: dict[str, Any] = {}
        for f in fields(self):
            value = getattr(self, f.name)
            if f.name in SECRET_FIELDS and redact:
                value = "***" if value else ""
            elif isinstance(value, time):
                value = value.strftime("%H:%M")
            elif isinstance(value, Path):
                value = str(value)
            out[f.name] = value
        return out


def load_settings(
    env_file: str | os.PathLike[str] | None = ".env",
    environ: Mapping[str, str] | None = None,
    *,
    required: Sequence[str] = REQUIRED_KEYS,
    allowed_base: str | os.PathLike[str] | None = None,
) -> Settings:
    """Build Settings from ``env_file`` (if it exists) overlaid by ``environ`` (default os.environ).

    Real environment variables win over the file. Raises ConfigError listing every missing
    required key and every malformed value at once.

    ``allowed_base`` (Python callers and tests only, never the command line) overrides the
    default base folder -- the current working directory -- that ``env_file`` must resolve inside.
    """
    values: dict[str, str] = {}
    if env_file is not None and Path(env_file).is_file():
        try:
            resolved_env_file = resolve_within(Path(env_file), allowed_base)
        except PathEscapesBase as exc:
            raise ConfigError([str(exc)]) from exc
        values.update(parse_dotenv(resolved_env_file.read_text(encoding="utf-8")))
    source = os.environ if environ is None else environ
    values.update({k: v for k, v in source.items() if v != "" or k not in values})

    problems = [f"missing required value {key}" for key in required if not values.get(key, "").strip()]

    def get(key: str, default: str) -> str:
        return values.get(key, "").strip() or default

    def convert(key: str, default: Any, parser: Any) -> Any:
        raw = values.get(key, "").strip()
        if not raw:
            return default
        try:
            return parser(raw)
        except ValueError as exc:
            problems.append(f"{key}: {exc}")
            return default

    def positive_int(raw: str) -> int:
        number = int(raw)
        if number < 1:
            raise ValueError(f"must be at least 1, got {raw}")
        return number

    defaults = Settings()
    settings = Settings(
        telegram_bot_token=get("TELEGRAM_BOT_TOKEN", ""),
        telegram_allowed_user_id=convert("TELEGRAM_ALLOWED_USER_ID", 0, int),
        sonar_token=get("SONAR_TOKEN", ""),
        sonar_organization=get("SONAR_ORGANIZATION", ""),
        github_token=get("GITHUB_TOKEN", ""),
        omega_model=get("OMEGA_MODEL", defaults.omega_model),
        gemini_api_key=get("GEMINI_API_KEY", ""),
        tirion_vortex_token=get("TIRION_VORTEX_TOKEN", ""),
        tirion_vortex_cloud=get("TIRION_VORTEX_CLOUD", defaults.tirion_vortex_cloud),
        tirion_vortex_organization=get("TIRION_VORTEX_ORGANIZATION", ""),
        tirion_vortex_project=get("TIRION_VORTEX_PROJECT", ""),
        night_start=convert("NIGHT_START", defaults.night_start, lambda v: _parse_time("NIGHT_START", v)),
        night_stop_new_work=convert(
            "NIGHT_STOP_NEW_WORK",
            defaults.night_stop_new_work,
            lambda v: _parse_time("NIGHT_STOP_NEW_WORK", v),
        ),
        max_parallel_builders=convert("MAX_PARALLEL_BUILDERS", defaults.max_parallel_builders, positive_int),
        tirion_task_timeout_seconds=convert(
            "TIRION_TASK_TIMEOUT_SECONDS", defaults.tirion_task_timeout_seconds, positive_int
        ),
        night_budget_usd=convert("NIGHT_BUDGET_USD", defaults.night_budget_usd, float),
        runs_dir=Path(get("RUNS_DIR", str(defaults.runs_dir))),
        data_dir=Path(get("DATA_DIR", str(defaults.data_dir))),
    )
    if problems:
        raise ConfigError(problems)
    return settings


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nightlist.config", description="Print settings as JSON.")
    parser.add_argument("--env-file", default=".env")
    parser.add_argument(
        "--no-validate", action="store_true", help="do not require the secrets (useful for a dry look)"
    )
    args = parser.parse_args(argv)
    try:
        settings = load_settings(args.env_file, required=() if args.no_validate else REQUIRED_KEYS)
    except ConfigError as exc:
        print(json.dumps({"ok": False, "error": "config", "problems": exc.problems}))
        return 2
    print(json.dumps({"ok": True, "settings": settings.to_dict()}))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
