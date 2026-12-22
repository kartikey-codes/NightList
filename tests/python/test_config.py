import json
from datetime import time

import pytest

from nightlist import config
from nightlist.config import ConfigError, load_settings, parse_dotenv

REQUIRED = {
    "TELEGRAM_BOT_TOKEN": "tok",
    "TELEGRAM_ALLOWED_USER_ID": "42",
    "SONAR_TOKEN": "sq",
    "SONAR_ORGANIZATION": "org",
    "GITHUB_TOKEN": "gh",
}


def test_parse_dotenv_handles_comments_quotes_export():
    text = "# c\n\nA=1\nexport B = two # note\nC='x y'\nD=\"q\"\nbad line\n=novalue\nE=\n"
    assert parse_dotenv(text) == {"A": "1", "B": "two", "C": "x y", "D": "q", "E": ""}


def test_load_settings_defaults_and_types():
    s = load_settings(None, REQUIRED)
    assert s.telegram_allowed_user_id == 42
    assert s.night_start == time(22, 0)
    assert s.night_stop_new_work == time(6, 0)
    assert s.max_parallel_builders == 2
    assert s.night_budget_usd == 10.0
    assert str(s.runs_dir) == "runs"


def test_missing_required_lists_all():
    with pytest.raises(ConfigError) as err:
        load_settings(None, {"GITHUB_TOKEN": "x"})
    assert len(err.value.problems) == 4
    assert "TELEGRAM_BOT_TOKEN" in str(err.value)


def test_malformed_values_reported():
    env = {**REQUIRED, "NIGHT_START": "late", "MAX_PARALLEL_BUILDERS": "0", "NIGHT_BUDGET_USD": "x",
           "TELEGRAM_ALLOWED_USER_ID": "abc"}
    with pytest.raises(ConfigError) as err:
        load_settings(None, env)
    text = " ".join(err.value.problems)
    assert "NIGHT_START" in text and "MAX_PARALLEL_BUILDERS" in text
    assert "NIGHT_BUDGET_USD" in text and "TELEGRAM_ALLOWED_USER_ID" in text


def test_env_file_and_environment_precedence(tmp_path):
    f = tmp_path / ".env"
    f.write_text("\n".join(f"{k}=file" for k in REQUIRED) + "\nTELEGRAM_ALLOWED_USER_ID=7\nOMEGA_MODEL=m\n")
    s = load_settings(f, {"SONAR_TOKEN": "env", "OMEGA_MODEL": ""}, allowed_base=tmp_path)
    assert s.sonar_token == "env"
    assert s.telegram_bot_token == "file"
    assert s.telegram_allowed_user_id == 7
    assert s.omega_model == "m"


def test_value_time_bad_format_in_parse():
    with pytest.raises(ValueError):
        config._parse_time("X", "25:99")


def test_real_environ_used_by_default(monkeypatch):
    for key, value in REQUIRED.items():
        monkeypatch.setenv(key, value)
    assert load_settings(None).sonar_organization == "org"


def test_missing_env_file_is_fine():
    assert load_settings("/nonexistent/.env", REQUIRED).github_token == "gh"


def test_load_settings_rejects_escaping_env_file(tmp_path, monkeypatch):
    outside = tmp_path / "outside"
    outside.mkdir()
    base = tmp_path / "base"
    base.mkdir()
    target = outside / ".env"
    target.write_text("\n".join(f"{k}=file" for k in REQUIRED))

    with pytest.raises(ConfigError):
        load_settings(target, REQUIRED, allowed_base=base)

    link = base / "escape_link.env"
    link.symlink_to(target)
    with pytest.raises(ConfigError):
        load_settings(link, REQUIRED, allowed_base=base)

    good = base / ".env"
    good.write_text("\n".join(f"{k}=file" for k in REQUIRED))
    s = load_settings(good, REQUIRED, allowed_base=base)
    assert s.telegram_bot_token == "tok"


def test_to_dict_redacts_secrets():
    secret = "s3cr3t-" + "value"
    s = load_settings(None, {**REQUIRED, "GITHUB_TOKEN": secret})
    out = s.to_dict()
    assert out["github_token"] == "***" and out["gemini_api_key"] == ""
    assert out["night_start"] == "22:00"
    assert s.to_dict(redact=False)["github_token"] == secret
    assert secret not in repr(s)
    json.dumps(out)


def test_cli_ok_and_errors(tmp_path, capsys, monkeypatch):
    for key in REQUIRED:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.chdir(tmp_path)
    env = tmp_path / ".env"
    assert config.main(["--env-file", ".env"]) == 2
    assert json.loads(capsys.readouterr().out)["ok"] is False
    assert config.main(["--env-file", ".env", "--no-validate"]) == 0
    assert json.loads(capsys.readouterr().out)["ok"] is True
    env.write_text("\n".join(f"{k}={v}" for k, v in REQUIRED.items()))
    assert config.main(["--env-file", ".env"]) == 0
    assert json.loads(capsys.readouterr().out)["settings"]["telegram_bot_token"] == "***"
