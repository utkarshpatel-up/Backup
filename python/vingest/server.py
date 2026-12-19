"""JSON-lines RPC over stdio. One request per line in, one response per line out.

Request:   {"id": 7, "method": "build_plan", "params": {...}}
Response:  {"id": 7, "ok": true, "result": {...}}
Progress:  {"event": "progress", "id": 7, "data": {...}}

Long-running methods run on a worker thread so the loop can still accept a
`cancel` for the job that is in flight.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import traceback
from pathlib import Path

from . import (__version__, compare, edit_copy, ingest, master_sheet, naming,
               organize, probe, report, sources, structure, verify_csv)
from . import recovery
from .integrity import require_destination
from .hashing import algorithm

_LOCK = threading.Lock()
_CANCELLED: set[int] = set()


def _send(payload: dict) -> None:
    with _LOCK:
        sys.stdout.write(json.dumps(payload, default=str) + "\n")
        sys.stdout.flush()


def _progress(req_id):
    def emit(data: dict):
        _send({"event": "progress", "id": req_id, "data": data})
    return emit


def _cancelled(req_id):
    return lambda: req_id in _CANCELLED


# ------------------------------------------------------------------ methods

def m_ping(_p, _id):
    tools = probe.configure()
    return {"version": __version__, "python": sys.version.split()[0],
            "digest": algorithm(), **tools,
            "ready": bool(tools.get("ffprobe"))}


def m_selftest(_p, _id):
    """Actually run the ffprobe/ffmpeg this engine will use — the release build
    calls this so a binary that is present but cannot execute fails the build."""
    tools = probe.configure()
    results = {}
    for tool in ("ffprobe", "ffmpeg"):
        path = tools.get(tool)
        if not path:
            results[tool] = {"ok": False, "error": "not found"}
            continue
        try:
            res = subprocess.run([path, "-version"], capture_output=True,
                                 text=True, timeout=30)
            first = (res.stdout or res.stderr or "").strip().splitlines()[:1]
            results[tool] = {"ok": res.returncode == 0, "path": path,
                             "version": first[0] if first else "",
                             "error": "" if res.returncode == 0
                             else (res.stderr or "").strip()[-300:]}
        except (OSError, subprocess.TimeoutExpired) as exc:
            results[tool] = {"ok": False, "path": path, "error": str(exc)}
    return {"ok": all(r["ok"] for r in results.values()), **results}


def m_configure(p, _id):
    return probe.configure(p.get("ffprobe"), p.get("ffmpeg"))


def m_list_volumes(_p, _id):
    return {"volumes": sources.list_volumes()}


def m_find_camera_cards(p, _id):
    """Locate mounted camera cards (Canon XF and friends) and their clips."""
    return sources.find_camera_cards(p.get("layouts"))


def m_inspect_zip(p, _id):
    return sources.inspect_zip(p["path"])


def m_extract_zip(p, req_id):
    path = sources.extract_zip(p["path"], p.get("dest"), _progress(req_id))
    return {"path": path}


def m_cleanup_zip(p, _id):
    return {"removed": sources.cleanup_zip(p["path"])}


def m_classify(p, req_id):
    emit = _progress(req_id)
    reports = []
    roots = p.get("roots", [])
    for n, root in enumerate(roots, 1):
        emit({"stage": "classify", "done": n - 1, "total": len(roots), "root": root})
        reports.append(probe.classify_source(root, p.get("sample_size", 12)))
    emit({"stage": "classify", "done": len(roots), "total": len(roots)})
    return {"reports": [r.to_dict() for r in reports],
            "assignment": probe.assign_roles(reports)}


def _detected_payload(detected):
    """Add GUI conveniences to one structure-detection result."""
    d = detected.to_dict()
    master = structure.pick_master(d)
    d["suggested_master"] = master
    d["rename"] = structure.planned_rename(
        d, master.get("duration") if master else None)
    d["unfiled"] = structure.unfiled_clips(d, master.get("path") if master else None)
    return d


def m_detect_structure(p, _id):
    """Find one session folder a source carries, and what it needs."""
    return _detected_payload(structure.detect(
        p["root"], preferred_session=p.get("session_path")))


def m_find_unnumbered_sessions(p, _id):
    """Earlier session folders that need the "01 " the zip now numbers them with."""
    return {"renames": structure.find_unnumbered_sessions(
        p.get("job_dirs", []), p.get("sessions", []))}


def m_apply_session_numbers(p, _id):
    return structure.apply_session_numbers(p.get("renames", []))


def m_detect_structures(p, _id):
    """Return every selectable session in an imported structure."""
    sessions = [_detected_payload(d) for d in structure.detect_all(p["root"])]
    return {"root": p["root"], "count": len(sessions), "sessions": sessions}


def m_scan(p, req_id):
    """Probe every video under a root — the file list the GUI assigns to cams.

    `max_depth` bounds how deep the walk goes: 0 is the drive root only (the
    quick scan that just needs to find the program master), while a larger value
    is the detailed whole-drive scan for footage nested inside card folders.
    """
    emit = _progress(req_id)
    paths = probe.scan_videos(p["root"], p.get("max_depth", 8))
    out = []
    warning = None
    for n, path in enumerate(paths, 1):
        if req_id in _CANCELLED:
            return {"cancelled": True, "files": out}
        emit({"stage": "scan", "done": n, "total": len(paths), "name": path.name})
        try:
            info = probe.probe(path)
        except RuntimeError as exc:
            # ffprobe is missing or cannot run here. List the file without
            # duration/codec rather than stall or fail the whole scan.
            warning = warning or str(exc)
            info = probe.light_info(path)
        out.append(info.to_dict())
    out.sort(key=lambda f: (f.get("mtime") or 0))
    return {"root": p["root"], "files": out, "count": len(out), "warning": warning,
            "by_date": ingest.group_by_date(out, p.get("session_date")),
            "suggestion": ingest.suggest_cam_groups(out)}


def m_add_files(p, req_id):
    """Probe an explicit list of files or folders the operator picked by hand.

    Used when the structure came from a zip that carries no footage: the clips
    are chosen off the source drive instead.
    """
    emit = _progress(req_id)
    from pathlib import Path as _P

    paths: list = []
    rejected: list[str] = []
    for raw in p.get("paths", []):
        item = _P(raw)
        if probe.is_junk(item):
            rejected.append(str(item))
            continue
        if item.is_dir():
            # A folder is swept for video AND audio clips (a TASCAM's .wav, a
            # drone's .mov), skipping sidecars like .srt / .lrf and junk.
            paths.extend(probe.scan_media(item))
        elif item.is_file():
            # A file the operator picked by hand is taken as-is — video, audio,
            # or an image / text guideline file they want filed alongside.
            paths.append(item)

    seen, unique = set(), []
    for item in paths:
        key = str(item)
        if key not in seen:
            seen.add(key)
            unique.append(item)

    out = []
    warning = None
    for n, item in enumerate(unique, 1):
        if req_id in _CANCELLED:
            return {"cancelled": True, "files": out}
        emit({"stage": "scan", "done": n, "total": len(unique), "name": item.name})
        # Media is probed for duration/codec; a non-media guideline file (image,
        # text) or media with no ffprobe available is recorded without a probe.
        try:
            info = probe.probe(item) if probe.is_media(item) else probe.light_info(item)
        except RuntimeError as exc:
            warning = warning or str(exc)
            info = probe.light_info(item)
        out.append(info.to_dict())
    out.sort(key=lambda f: (f.get("mtime") or 0))
    return {"files": out, "count": len(out), "rejected": rejected, "warning": warning,
            "rejected_count": len(rejected),
            "by_date": ingest.group_by_date(out, p.get("session_date"))}


def m_group_dates(p, _id):
    """Re-bucket an already-probed file list by last-modified day."""
    return ingest.group_by_date(p.get("files", []), p.get("session_date"))


def m_probe(p, _id):
    return probe.probe(p["path"]).to_dict()


def m_pair(p, _id):
    return ingest.pair_sources(p["primary"], p["secondary"],
                               p.get("duration_tol", 1.5),
                               p.get("time_tol", 900.0))


def m_preview_name(p, _id):
    """Live folder-name preview while the operator types the title."""
    import datetime as dt
    when = dt.date.fromisoformat(p["date"]) if p.get("date") else dt.date.today()
    seconds = p.get("duration")
    return {
        "session_folder": naming.build_session_folder(p.get("title", ""), when, seconds),
        "job_folder": naming.build_job_folder(p["job_number"], when)
        if p.get("job_number") else "",
        "duration_label": naming.fmt_duration(seconds),
        "date_label": naming.fmt_date(when),
    }


def m_build_plan(p, req_id):
    try:
        return recovery.capture(ingest.build_plan(p, _progress(req_id), _cancelled(req_id)))
    except ingest.Cancelled:
        raise ValueError("Plan cancelled") from None


def m_pending_backups(p, _id):
    return recovery.pending(p["journal_dir"])


def m_forget_backup(p, _id):
    recovery.journal_path(p["journal_dir"], p["run_id"]).unlink(missing_ok=True)
    return True


_RUN = threading.Lock()


def m_execute_plan(p, req_id):
    if not _RUN.acquire(blocking=False):
        raise RuntimeError("A backup is already running")
    try:
        return _execute(p, req_id)
    finally:
        _RUN.release()


def _execute(p, req_id):
    plan = p["plan"]
    save = None
    if p.get("journal_dir") and plan.get("run_id"):
        path = recovery.journal_path(p["journal_dir"], plan["run_id"])
        resuming = path.exists()
        if resuming:
            plan = json.loads(path.read_text(encoding="utf8"))["plan"]
        recovery.prepare(plan)
        if resuming:
            recovery.clean_interrupted(plan)

        def save():
            recovery.checkpoint(path, plan, p.get("context", {}))
        save()
    result = ingest.execute_plan(plan, _progress(req_id), _cancelled(req_id), save)
    manifests = []
    if p.get("write_manifest", True):
        for target in plan.get("targets", []):
            try:
                rename = next((entry for entry in result.get("renames", [])
                               if entry.get("from_path") == target.get("staging_path")), None)
                # A failed/cancelled in-place run still lives under staging_path.
                # Never create its completed-looking final path just for a manifest.
                manifest_root = (target.get("staging_path")
                                 if rename and not rename.get("done")
                                 else target["session_path"])
                if not Path(manifest_root).is_dir():
                    raise OSError(f"Session folder unavailable: {manifest_root}")
                require_destination(target, manifest_root)
                manifests.append(report.write_manifest(
                    manifest_root, plan, result, target))
            except (OSError, ValueError) as e:
                result.setdefault("errors", []).append(f"Manifest failed: {e}")
    result["completed"] = result["completed"] and not result["errors"]
    result["manifests"] = manifests
    if save:
        if result["completed"]:
            path.unlink(missing_ok=True)
        else:
            save()
        result["plan"] = plan
    return result


def m_plan_rename(p, _id):
    """Preview renaming an already-filed informal session: clip renames plus
    Clips-NN folder-count fixes, nothing written yet."""
    return organize.plan_rename(p["root"])


def m_apply_rename(p, _id):
    """Perform a rename plan produced by plan_rename."""
    return organize.apply_rename(p["plan"])


def m_plan_session_rename(p, _id):
    """Preview renaming a backed-up session folder to an event schedule row."""
    return organize.plan_session_rename(p["session_path"], p["session_name"], p.get("job_name", ""),
                                        p.get("kind", ""))


def m_apply_session_rename(p, _id):
    """Perform a plan from plan_session_rename (files first, then folders)."""
    return organize.apply_session_rename(p["plan"])


def m_rename_folder(p, _id):
    """Finish a session folder rename the copy could not do (the folder was open):
    the same rename, tried again for a few seconds while it is still in use."""
    src, dst = Path(p["from_path"]), Path(p["to_path"])
    if not src.is_dir():
        if dst.is_dir():
            return {"done": True, "path": str(dst)}          # renamed meanwhile, by hand
        raise ValueError(f"“{src}” is not there any more.")
    if dst.exists():
        raise ValueError(f"“{dst.name}” is already there — nothing renamed.")
    if os.path.normcase(str(src.parent)) != os.path.normcase(str(dst.parent)):
        raise ValueError("A rename stays in the same folder.")
    try:
        ingest.rename_retrying(src, dst, float(p.get("wait", 8)))
    except OSError as e:
        locked = isinstance(e, PermissionError) or getattr(e, "winerror", None) in (5, 32)
        return {"done": False, "locked": locked, "message": str(e)}
    return {"done": True, "path": str(dst)}


def m_edit_copy_plan(p, req_id):
    """Preview the H.264 edit copy: the HyperDeck clips and their new names."""
    return edit_copy.build_plan(p, _progress(req_id))


def m_edit_copy_run(p, req_id):
    """Copy the H.264 edit copy flat into its output folder, then check it."""
    return edit_copy.run(p["plan"], p.get("verify", "size"),
                         _progress(req_id), _cancelled(req_id))


def m_verify_csv(p, req_id):
    """Offline compare: diff the sessions under `root` against a duration CSV
    exported from Frappe, and write a highlighted report. No network.
    """
    import datetime as _dt
    root = p["root"]
    csv_path = p["csv_path"]
    if not os.path.isfile(csv_path):
        raise ValueError(f"CSV not found: {csv_path}")

    emit = _progress(req_id)
    emit({"stage": "verify", "name": "Reading session durations…"})
    result = verify_csv.compare(root, csv_path)

    report_path = None
    if p.get("write_report", True):
        stamp = _dt.datetime.now().strftime("%Y%m%d_%H%M%S")
        target = p.get("report_path") or os.path.join(
            os.path.abspath(root), f"vidcount_verify_{stamp}.xlsx")
        try:
            report_path = verify_csv.write_report_xlsx(target, result)
        except OSError:
            import tempfile
            report_path = verify_csv.write_report_xlsx(
                os.path.join(tempfile.gettempdir(), f"vidcount_verify_{stamp}.xlsx"),
                result)
    result["report_path"] = report_path
    result["root"] = os.path.abspath(root)
    result["csv_path"] = os.path.abspath(csv_path)
    return result


def m_schedule_read_table(p, _id):
    """A Word, Excel or CSV event schedule as rows of cell texts."""
    return {"rows": master_sheet.read_table(p["path"])}


def m_schedule_session_stats(p, _id):
    return master_sheet.session_stats(p["root"], p["kind"])


def m_schedule_scan(p, req_id):
    """Durations, clip and camera counts of every session folder under `root`,
    for filling in the master rows drafted from a schedule."""
    if not os.path.isdir(p["root"]):
        raise ValueError(f"Folder not found: {p['root']}")
    return {"root": os.path.abspath(p["root"]),
            "sessions": master_sheet.scan(p["root"], progress=_progress(req_id))}


def m_sole_formal_session(p, _id):
    return {"session_path": master_sheet.sole_formal_session(p["root"])}


def m_schedule_find_sessions(p, _id):
    """Where a session already sits on the connected drives: one entry per drive."""
    return {"found": master_sheet.find_sessions(p.get("roots") or [], p["job"], p["session"],
                                                strict=p.get("strict", False))}


def m_schedule_write(p, _id):
    """Save one schedule's rows as a new .xlsx in the Raw Satsang Master layout."""
    return {"path": master_sheet.write_xlsx(p["path"], p.get("rows") or [])}


