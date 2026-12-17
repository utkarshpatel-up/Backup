"""Mac exFAT returns ENOTSUP on the first master move and clip publication."""
import ctypes
import errno
import os
from pathlib import Path
import sys
from unittest.mock import Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from vingest import integrity


def mac_move(monkeypatch, src, dst, code=errno.ENOTSUP):
    libc = Mock()
    libc.renamex_np.return_value = -1
    with monkeypatch.context() as patch:
        patch.setattr(sys, "platform", "darwin")
        patch.setattr(ctypes, "CDLL", lambda *a, **kw: libc)
        patch.setattr(ctypes, "get_errno", lambda: code)
        integrity.publish(src, dst)


@pytest.mark.skipif(os.name == "nt", reason="Windows cannot replace an open file")
def test_mac_unsupported_exclusive_rename(monkeypatch, tmp_path):
    src, dst = tmp_path / "master.mov", tmp_path / "session.mov"
    src.write_bytes(b"master")
    mac_move(monkeypatch, src, dst)
    assert not src.exists() and dst.read_bytes() == b"master"
    src.write_bytes(b"new")
    with pytest.raises(FileExistsError):
        mac_move(monkeypatch, src, dst)
    assert src.read_bytes() == b"new" and dst.read_bytes() == b"master"


@pytest.mark.parametrize("code", [errno.EACCES, errno.EIO, errno.EEXIST])
def test_mac_real_errors_never_retry(monkeypatch, tmp_path, code):
    src, dst = tmp_path / "master.mov", tmp_path / "session.mov"
    src.write_bytes(b"master")
    with pytest.raises(OSError) as error:
        mac_move(monkeypatch, src, dst, code)
    assert error.value.errno == code
    assert src.read_bytes() == b"master" and not dst.exists()


@pytest.mark.skipif(os.name == "nt", reason="Windows cannot replace an open file")
@pytest.mark.parametrize("changed", [True, False])
def test_failed_move_only_cleans_own_empty_reservation(monkeypatch, tmp_path, changed):
    src, dst = tmp_path / "master.mov", tmp_path / "session.mov"
    src.write_bytes(b"master")

    def fail(a, b):
        if changed:
            dst.unlink()
            dst.write_bytes(b"other")
        raise OSError("disk error")

    monkeypatch.setattr(os, "replace", fail)
    with pytest.raises(OSError, match="disk error"):
        mac_move(monkeypatch, src, dst)
    assert src.read_bytes() == b"master"
    assert dst.read_bytes() == b"other" if changed else not dst.exists()
