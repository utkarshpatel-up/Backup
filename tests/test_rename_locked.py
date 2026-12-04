"""A session folder held open for a moment is renamed once it is let go;
one still held is reported as locked, ready for Rename now."""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "python"))

from vingest import ingest, server  # noqa: E402


def test_a_brief_lock_is_waited_out(tmp_path, monkeypatch):
    src, dst = tmp_path / "Event Dt-02-Dec-26 Clips-194", tmp_path / "Event Dt-02-Dec-26 Clips-219"
    src.mkdir()
    real, tries = Path.rename, []

    def flaky(self, target):
        tries.append(1)
        if len(tries) < 3:
            raise PermissionError(13, "Access is denied")   # Explorer still has it, twice
        return real(self, target)

    monkeypatch.setattr(Path, "rename", flaky)
    monkeypatch.setattr(ingest.time, "sleep", lambda s: None)
    ingest.rename_retrying(src, dst, wait=5)
    assert dst.is_dir() and len(tries) == 3


def test_a_folder_still_held_is_reported_for_rename_now(tmp_path, monkeypatch):
    src, dst = tmp_path / "A Clips-01", tmp_path / "A Clips-02"
    src.mkdir()
    monkeypatch.setattr(Path, "rename", lambda self, t: (_ for _ in ()).throw(PermissionError(13, "Access is denied")))
    r = server.m_rename_folder({"from_path": str(src), "to_path": str(dst), "wait": 0}, None)
    assert r == {"done": False, "locked": True, "message": "[Errno 13] Access is denied"}


def test_rename_now_finishes_the_rename(tmp_path):
    src, dst = tmp_path / "A Clips-01", tmp_path / "A Clips-02"
    src.mkdir()
    assert server.m_rename_folder({"from_path": str(src), "to_path": str(dst)}, None) == {"done": True, "path": str(dst)}
    # Pressed again (or renamed by hand meanwhile): already done, nothing to do.
    assert server.m_rename_folder({"from_path": str(src), "to_path": str(dst)}, None)["done"] is True
    with pytest.raises(ValueError):
        server.m_rename_folder({"from_path": str(dst), "to_path": str(tmp_path / "elsewhere" / "x")}, None)