def m_report_write(p, _id):
    """Save report entries as an .xlsx under the given column headers."""
    return {"path": master_sheet.write_xlsx(p["path"], p.get("rows") or [], p["columns"])}


def m_schedule_structure(p, _id):
    """The empty session structure for one schedule row, standing in for a zip."""
    return {"path": master_sheet.make_structure(p["job"], p["session"], p.get("cams", 3))}


def m_snapshot(p, req_id):
    return compare.snapshot(p["root"], p.get("with_duration", True),
                            _progress(req_id), _cancelled(req_id))


def m_compare(p, req_id):
    emit = _progress(req_id)
    snaps = []
    roots = p.get("roots", [])
    for n, root in enumerate(roots, 1):
        emit({"stage": "index", "done": n - 1, "total": len(roots), "root": root})
        snaps.append(compare.snapshot(root, p.get("with_duration", True),
                                      emit, _cancelled(req_id)))
    result = compare.compare(snaps, p.get("duration_tol", 1.0))
    result["snapshots"] = snaps
    if p.get("report_path"):
        result["report"] = report.write_compare_report(p["report_path"], result)
    return result


def m_verify_pairs(p, req_id):
    """Verify explicit (a, b) file pairs are identical — the clips copied to both
    SSDs. Nothing else is looked at: not the card, not the per-drive masters."""
    from pathlib import Path as _P
    from .hashing import file_digest, algorithm
    emit = _progress(req_id)
    mode = p.get("mode", "size")
    pairs = p.get("pairs", [])
    labels = p.get("labels", [])
    results = []
    for n, pair in enumerate(pairs, 1):
        a, b = pair[0], pair[1]
        if req_id in _CANCELLED:
            return {"cancelled": True, "results": results}
        label = labels[n - 1] if n - 1 < len(labels) else _P(a).name
        emit({"stage": "verify", "done": n, "total": len(pairs), "name": label})
        rec = {"name": label, "a": a, "b": b, "match": False, "detail": "",
               "size_a": None, "size_b": None}
        try:
            sa, sb = _P(a).stat().st_size, _P(b).stat().st_size
            rec["size_a"], rec["size_b"] = sa, sb
            if sa != sb:
                rec["detail"] = f"size differs by {abs(sa - sb)} bytes"
            elif mode == "hash":
                ha = file_digest(a, should_cancel=_cancelled(req_id))
                hb = file_digest(b, should_cancel=_cancelled(req_id))
                if not ha or not hb:
                    return dict(cancelled=True, ok=False, results=results)
                rec["match"] = ha == hb
                rec["hash_a"], rec["hash_b"] = ha, hb
                rec["detail"] = "checksums match" if rec["match"] else "checksums differ"
            else:
                rec["match"] = True
                rec["detail"] = "same size"
        except OSError as e:
            rec["detail"] = str(e)
        results.append(rec)
    return {
        "algorithm": (algorithm() if mode == "hash" else "size"),
        "checked": len(results),
        "results": results,
        "mismatched": [r for r in results if not r["match"]],
        "ok": bool(results) and all(r["match"] for r in results),
    }


