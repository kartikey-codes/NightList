import pytest

from nightlist.pathguard import PathEscapesBase, resolve_within


def test_resolve_within_accepts_path_inside_base(tmp_path):
    base = tmp_path / "base"
    base.mkdir()
    target = base / "f.yaml"
    target.write_text("x")
    assert resolve_within(target, base) == target.resolve()


def test_resolve_within_accepts_relative_path_inside_base(tmp_path, monkeypatch):
    base = tmp_path / "base"
    base.mkdir()
    (base / "f.yaml").write_text("x")
    monkeypatch.chdir(base)
    assert resolve_within("f.yaml", base) == (base / "f.yaml").resolve()


def test_resolve_within_rejects_relative_escape(tmp_path):
    base = tmp_path / "base"
    base.mkdir()
    with pytest.raises(PathEscapesBase):
        resolve_within("../outside/f.yaml", base)


def test_resolve_within_rejects_absolute_outside(tmp_path):
    base = tmp_path / "base"
    base.mkdir()
    outside = tmp_path / "outside" / "f.yaml"
    outside.parent.mkdir()
    outside.write_text("x")
    with pytest.raises(PathEscapesBase):
        resolve_within(outside, base)


def test_resolve_within_rejects_symlink_escape(tmp_path):
    base = tmp_path / "base"
    base.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    target = outside / "f.yaml"
    target.write_text("x")
    link = base / "link.yaml"
    link.symlink_to(target)
    with pytest.raises(PathEscapesBase):
        resolve_within(link, base)


def test_resolve_within_defaults_to_cwd(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    target = tmp_path / "f.yaml"
    target.write_text("x")
    assert resolve_within(target) == target.resolve()
    with pytest.raises(PathEscapesBase):
        resolve_within(tmp_path.parent / "f.yaml")
