"""Copy integrity and exclusive publication of completed files."""
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import sys
import tempfile
import shutil

from pathlib import Path
from .hashing import _new, file_digest, quick_digest, CHUNK


def temp_prefix(plan):
    return f".av-{plan['run_id'][:12]}-" if plan.get("run_id") else ".av-"


class Cancelled(Exception):
    pass


def identity(path):
    st = path.stat()
    # Strings survive the Electron JSON round trip without losing precision.
    return [str(st.st_dev), str(st.st_ino), str(st.st_size), str(st.st_mtime_ns)]


def digest(path, cancelled):
    result = file_digest(path, should_cancel=cancelled)
    if not result:
        raise Cancelled()
    return result


def identical(src, dst, cancelled):
    if dst.is_symlink() or not dst.is_file():
        return False
    if src.samefile(dst):
        return True
    return (src.stat().st_size == dst.stat().st_size and
            quick_digest(src) == quick_digest(dst) and
            digest(src, cancelled) == digest(dst, cancelled))


def require_destination(target, path=None):
    """A disconnected volume may leave a writable directory at the same path."""
    root = Path(path or target.get("staging_path") or target["session_path"])
    if target.get("folder_id") and identity(root)[:2] != target["folder_id"]:
        raise OSError(f"Destination changed. Reconnect the original drive: {root}")


def publish(src, dst):
    """Atomic no-replace on Windows and macOS, including exFAT."""
    if os.name == "nt":
        os.rename(src, dst)
    elif sys.platform == "darwin" and getattr(sys, "frozen", False):
        # Run one exclusive move. A loader or native failure must never stop
        # the worker or trigger a second, potentially destructive rename.
        import subprocess
        helper = Path(sys._MEIPASS) / "av-publish"
        result = subprocess.run([str(helper), str(src), str(dst)], stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        if result.returncode < 0:
            detail = result.stderr.decode(errors="replace").strip()[-500:]
            raise OSError(f"Exclusive move stopped (signal {-result.returncode}) {detail}: {dst}")
        if result.returncode:
            raise OSError(result.returncode, os.strerror(result.returncode), str(dst))
    elif sys.platform in ("darwin", "linux"):
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        if sys.platform == "darwin":
            libc.renamex_np.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
            rc = libc.renamex_np(os.fsencode(src), os.fsencode(dst), 4)  # RENAME_EXCL
        else:
            # exFAT cannot use hard links. AT_FDCWD and RENAME_NOREPLACE.
            rc = libc.renameat2(-100, os.fsencode(src), -100, os.fsencode(dst), 1)
        if rc:
            err = ctypes.get_errno()
            raise OSError(err, os.strerror(err), str(dst))
    else:
        os.link(src, dst)
        src.unlink()


class Copier:
    """Reuse source digests across destinations within one approved run."""
    def __init__(self, mode, prefix=".av-"):
        self.mode = mode
        self.prefix = prefix
        self.hashes = {}
        self.last_digest = None

    def copy(self, src, dst, on_chunk, cancelled, second=None, on_verify=None):
        """Fan out a single stream to at most two volumes with bounded memory."""
        before = identity(src)
        key = (src, *before)
        hasher = _new() if self.mode == "hash" and key not in self.hashes else None
        destinations = [dst, second] if second else [dst]
        with ExitStack() as stack:
            reader = stack.enter_context(src.open("rb"))
            writers, temps = [], []
            for dest in destinations:
                writer = tempfile.NamedTemporaryFile(
                    dir=dest.parent, prefix=self.prefix, suffix=".vingest-part", delete=False)
                tmp = Path(writer.name)
                stack.callback(tmp.unlink, missing_ok=True)
                stack.enter_context(writer)
                writers.append(writer)
                temps.append(tmp)
            pool = stack.enter_context(ThreadPoolExecutor(max_workers=1)) if second else None

            def both(action, entries):
                pending = pool.submit(action, entries[1]) if pool else None
                action(entries[0])
                if pending:
                    pending.result()

            while True:
                if cancelled():
                    raise Cancelled()
                buf = reader.read(CHUNK)
                if not buf:
                    break
                both(lambda f: f.write(buf), writers)
                if hasher:
                    hasher.update(buf)
                on_chunk(len(buf) * len(writers))

            def flush(f):
                f.flush()
                os.fsync(f.fileno())
                f.close()

            both(flush, writers)
            if on_verify:
                on_verify()
            if hasher:
                self.hashes[key] = hasher.hexdigest()
            sample = quick_digest(src) if self.mode == "balanced" else None

            self.last_digest = sample or self.hashes.get(key)

            def verify(tmp):
                if tmp.stat().st_size != int(before[2]):
                    raise OSError("Copy size differs")
                if self.mode == "hash" and self.hashes[key] != digest(tmp, cancelled):
                    raise OSError("Checksum mismatch")
                if sample and sample != quick_digest(tmp):
                    raise OSError("Sample checksum mismatch")

            both(verify, temps)
            if cancelled():
                raise Cancelled()
            if identity(src) != before:
                raise OSError("Source changed during copying")
            for tmp, dest in zip(temps, destinations):
                shutil.copystat(src, tmp)
                publish(tmp, dest)
            return int(before[2]) * len(writers)
