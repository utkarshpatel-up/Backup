"""Exercise two selected volumes with synthetic data. Requires Python 3.10+."""
import hashlib
import os
import platform
import sys
import tempfile
import time
import uuid
from contextlib import ExitStack
from pathlib import Path

if __name__ == "__main__" and __package__ is None:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from vingest import recovery, server


def checksum(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.digest()


def run(paths):
    if len(paths) != 2 or any(not p.is_dir() for p in paths):
        raise ValueError("Choose two existing destination folders")
    if paths[0].stat().st_dev == paths[1].stat().st_dev:
        raise ValueError("Choose two different volumes")
    server._progress = lambda _: None
    lines = [platform.platform()]
    with ExitStack() as stack:
        local, *targets = [Path(stack.enter_context(tempfile.TemporaryDirectory(
            prefix="AVBackup-Test-", dir=root))) for root in [None, *paths]]
        source = local / "fixture.mov"
        with source.open("xb") as f:
            for _ in range(64):
                f.write(os.urandom(1024 * 1024))
        expected = checksum(source)
        for mode, label in [('size', 'Fast'), ('balanced', 'Balanced'), ('hash', 'Full')]:
            folders = [d/mode for d in targets]
            plan = recovery.capture(dict(run_id=uuid.uuid4().hex, verify=mode, targets=[
                dict(role="test", source_root=str(d.parent), session_path=str(d),
                     items=[dict(src=str(source), dst=str(d/source.name), kind="clip",
                                 size=source.stat().st_size)]) for d in folders]))
            args = dict(plan=plan, journal_dir=str(local/"journal"))
            start = time.monotonic()
            result = server.m_execute_plan(args, 1)
            elapsed = time.monotonic() - start
            if not result["completed"] or result["copied"] != 2 or len(result["manifests"]) != 2:
                raise RuntimeError(str(result["errors"]))
            if any(checksum(f) != expected for f in [source, *(d/source.name for d in folders)]):
                raise RuntimeError("Independent checksum mismatch")
            retry = server.m_execute_plan(args, 2)
            if not retry["completed"] or retry["skipped"] != 2:
                raise RuntimeError("Retry failed")
            lines.append(f"{label} PASS — two 64 MiB copies in {elapsed:.2f}s, SHA-256 and retry passed")
    return "\n".join(lines)


if __name__ == "__main__":
    if sys.argv[1:]:
        print(run(list(map(Path, sys.argv[1:]))))
    else:
        import tkinter as tk
        from tkinter import filedialog, messagebox
        root = tk.Tk()
        root.withdraw()
        chosen = []
        for number in (1, 2):
            folder = filedialog.askdirectory(title=f"Select test volume {number} of 2", mustexist=True)
            if not folder:
                sys.exit()
            chosen.append(Path(folder))
        if messagebox.askokcancel("AV Backup drive test", "Keep both drives connected. Temporary files use 192 MiB per drive and 64 MiB locally.\n" + "\n".join(map(str, chosen))):
            try:
                messagebox.showinfo("AV Backup drive test", run(chosen))
            except Exception as exc:
                messagebox.showerror("Drive test failed", str(exc))