def m_deep_verify(p, req_id):
    pairs = p.get("pairs")
    if not pairs and p.get("roots") and len(p["roots"]) >= 2:
        a = compare.snapshot(p["roots"][0], with_duration=False, should_cancel=_cancelled(req_id))
        b = compare.snapshot(p["roots"][1], with_duration=False, should_cancel=_cancelled(req_id))
        for snap in (a, b):
            if snap.get("cancelled") or snap.get("error"):
                return dict(ok=False, error=snap.get("error"), cancelled=bool(snap.get("cancelled")))
        pairs = compare.pair_for_verify(a, b)
    return compare.deep_verify([tuple(x) for x in (pairs or [])],
                               p.get("quick", False),
                               _progress(req_id), _cancelled(req_id))


def m_eject(p, _id):
    return sources.eject(p["path"])


def m_shutdown(_p, _id):
    return {"bye": True}


def m_cancel(p, _id):
    _CANCELLED.add(int(p["target_id"]))
    return {"cancelled": p["target_id"]}


METHODS = {name[2:]: fn for name, fn in list(globals().items())
           if name.startswith("m_")}


# --------------------------------------------------------------------- loop

def _handle(req: dict) -> None:
    req_id = req.get("id")
    method = req.get("method")
    fn = METHODS.get(method)
    if fn is None:
        _send({"id": req_id, "ok": False,
               "error": f"Unknown method: {method}",
               "known": sorted(METHODS)})
        return
    try:
        result = fn(req.get("params") or {}, req_id)
        _send({"id": req_id, "ok": True, "result": result})
    except Exception as e:                       # surfaced in the GUI, not swallowed
        _send({"id": req_id, "ok": False, "error": f"{type(e).__name__}: {e}",
               "traceback": traceback.format_exc()})
    finally:
        _CANCELLED.discard(req_id)


def main() -> None:
    probe.configure()
    _send({"event": "ready", "data": m_ping({}, None)})
    workers: list[threading.Thread] = []

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as e:
            _send({"ok": False, "error": f"Bad JSON: {e}"})
            continue
        if req.get("method") in ("cancel", "shutdown"):
            _handle(req)                          # must not queue behind the job
            if req.get("method") == "shutdown":
                break
            continue
        t = threading.Thread(target=_handle, args=(req,), daemon=True)
        t.start()
        workers.append(t)
        workers[:] = [w for w in workers if w.is_alive()]

    # stdin closed: let in-flight jobs finish writing their replies before the
    # interpreter tears down, or their output is lost mid-line.
    for w in workers:
        w.join(timeout=300)


if __name__ == "__main__":
    main()
