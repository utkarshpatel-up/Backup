"""The engine reads a clip's details once while it runs, not on every plan."""

import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "python"))

from vingest import probe  # noqa: E402
from vingest.probe import MediaInfo  # noqa: E402


def test_a_clip_is_read_once_until_it_changes(tmp_path, monkeypatch):
    calls = []

    def fake(p, st, timeout):
        calls.append(p.name)
        return MediaInfo(path=str(p), name=p.name, size=st.st_size, mtime=st.st_mtime, duration=12.5)

    monkeypatch.setattr(probe, "_probe_file", fake)
    probe._PROBE_CACHE.clear()
    f = tmp_path / "DSC_6140.MOV"
    f.write_bytes(b"x" * 10)
    a = probe.probe(f)
    b = probe.probe(f)                      # import, then the plan: one read
    assert calls == ["DSC_6140.MOV"] and a.duration == b.duration == 12.5
    b.duration = 99                         # a caller changing its copy changes nothing kept
    assert probe.probe(f).duration == 12.5 and len(calls) == 1
    f.write_bytes(b"y" * 20)                # replaced on the card: read again
    os.utime(f, (5000, 5000))
    probe.probe(f)
    assert len(calls) == 2


def test_a_failed_read_is_tried_again(tmp_path, monkeypatch):
    calls = []

    def fake(p, st, timeout):
        calls.append(1)
        return MediaInfo(path=str(p), name=p.name, size=st.st_size, mtime=st.st_mtime, error="ffprobe timed out")

    monkeypatch.setattr(probe, "_probe_file", fake)
    probe._PROBE_CACHE.clear()
    f = tmp_path / "a.MOV"
    f.write_bytes(b"x")
    probe.probe(f)
    probe.probe(f)
    assert len(calls) == 2


def test_a_ping_does_not_forget_what_was_read(tmp_path, monkeypatch):
    monkeypatch.setattr(probe, "_probe_file", lambda p, st, t: MediaInfo(path=str(p), name=p.name, size=st.st_size, mtime=st.st_mtime))
    probe._PROBE_CACHE.clear()
    f = tmp_path / "a.MOV"
    f.write_bytes(b"x")
    probe.probe(f)
    probe.configure()                       # what every engine ping does
    assert probe._PROBE_CACHE, "kept while ffprobe stays the same"
