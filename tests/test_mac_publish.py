"""Exercise the packaged Mac failure path without requiring macOS."""
import errno
from pathlib import Path
import subprocess
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from vingest import integrity


@pytest.mark.parametrize("code, message", [
    (errno.EEXIST, None),
    (-6, "signal 6"),
])
def test_helper_failure_preserves_both_files(monkeypatch, tmp_path, code, message):
    src = tmp_path / "original.mov"
    dst = tmp_path / "existing.mov"
    src.write_bytes(b"master")
    dst.write_bytes(b"other footage")
    calls = []

    def failed(args, **kwargs):
        calls.append(args)
        return subprocess.CompletedProcess(args, code, stderr=b"helper failed")

    with monkeypatch.context() as patch:
        patch.setattr(sys, "platform", "darwin")
        patch.setattr(sys, "frozen", True, raising=False)
        patch.setattr(sys, "_MEIPASS", str(tmp_path), raising=False)
        patch.setattr(subprocess, "run", failed)
        with pytest.raises(OSError) as error:
            integrity.publish(src, dst)
    assert calls == [[str(tmp_path / "av-publish"), str(src), str(dst)]]
    if message:
        assert message in str(error.value)
    else:
        assert error.value.errno == code
    assert src.read_bytes() == b"master"
    assert dst.read_bytes() == b"other footage"
