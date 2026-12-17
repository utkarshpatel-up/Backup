"""Planning and executing the copy: camera originals -> house folder structure.

Formal jobs retain camera names and derive master/session names from duration.
Informal jobs have no master and sequence camera clips by modified time.

The plan is always built and returned before anything touches the disk, so the
GUI can show every destination path for approval first.
"""

from __future__ import annotations

import datetime as _dt
from uuid import uuid4
import os
import re
import shutil
import sys as _sys
import time
from dataclasses import dataclass, asdict, field
from pathlib import Path

from . import naming
from .integrity import Cancelled, Copier, identical, identity, publish, temp_prefix, require_destination
from .probe import MediaInfo, VIDEO_EXTS, is_junk, probe, scan_videos

# Extensions that count toward an informal session folder's "Clips-NN" tally:
# every video format we file, plus the audio recorders that sit beside them.
# Kept in step with scripts/renaming_informal_standalone.py so the app and that
# standalone script agree on what a "clip" is.
CLIP_COUNT_EXTS = VIDEO_EXTS | {".wav", ".mp3", ".aac", ".m4a", ".wma", ".flac"}


def _clip_files(folder) -> list:
    """Every media file beneath `folder`, by the same rule as _count_clip_files."""
    out = []
    for dirpath, _dirnames, filenames in os.walk(folder):
        for f in filenames:
            if not f.startswith(".") and os.path.splitext(f)[1].lower() in CLIP_COUNT_EXTS:
                out.append(Path(dirpath) / f)
    return out


def rename_retrying(src: Path, dst: Path, wait: float = 15.0) -> None:
    """Rename a folder, trying again for up to `wait` seconds while Windows says
    it is in use ([WinError 5] Access is denied / [WinError 32]). Right after a
    copy, Explorer's thumbnails and the virus scanner open the new files for a
    moment; that usually clears in a few seconds. Anything else fails at once."""
    deadline = time.monotonic() + max(0.0, wait)
    while True:
        try:
            src.rename(dst)
            return
        except PermissionError:
            if time.monotonic() >= deadline:
                raise
        except OSError as e:
            if getattr(e, "winerror", None) not in (5, 32) or time.monotonic() >= deadline:
                raise
        time.sleep(0.5)


def _regroup_root_clips(plan, session: Path, title: str, cam_folder_name) -> None:
    """Move an Informal session's Root clips into Cam-01 when this plan files
    clips into a camera folder and none into Root (see build_plan)."""
    new = [i for i in plan.items if i.kind == "clip"]
    if not new or any((i.cam or 0) <= 0 for i in new) or not session.is_dir():
        return
    try:
        root = [f for f in session.iterdir() if f.is_file() and not f.name.startswith(".")
                and f.suffix.lower() in CLIP_COUNT_EXTS]
    except OSError:
        return
    if not root:
        return

    def mtime(f):
        try:
            return f.stat().st_mtime
        except OSError:
            return float("inf")
    root.sort(key=lambda f: (mtime(f), f.name.lower()))
    cam1 = cam_folder_name(1)
    cam1_dir = session / cam1
    try:
        filed = [naming.informal_clip_index(f.name) for f in cam1_dir.iterdir() if f.is_file()] \
            if cam1_dir.is_dir() else []
    except OSError:
        filed = []
    start = max([n for n in filed if n], default=0)
    # New clips bound for Cam-01 in this plan were numbered after its own; the
    # moved ones were recorded before them, so they take the earlier numbers.
    for item in new:
        idx = naming.informal_clip_index(Path(item.dst).name)
        if item.cam == 1 and idx and idx > start:
            name = naming.informal_clip_name(title, cam1, idx + len(root), Path(item.dst).suffix)
            item.dst = str(Path(item.dst).with_name(name))
            item.final_dst = str(Path(item.final_dst or item.dst).with_name(name))
    for k, f in enumerate(root, start + 1):
        dst = cam1_dir / naming.informal_clip_name(title, cam1, k, f.suffix)
        try:
            size = f.stat().st_size
        except OSError:
            size = 0
        plan.items.append(PlanItem(src=str(f), dst=str(dst), final_dst=str(dst), size=size,
                                   kind="regroup", cam=1, duration=None, codec="",
                                   original_name=f.name))


def _apply_lone_clip_rule(plan, session: Path, title: str, overrides: dict) -> None:
    """A session's only clip carries no number ("Event Name.mp4", no "Clip-001"),
    matching its folder, which carries no Clips- count. When later clips join a
    lone clip filed on an earlier pass, that clip is renumbered to Clip-001 in
    place (the new ones were already numbered from 002)."""
    new = [i for i in plan.items if i.kind == "clip"]
    existing = _clip_files(session) if session.is_dir() else []

    if not existing and len(new) == 1 and str(new[0].src) not in overrides:
        item = new[0]
        name = Path(item.dst).name
        if naming.informal_clip_index(name) == 1:
            lone = naming.informal_clip_name(
                title, Path(item.dst).parent.name if Path(item.dst).parent != session else "",
                None, Path(name).suffix)
            item.dst = str(Path(item.dst).with_name(lone))
            item.final_dst = str(Path(item.final_dst).with_name(lone))
        return

    if len(existing) == 1 and new:
        filed = existing[0]
        if any(i.src == str(filed) for i in plan.items):
            return            # already moving (into Cam-01), under its new number
        cam_folder = filed.parent.name if filed.parent != session else ""
        if filed.stem.lower() == naming.informal_clip_name(title, cam_folder, None).lower():
            numbered = naming.informal_clip_name(title, cam_folder, 1, filed.suffix)
            target = filed.with_name(numbered)
            if not target.exists():
                try:
                    size = filed.stat().st_size
                except OSError:
                    size = 0
                plan.items.append(PlanItem(
                    src=str(filed), dst=str(target), final_dst=str(target),
                    size=size, kind="renumber", cam=None, duration=None,
                    codec="", original_name=filed.name))


def _count_clip_files(folder) -> int:
    """Total media files (video + audio) anywhere beneath `folder`.

    Counts recursively so clips filed under Cam-01, Cam-02, … all add up, and
    ignores dot-files and non-media sidecars — exactly the standalone rename
    script's rule.
    """
    total = 0
    for _dirpath, _dirnames, filenames in os.walk(folder):
        for f in filenames:
            if f.startswith("."):
                continue
            if os.path.splitext(f)[1].lower() in CLIP_COUNT_EXTS:
                total += 1
    return total


def _is_informal(target) -> bool:
    """Informal targets file cameras directly under the session folder and
    carry a 'Clips-NN' count on that folder rather than a 'Dur-' token."""
    if hasattr(target, "get"):
        return bool(target.get("direct_camera_folders")
                    or target.get("role") == "informal")
    return bool(getattr(target, "direct_camera_folders", False)
                or getattr(target, "role", "") == "informal")


@dataclass
class PlanItem:
    src: str
    dst: str                  # where the file is written (inside staging_path)
    final_dst: str = ""       # same file once the folder rename has happened
    size: int = 0
    kind: str = "clip"        # master | clip
    cam: int | None = None
    duration: float | None = None
    codec: str | None = None
    original_name: str = ""
    status: str = "pending"   # pending | done | skipped | failed
    message: str = ""

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class TargetPlan:
    role: str                 # prores | h265 | sd | other
    source_root: str
    dest_root: str
    job_folder: str
    session_folder: str       # the name the folder ends up with
    session_path: str         # where it ends up
    staging_path: str = ""    # where files are written before the rename
    rename_from: str = ""     # existing folder name, when one was found
    rename_to: str = ""       # same name plus the Dur- token
    in_place: bool = False    # True when completing a folder that already exists
    from_template: bool = False
    direct_camera_folders: bool = False            # informal: Cam-NN lives at session root
    ensure_dirs: list = field(default_factory=list)   # folders to create even if empty
    cam_names: dict = field(default_factory=dict)     # cam number -> displayed folder name
    existing_cams: dict = field(default_factory=dict) # cam folder -> clips already filed there
    existing_cam_folders: dict = field(default_factory=dict) # cam number -> folder name (incl. empty)
    cam_renames: list = field(default_factory=list)   # [{"from", "to"}] empty cam folders taking a new name
    existing_matches: list = field(default_factory=list) # assigned sources matching filed sizes
    master_present: bool = False                      # a master already sits in the folder
    items: list[PlanItem] = field(default_factory=list)
    total_bytes: int = 0
    free_bytes: int = 0
    space_error: str = ""     # set when the copy cannot fit; blocks the start
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        d = asdict(self)
        d["items"] = [i.to_dict() for i in self.items]
        return d


# ------------------------------------------------------------------ pairing

def _stem_key(path: str | Path) -> str:
    """'C0031 Dt-16-Aug-26 Dur-2m14s.MOV' -> 'c0031' — the camera's own reel id.

    Tokens we may have added previously are stripped so a re-run pairs the same
    files it paired the first time.
    """
    return naming.strip_tokens(Path(path).stem).lower()


def pair_sources(primary: list[dict], secondary: list[dict],
                 duration_tol: float = 1.5,
                 time_tol: float = 900.0) -> dict:
    """Match each primary file to its twin on the other SSD.

    Filename stem first (cameras write the same reel id to both recordings);
    duration + wall-clock time as the fallback when the stems disagree.
    """
    remaining = list(secondary)
    matches: dict[str, str] = {}
    unmatched_primary: list[str] = []

    by_stem: dict[str, list[dict]] = {}
    for f in remaining:
        by_stem.setdefault(_stem_key(f["path"]), []).append(f)

    for pf in primary:
        key = _stem_key(pf["path"])
        bucket = by_stem.get(key)
        if bucket:
            twin = bucket.pop(0)
            matches[pf["path"]] = twin["path"]
            remaining.remove(twin)
            continue

        best, best_gap = None, None
        for cand in remaining:
            pd, cd = pf.get("duration"), cand.get("duration")
            if pd is None or cd is None or abs(pd - cd) > duration_tol:
                continue
            gap = abs((pf.get("mtime") or 0) - (cand.get("mtime") or 0))
            if gap > time_tol:
                continue
            if best_gap is None or gap < best_gap:
                best, best_gap = cand, gap
        if best is not None:
            matches[pf["path"]] = best["path"]
            remaining.remove(best)
        else:
            unmatched_primary.append(pf["path"])

    return {
        "matches": matches,
        "unmatched_primary": unmatched_primary,
        "unmatched_secondary": [f["path"] for f in remaining],
    }


# ------------------------------------------------------------------ planning

def _session_date(master: MediaInfo | None, override: str | None) -> _dt.date:
    if override:
        return _dt.date.fromisoformat(override)
    if master is not None:
        return master.shoot_datetime().date()
    return _dt.date.today()


def build_plan(spec: dict, progress=None, should_cancel=None) -> dict:
    """Turn the GUI's selections into a full, reviewable copy plan.

    Two shapes of target are supported:

    * **In place** — the target carries `session_source`, the existing session
      folder found on the drive. Its name is already correct apart from the
      `Dur-` token, so files are filed into it as-is and the folder itself is
      renamed at the very end.
    * **Create** — no `session_source`. A folder is built from `title` under
      `dest_root`. Used when organising loose files that were never structured.

    `spec` keys: title, job_number, date (ISO, optional), mode (copy|move),
    verify (size|balanced|hash), targets[] with role/source_root/dest_root/
    session_source/master/cams{cam_index: [paths]}.
    """
    title = (spec.get("title") or "Untitled Session").strip()
    job_number = (spec.get("job_number") or "").strip()
    date_override = spec.get("date")
    targets_out: list[TargetPlan] = []
    probe_cache: dict[str, MediaInfo] = {}
    # A master selected for either SSD is never valid camera footage on any
    # target. Keeping this global also protects against a renderer accidentally
    # sending the second drive's master in the shared camera map.
    designated_masters = {
        os.path.normcase(os.path.abspath(str(path)))
        for target in spec.get("targets", [])
        for path in (target.get("masters")
                     or ([target["master"]] if target.get("master") else []))
    }

    def get(path: str) -> MediaInfo:
        if path not in probe_cache:
            if progress:
                progress({"stage": "probe", "name": Path(path).name})
            # Media is probed for duration/codec; a non-media guideline file
            # (image, text) the operator chose to file is recorded from stat
            # alone, and probing falls back to that if ffprobe is unavailable.
            from .probe import is_media, light_info
            if is_media(Path(path)):
                try:
                    probe_cache[path] = probe(path)
                except RuntimeError:
                    probe_cache[path] = light_info(path)
            else:
                probe_cache[path] = light_info(path)
        return probe_cache[path]

    for t in spec.get("targets", []):
        # One session can hold several master clips; Clip-01 is the earliest.
        master_paths = list(t.get("masters")
                            or ([t["master"]] if t.get("master") else []))
        missing = [str(mp) for mp in master_paths if not Path(mp).is_file()]
        if missing:
            raise ValueError("Master not found: " + ", ".join(missing)
                             + ". Reconnect the drive or choose it again.")
        masters = sorted((get(mp) for mp in master_paths),
                         key=lambda m: (m.mtime, m.name))
        timed = [m.duration for m in masters if m.duration is not None]
        # The folder's Dur- is the sum of every master clip inside it.
        duration = sum(timed) if timed else None
        when = _session_date(masters[0] if masters else None, date_override)
        existing = t.get("session_source")
        template_name = t.get("session_name")
        from_template = False

        if not existing and template_name:
            # The name comes from an imported template (usually a zip of empty
            # folders). It is authoritative — only the Dur- token is ours.
            session_folder = naming.session_folder_name(
                template_name, duration, len(masters))
            job_folder = naming.sanitize(t.get("job_name") or "") if t.get("job_name") else ""
            dest_root = Path(t["dest_root"])
            session_path = dest_root / job_folder / session_folder if job_folder \
                else dest_root / session_folder
            staging_path = session_path
            in_place = False
            from_template = True
        elif existing:
            existing_path = Path(existing)
            rename_base = (t.get("session_rename") or "").strip()
            if rename_base:
                # The operator renamed the folder on the Folder step. Take their
                # base name and keep the Dur-/Clips- tokens: recomputed from the
                # master when we have one, else carried over from the old name so
                # renaming while adding cameras never strips the duration.
                base = naming.session_base(rename_base)
                if masters:
                    session_folder = naming.session_folder_name(
                        base, duration, len(masters))
                else:
                    keep = []
                    dur_tok = naming.DUR_TOKEN_RE.search(existing_path.name)
                    if dur_tok:
                        keep.append(dur_tok.group(0).strip())
                    clips_tok = naming.CLIPS_TOKEN_RE.search(existing_path.name)
                    if clips_tok:
                        keep.append(clips_tok.group(0).strip())
                    session_folder = naming.sanitize(" ".join([base, *keep]).strip())
            elif not masters:
                # Adding cameras to an already-filed folder: its name (and Dur-)
                # is already correct, so leave it exactly as it is — recomputing
                # with no master would wrongly strip the existing Dur- token.
                session_folder = existing_path.name
            else:
                # First pass over this folder: complete its Dur- from the master.
                session_folder = naming.session_folder_name(
                    existing_path.name, duration, len(masters))
            session_path = existing_path.parent / session_folder
            staging_path = existing_path
            job_folder = existing_path.parent.name if existing_path.parent != existing_path.parent.parent else ""
            dest_root = existing_path.parent
            in_place = True
        else:
            session_folder = naming.session_folder_name(
                naming.build_session_folder(title, when, None,
                                            add_date=spec.get("add_date", True)),
                duration, len(masters))
            job_folder = naming.build_job_folder(job_number, when) if job_number else ""
            dest_root = Path(t.get("dest_root") or t["source_root"])
            session_path = dest_root / job_folder / session_folder if job_folder \
                else dest_root / session_folder
            staging_path = session_path
            in_place = False

        _names = t.get("cam_names") or {}
        # Formal recordings use Session/Clips for Insert/Cam-NN.  Informal
        # recordings are themselves the primary material, so their camera
        # folders live directly below the session exactly as the structure ZIP
        # defines them: Session/Cam-NN.
        direct_camera_folders = bool(t.get(
            "direct_camera_folders", t.get("role") == "informal"))

        def _apply_cam_name(rel: str) -> str:
            # Rewrite a "…/Cam-NN" folder to its custom name when one is set.
            m = naming.CAM_FOLDER_RE.search(rel.split("/")[-1])
            if m:
                custom = _names.get(str(int(m.group(1)))) or _names.get(int(m.group(1)))
                if custom:
                    return "/".join(rel.split("/")[:-1] + [naming.sanitize(custom)])
            return rel

        ensure = [_apply_cam_name(d) for d in (t.get("template_dirs") or []) if d]
        if not ensure:
            # No template: still create a cam folder for every cam in play. Cam 0
            # is the informal Root target — it files into the session folder itself,
            # so it has no folder to create.
            ensure = [
                ("" if direct_camera_folders else f"{naming.CLIPS_DIRNAME}/")
                + naming.sanitize(_names.get(str(c)) or naming.cam_folder(int(c)))
                for c in sorted((t.get("cams") or {}), key=int)
                if int(c) > 0
            ]

        plan = TargetPlan(
            role=t.get("role", "other"),
            source_root=t["source_root"],
            dest_root=str(dest_root),
            job_folder=job_folder,
            session_folder=session_folder,
            session_path=str(session_path),
            staging_path=str(staging_path),
            rename_from=Path(existing).name if existing else "",
            rename_to=session_folder if existing else "",
            in_place=in_place,
            from_template=from_template,
            direct_camera_folders=direct_camera_folders,
            ensure_dirs=ensure,
            cam_names=_names,
        )
        if in_place and plan.rename_from == plan.rename_to:
            plan.rename_to = ""          # already complete; nothing to rename

        taken: set[str] = set()
        def output_name(source, generated):
            override = (t.get("clip_names") or {}).get(str(source))
            if not override:
                return generated
            if override != naming.sanitize(override) or override in (".", ".."):
                raise ValueError(f"“{override}” isn't a valid filename.")
            if Path(override).suffix.lower() != Path(source).suffix.lower():
                raise ValueError(f"Keep the original extension in “{override}”.")
            return override

        ceremony_names = t.get("ceremony_names") or {}
        for index, master in enumerate(masters, 1):
            # Unlike the cam clips, a master is renamed after the folder it sits
            # in, carrying its own duration and its position in the session. A
            # ceremony master (Pujyashree's Entry/Exit) keeps that same shape but
            # swaps the topic for its tag; a hand-typed clip_names override still
            # wins over either default.
            tag = ceremony_names.get(str(master.path))
            base_name = t.get("clip_title") or session_folder
            generated = (naming.ceremony_clip_name(
                             base_name, tag, master.duration, index,
                             len(masters), Path(master.path).suffix)
                         if tag else naming.master_clip_name(
                             base_name, master.duration, index,
                             len(masters), Path(master.path).suffix))
            name = naming.dedupe(output_name(master.path, generated), taken)
            taken.add(name)
            plan.items.append(PlanItem(
                src=master.path, dst=str(staging_path / name),
                final_dst=str(session_path / name), size=master.size,
                kind="master", cam=None, duration=master.duration,
                codec=master.family, original_name=Path(master.path).name))
            if master.duration is None:
                # The folder's whole reason to consult the media is this token,
                # so say plainly what will be missing rather than just "probe failed".
                detail = f" ({master.error})" if master.error else ""
                plan.warnings.append(
                    f"Can't read the length of {Path(master.path).name}{detail}, "
                    f"so Dur- will be wrong. Check the file or remove it from the masters.")
            elif master.error:
                plan.warnings.append(f"Master {Path(master.path).name}: {master.error}")

        if (not t.get("allow_no_master") and not masters
                and not (existing and not master_paths and Path(existing).exists())):
            # Warn about a missing master only on a first pass. Adding cameras to
            # an already-named folder legitimately has no master to file.
            if not existing:
                plan.warnings.append(
                    f"No master selected for {plan.role}, so its folder gets no Dur-.")

        clips_root = staging_path if direct_camera_folders \
            else staging_path / naming.CLIPS_DIRNAME
        final_clips_root = session_path if direct_camera_folders \
            else session_path / naming.CLIPS_DIRNAME
        # A cam may carry a custom folder name; otherwise it is "Cam-NN".
        cam_names = t.get("cam_names") or {}
        rename_camera_clips = bool(t.get("rename_camera_clips"))
        skip_existing_by_size = bool(t.get("skip_existing_by_size"))

        # The camera folders already in the session, by number. A card tagged
        # "(Drone)" for cam 7 must not open a second "Cam-07 (Drone)" beside the
        # "Cam-07" the structure made: one number, one folder.
        on_disk_cams: dict[int, list[tuple[str, int]]] = {}
        if clips_root.is_dir():
            for child in sorted(clips_root.iterdir(), key=lambda c: c.name.lower()):
                m = re.match(r"Cam-(\d+)\b", child.name, re.IGNORECASE)
                if not (m and child.is_dir()):
                    continue
                try:
                    n = sum(1 for f in child.iterdir()
                            if f.is_file() and f.suffix.lower() in CLIP_COUNT_EXTS)
                except OSError:
                    n = 0
                on_disk_cams.setdefault(int(m.group(1)), []).append((child.name, n))
        rel_prefix = "" if direct_camera_folders else f"{naming.CLIPS_DIRNAME}/"
        settled: dict[int, str] = {}

        def cam_folder_name(idx: int) -> str:
            # Cam 0 is the informal "Root" target: no camera folder at all, so the
            # clip lands directly in the session folder with no "Cam-NN" prefix.
            if int(idx) <= 0:
                return ""
            idx = int(idx)
            if idx in settled:
                return settled[idx]
            custom = cam_names.get(str(idx)) or cam_names.get(idx)
            wanted = naming.sanitize(custom) if custom else naming.cam_folder(idx)
            bare = naming.cam_folder(idx)
            found = on_disk_cams.get(idx, [])
            names = [name for name, _ in found]
            chosen = wanted
            if found and wanted not in names:
                plain = next(((name, n) for name, n in found if name == bare), None)
                if plain and plain[1] == 0 and len(found) == 1:
                    # The structure's empty "Cam-07" becomes "Cam-07 (Drone)".
                    plan.cam_renames.append({"from": rel_prefix + bare, "to": rel_prefix + wanted})
                else:
                    # The number already has a folder in use: file into it rather
                    # than splitting one camera across two folders.
                    chosen = next((name for name, n in found if n), names[0])
                    if wanted != chosen:
                        plan.warnings.append(
                            f"{chosen} already holds this camera's clips, so they go in there "
                            f"rather than a new {wanted}. Choose another camera number to keep them apart.")
            elif wanted != bare and (bare, 0) in found:
                # "Cam-07 (Drone)" is there already, and so is an empty "Cam-07"
                # left from the structure: clear the empty duplicate away.
                plan.cam_renames.append({"from": rel_prefix + bare, "to": rel_prefix + wanted})
            settled[idx] = chosen
            return chosen

        for cam_key, paths in sorted((t.get("cams") or {}).items(),
                                     key=lambda kv: int(kv[0])):
            cam_index = int(cam_key)
            cam_dir = clips_root / cam_folder_name(cam_index)
            final_cam_dir = final_clips_root / cam_folder_name(cam_index)
            cam_taken: set[str] = set()
            ordered_paths = list(paths)
            if rename_camera_clips:
                def _shot_order(path):
                    try:
                        return (Path(path).stat().st_mtime, Path(path).name.lower())
                    except OSError:
                        return (float("inf"), Path(path).name.lower())
                ordered_paths.sort(key=_shot_order)
            # Clips already sitting in this cam folder from an earlier pass, by
            # name -> size. A re-inserted (or already-filed) card whose clip
            # matches one of these is already filed: skip it instead of copying a
            # second "(2)" duplicate. A same-name clip of a DIFFERENT size is a
            # genuine clash and still deduped.
            actual = {}
            on_disk: dict[str, int] = {}
            if cam_dir.is_dir():
                for f in cam_dir.iterdir():
                    if f.is_file() and f.suffix.lower() in CLIP_COUNT_EXTS:
                        try:
                            actual[f.name.lower()] = f
                            on_disk[f.name.lower()] = f.stat().st_size
                        except OSError:
                            on_disk[f.name.lower()] = -1
            # Informal destination names no longer contain the source filename.
            # Match one-to-one by content inside the operator-assigned
            # camera folder, consuming each filed destination at most once. This
            # lets a rebuilt plan resume after interruption even when the prior
            # plan object is gone.
            available_by_size: dict[int, list[Path]] = {}
            if rename_camera_clips:
                for filename, size in on_disk.items():
                    if size >= 0:
                        available_by_size.setdefault(size, []).append(actual[filename])
            existing_sequences = [naming.informal_clip_index(name)
                                  for name in on_disk]
            # A session's only clip was filed without a number; it becomes
            # Clip-001 once more clips join it, so new ones here start at 002.
            lone_stem = naming.informal_clip_name(
                t.get("clip_title") or session_folder, cam_folder_name(cam_index),
                None).lower()
            if rename_camera_clips and any(Path(name).stem == lone_stem for name in on_disk):
                existing_sequences.append(1)
            next_sequence = max((number for number in existing_sequences
                                 if number is not None), default=0) + 1
            for p in ordered_paths:
                candidate = Path(p)
                if is_junk(candidate):
                    plan.warnings.append(
                        f"Skipped {candidate.name}: it's in a trash folder.")
                    continue
                if os.path.normcase(os.path.abspath(str(candidate))) in designated_masters:
                    plan.warnings.append(
                        f"Skipped {candidate.name} in "
                        f"{cam_folder_name(cam_index) or 'the session root'}: it's already a master.")
                    continue
                if not Path(p).exists():
                    # A clip whose card was already ejected (its footage is filed
                    # from an earlier pass). Skip it rather than crashing the build.
                    plan.warnings.append(
                        f"Skipped {Path(p).name}: it's no longer connected, "
                        f"probably from an earlier card.")
                    continue
                info = get(p)
                matching_destinations = available_by_size.get(info.size, [])
                matched_destination = next((f for f in matching_destinations
                                            if identical(candidate, f, should_cancel)), None)
                if matched_destination:
                    matching_destinations.remove(matched_destination)
                    plan.existing_matches.append({
                        "src": p,
                        "dst": str(matched_destination),
                        "skipped": skip_existing_by_size,
                        "source_id": identity(candidate),
                        "dest_id": identity(matched_destination),
                        "cam": cam_index,
                        "size": info.size,
                        "original_name": Path(p).name,
                    })
                    if skip_existing_by_size:
                        continue
                base_name = Path(p).name
                if rename_camera_clips:
                    base_name = naming.informal_clip_name(
                        t.get("clip_title") or session_folder, cam_folder_name(cam_index),
                        next_sequence, Path(p).suffix)
                    next_sequence += 1
                base_name = output_name(p, base_name)
                already = on_disk.get(base_name.lower())
                if (not rename_camera_clips and already == info.size
                        and identical(candidate, actual[base_name.lower()], should_cancel)):
                    filed = actual[base_name.lower()]
                    plan.existing_matches.append(dict(src=p, dst=str(filed), cam=cam_index,
                        original_name=candidate.name, size=info.size, skipped=True,
                        source_id=identity(candidate), dest_id=identity(filed)))
                    # This exact clip is already in the folder — don't recopy it
                    # (its own filed copy, or a re-inserted card). The existing_cams
                    # tally below still reports it as filed and kept.
                    continue
                # Dedupe against both this pass's names and what is already on disk,
                # so a truly different same-named clip lands as "(2)".
                name = naming.dedupe(base_name, cam_taken | set(on_disk.keys()))
                cam_taken.add(name)
                plan.items.append(PlanItem(
                    src=p, dst=str(cam_dir / name),
                    final_dst=str(final_cam_dir / name), size=info.size, kind="clip",
                    cam=cam_index, duration=info.duration, codec=info.family,
                    original_name=Path(p).name))
                if info.error:
                    plan.warnings.append(f"{Path(p).name}: {info.error}")

        clip_days = {get(i.src).shoot_datetime().date().isoformat()
                     for i in plan.items if i.kind == "clip"}
        if len(clip_days) > 1:
            plan.warnings.append(
                "Clips span more than one day ("
                + ", ".join(sorted(clip_days))
                + "). Check the day filter.")

        # In place, a clip already filed in the right cam folder needs no copy.
        plan.items = [i for i in plan.items
                      if os.path.normcase(i.src) != os.path.normcase(i.dst)]
        plan.total_bytes = sum(i.size for i in plan.items)

        # Report what the folder already contains, so the plan shows the cams that
        # were filed on an earlier pass rather than looking like they vanished.
        clips_dir = (Path(staging_path) if direct_camera_folders
                     else Path(staging_path) / naming.CLIPS_DIRNAME)
        existing_cam_names: dict[int, str] = {}  # cam number -> its folder on disk
        if clips_dir.is_dir():
            for child in sorted(clips_dir.iterdir()):
                if not child.is_dir():
                    continue
                m = re.match(r"Cam-(\d+)\b", child.name, re.IGNORECASE)
                if m:
                    existing_cam_names[int(m.group(1))] = child.name
                try:
                    # Count audio as well as video, so an audio-only camera
                    # (e.g. "Cam-05 (Audio)") registers as filled and its number
                    # is not offered to a new camera.
                    n = sum(1 for f in child.iterdir()
                            if f.is_file() and f.suffix.lower() in CLIP_COUNT_EXTS)
                except OSError:
                    n = 0
                if n:
                    plan.existing_cams[child.name] = n

        # Every camera folder present on disk — including empty ones — so the
        # Cameras page can show a chip for each without first visiting Folder,
        # whose structure detection is otherwise the only thing that grows the
        # camera count for a resumed session.
        plan.existing_cam_folders = {str(num): name
                                     for num, name in existing_cam_names.items()}

        # A camera number can already be held by a suffixed folder on disk
        # ("Cam-05 (Drone)", "Cam-08 (MM Drone)", "Cam-05 (Audio)"). Don't ensure
        # — or let the preview show — a bare "Cam-05" beside it: that would be a
        # phantom empty folder for a number that is really in use.
        def _cam_number(rel: str):
            leaf = re.split(r"[\\/]", rel)[-1]
            m = re.match(r"Cam-(\d+)\b", leaf, re.IGNORECASE)
            return (int(m.group(1)), leaf) if m else (None, leaf)

        plan.ensure_dirs = [
            rel for rel in plan.ensure_dirs
            if (lambda num, leaf: num is None or num not in existing_cam_names
                or existing_cam_names[num] == leaf)(*_cam_number(rel))
        ]
        try:
            plan.master_present = Path(staging_path).is_dir() and any(
                f.is_file() and f.suffix.lower() in VIDEO_EXTS
                for f in Path(staging_path).iterdir())
        except OSError:
            plan.master_present = False

        # Informal, one camera so far: its clips were filed in the session folder
        # itself (Root). Once this backup files clips into a camera folder, the
        # session has more than one camera, so the Root clips move into Cam-01
        # (renamed Cam-01 … Clip-001 by recording time) instead of staying loose
        # beside Cam-02. Same drive, so a move, never a copy. Whatever way the new
        # clips came (card import, Add files/folder, Clips only), the rule is the
        # same; when the new clips go to Root too, nothing moves.
        if rename_camera_clips and direct_camera_folders:
            _regroup_root_clips(plan, Path(staging_path), t.get("clip_title") or session_folder,
                                cam_folder_name)

        if rename_camera_clips:
            _apply_lone_clip_rule(plan, Path(staging_path),
                                  t.get("clip_title") or session_folder,
                                  t.get("clip_names") or {})

        # Informal session folders record how many clips they hold in their
        # "Clips-NN" name. Predict that count for the preview — clips already on
        # disk plus the new ones this run will add — while keeping the base name
        # for staging so filing still matches an existing folder. The count is
        # recomputed from disk at execute time (see execute_plan) so the folder
        # that lands is always right, even if clips are skipped or added later.
        if direct_camera_folders:
            base_folder = naming.set_clips_count(Path(plan.session_path).name, None)
            already = _count_clip_files(Path(plan.staging_path))
            new_clips = sum(1 for i in plan.items if i.kind == "clip")
            final_name = naming.set_clips_count(base_folder, already + new_clips)
            final_path = Path(plan.session_path).with_name(final_name)
            plan.session_folder = final_name
            plan.session_path = str(final_path)
            plan.rename_from = Path(plan.staging_path).name
            plan.rename_to = ("" if final_name == Path(plan.staging_path).name
                              else final_name)
            # final_dst still points under the base-named staging folder; move it
            # under the counted final folder so the preview shows the real path.
            for i in plan.items:
                rel = os.path.relpath(i.dst, plan.staging_path)
                i.final_dst = str(final_path / rel)
            session_path = final_path

        try:
            plan.free_bytes = shutil.disk_usage(dest_root).free
        except OSError:
            plan.free_bytes = 0

        # A copy needs room only for files that are actually copied. A master is
        # already on this drive and just relocates into the folder (an atomic move,
        # no new space), so it must not count. The destination folder does not exist
        # yet at plan time, so test the volume against its nearest existing ancestor
        # — matching the relocate decision execute_plan makes against dst.parent.
        dest_vol = _nearest_existing(session_path)
        copy_bytes = sum(i.size for i in plan.items
                         if not _same_volume(Path(i.src).parent, dest_vol))
        kind, msg = space_check(copy_bytes, plan.free_bytes, dest_root)
        if kind == "block":
            plan.space_error = msg
        elif kind == "warn":
            plan.warnings.append(msg)

        if in_place and plan.rename_to:
            clash = session_path
            if clash.exists() and os.path.normcase(str(clash)) != os.path.normcase(str(staging_path)):
                plan.warnings.append(
                    f"Can't rename: “{session_folder}” already exists here.")

        # Two different sources must never write into one session folder.
        if from_template and session_path.exists():
            plan.warnings.append(
                f"“{session_folder}” already exists at {dest_root}. New files will be "
                f"added; matching files are skipped.")

        for other in targets_out:
            if os.path.normcase(other.session_path) == os.path.normcase(plan.session_path):
                plan.warnings.append(
                    f"Same destination as the {other.role} drive. "
                    "Use a separate drive for each.")
        long_names = [name for name in [session_folder, job_folder,
                      *(Path(i.final_dst or i.dst).name for i in plan.items)]
                      if len(name) > 150]
        if long_names:
            plan.warnings.append(
                f"{len(long_names)} names are over 150 characters. "
                "Shorten them on the Folder step.")
        targets_out.append(plan)

    return {
        "run_id": uuid4().hex,
        "title": title,
        "job_number": job_number,
        "backup_type": spec.get("backup_type", "formal"),
        "windows_compatible": bool(spec.get("windows_compatible")),
        "mode": spec.get("mode", "copy"),
        "verify": spec.get("verify", "balanced"),
        "targets": [t.to_dict() for t in targets_out],
        "total_bytes": sum(t.total_bytes for t in targets_out),
        "item_count": sum(len(t.items) for t in targets_out),
        "renames": [{"role": t.role, "source": t.source_root,
                     "from": t.rename_from, "to": t.rename_to}
                    for t in targets_out if t.rename_to],
        "warnings": [w for t in targets_out for w in t.warnings],
    }


def space_check(need: int, free: int, label: str):
    """('block'|'warn'|'ok', message) for writing `need` bytes onto `free` bytes.
    Unknown free space (0) is never blocked. Warns when under 2% or 5 GB would remain."""
    if not free:
        return "ok", ""
    name = Path(label).name or str(label)
    gb = lambda n: f"{n / _SIZE_BASE ** 3:.1f} GB"
    if need > free:
        return "block", (f"Not enough space on {name}: needs {gb(need)}, "
                         f"{gb(free)} free — {gb(need - free)} short")
    left = free - need
    if left < max(free * 0.02, 5 * _SIZE_BASE ** 3):
        return "warn", (f"Low space on {name}: only {gb(left)} will be free after "
                        f"copying {gb(need)}.")
    return "ok", ""


def _same_volume(a, b) -> bool:
    try:
        return os.stat(a).st_dev == os.stat(b).st_dev
    except OSError:
        return False


def _nearest_existing(path: Path) -> Path:
    """The path itself if it exists, else its closest existing ancestor.

    A destination folder may not exist yet when the plan is classified up front;
    its volume is that of the first ancestor already on disk (the drive root at
    worst), which is all a same-volume test needs.
    """
    for cand in (path, *path.parents):
        if cand.exists():
            return cand
    return path


# Windows Explorer counts in base 1024; the macOS Finder counts in base 1000
# (decimal SI). Match whichever file manager the operator is looking at.
_SIZE_BASE = 1000 if _sys.platform == "darwin" else 1024


def human(n: float) -> str:
    """A byte count formatted the way the host OS file manager shows it: base 1024
    on Windows, base 1000 on macOS, three significant figures, and the remainder
    truncated rather than rounded up, so the numbers line up with what the operator
    sees. Values under the first unit are shown whole with digit grouping."""
    v = float(n)
    base = _SIZE_BASE
    mac = _sys.platform == "darwin"
    for unit in ("bytes", "KB", "MB", "GB", "TB"):
        if abs(v) < base or unit == "TB":
            if unit == "bytes":
                return f"{int(v):,} {unit}"
            decimals = 0 if abs(v) >= 100 else 1 if abs(v) >= 10 else 2
            factor = 10 ** decimals
            # Finder rounds; Explorer truncates ("1.99 MB", never "2.00 MB").
            scaled = round(v * factor) if mac else int(v * factor)
            return f"{scaled / factor:.{decimals}f} {unit}"
        v /= base
    return f"{v:.2f} TB"


# ----------------------------------------------------------------- execution

CHUNK = 8 * 1024 * 1024


# Edit Copy performs its own verification after the transfer.
_copy_with_progress = Copier("size").copy


def validate_destination_paths(plan: dict) -> None:
    """Fail before any writes, including directories and temporary copy names."""
    for target in plan.get("targets", []):
        roots = [target.get("session_path"), target.get("staging_path")]
        paths = [Path(root) for root in roots if root]
        paths += [Path(root) / rel for root in roots if root
                  for rel in target.get("ensure_dirs", [])]
        for item in target.get("items", []):
            for key in ("dst", "final_dst"):
                if item.get(key):
                    dest = Path(item[key])
                    paths.extend([dest, dest.with_name(temp_prefix(plan) + "xxxxxxxx.vingest-part")])
        for path in paths:
            for part in path.parts[1:]:
                if len(part.encode("utf-16-le")) // 2 > 255 or len(part.encode("utf-8")) > 255:
                    raise ValueError(f"Name too long: {path}. Shorten it before copying.")
            if plan.get("windows_compatible") and len(str(path.absolute()).encode("utf-16-le")) // 2 >= 260:
                raise ValueError(f"Path is over the 260-character Windows limit: {path}. "
                                 f"Shorten the folder or filename.")


def _session_rename(target, staging, final):
    """Follow our own rename even on filesystems with path-dependent file IDs."""
    require_destination(target)
    before = identity(staging)[:2]
    # A short, exclusive marker travels with the folder. Close it before the
    # rename (Windows). Don't accept a replacement directory on the same disk.
    token = uuid4().bytes
    name = ".av-" + uuid4().hex
    marker = staging / name
    with marker.open("xb") as stream:
        stream.write(token)
    try:
        require_destination(target)
        rename_retrying(staging, final)
        marker = final / name
        after = identity(final)[:2]
        if (after[0] != before[0] or final.is_symlink() or marker.is_symlink()
                or marker.read_bytes() != token or identity(final)[:2] != after):
            raise OSError(f"Destination changed during rename: {final}")
        target["folder_id"] = after
    finally:
        # A failed rename or disconnected drive must not remove a stranger's file.
        if not marker.is_symlink() and marker.is_file() and marker.read_bytes() == token:
            marker.unlink()


def execute_plan(plan: dict, progress=None, should_cancel=None, checkpoint=None) -> dict:
    """Run a plan produced by build_plan. Safe to re-run: existing, verified
    destinations are skipped rather than recopied."""
    validate_destination_paths(plan)
    should_cancel = should_cancel or (lambda: False)
    verify = plan.get("verify", "balanced")
    if verify not in ("size", "balanced", "hash"):
        raise ValueError("Unknown verification mode")
    copier = Copier(verify, temp_prefix(plan))
    total_bytes = plan.get("total_bytes", 0) or 1
    done_bytes = 0
    copied_bytes = 0        # bytes that were actually COPIED (relocations excluded)
    copy_seconds = 0.0      # wall-clock spent copying, for a meaningful rate
    copy_done_bytes = 0     # copy progress: bytes copied or already present (no moves)
    active_copy_started: float | None = None
    active_copy_bytes = 0
    started = time.time()
    results: list[dict] = []
    errors: list[str] = []
    cancelled = False

    def emit(**kw):
        if progress:
            # Size, speed and ETA all describe only the data being COPIED.
            # Same-volume relocations (a master already on its drive) move their
            # whole size in one instant rename, so folding them into the total
            # would inflate the size shown and the transfer speed alike — the
            # progress line would read "384 GB of 386 GB" the moment the run
            # began. The rate is copied bytes over the time actually spent
            # copying; the bar and ETA count copied-or-already-present bytes
            # against the copy-only total.
            live_seconds = copy_seconds
            if active_copy_started is not None:
                live_seconds += max(time.time() - active_copy_started, 0)
            rate = (copied_bytes + active_copy_bytes) / live_seconds if live_seconds > 0.05 else 0
            shown_done = copy_done_bytes + active_copy_bytes
            remaining = max(copy_total_bytes - shown_done, 0)
            progress({
                "stage": "copy",
                "bytes_done": shown_done,
                "bytes_total": copy_total_bytes,
                "percent": round(shown_done / copy_total_bytes * 100, 2),
                "rate_bps": rate,
                "copied_bytes": copied_bytes,
                "eta_seconds": round(remaining / rate) if rate > 1 else None,
                **kw,
            })

    # How many destinations each source has, in total. A file with exactly one
    # destination on its own drive is relocated; a file bound for both SSDs is
    # copied to each. This count never changes as the run proceeds.
    import os as _os
    dest_count: dict[str, int] = {}
    for _t in plan.get("targets", []):
        for match in _t.get("existing_matches", []):
            if match.get("skipped"):
                if (identity(Path(match["src"])) != match["source_id"]
                        or identity(Path(match["dst"])) != match["dest_id"]):
                    raise ValueError("A previously matched clip changed. Rebuild the plan.")
                key = _os.path.normcase(match["src"])
                dest_count[key] = dest_count.get(key, 0) + 1
        for _i in _t.get("items", []):
            key = _os.path.normcase(_i["src"])
            dest_count[key] = dest_count.get(key, 0) + 1

    # Classify every item up front as a relocation (an instant same-volume move)
    # or a real copy, and total only the copy bytes. The size, speed and ETA the
    # GUI shows are all about copying, so a relocated master is left out of the
    # total entirely rather than making the bar leap to 99% before a byte is
    # copied. The execution loop re-derives the same decision per item once the
    # destination folder exists; here the nearest existing ancestor stands in.
    owners = {}
    streams = {}
    relocate_by_id: dict[int, bool] = {}
    copy_total_bytes = 0
    for _t in plan.get("targets", []):
        for _i in _t.get("items", []):
            key = _os.path.normcase(_i["src"])
            will_reloc = (dest_count.get(key, 1) == 1
                          and _same_volume(Path(_i["src"]).parent,
                                           _nearest_existing(Path(_i["dst"]).parent)))
            owners[id(_i)] = _t
            relocate_by_id[id(_i)] = will_reloc
            if will_reloc:
                _i["relocating"] = True
            if not will_reloc:
                streams.setdefault(key, []).append(_i)
                copy_total_bytes += _i.get("size", 0)
    copy_total_bytes = copy_total_bytes or 1

    for target in plan.get("targets", []):
        staging_root = Path(target.get("staging_path") or target["session_path"])
        if should_cancel():
            cancelled = True
            break
        require_destination(target)
        if target.get("volume") and identity(_nearest_existing(staging_root))[0] != target["volume"]:
            raise OSError(f"Reconnect the original destination: {staging_root}")
        staging_root.mkdir(parents=True, exist_ok=True)
        target["folder_id"] = identity(staging_root)[:2]
        if checkpoint:
            checkpoint()
        # An empty camera folder taking its camera's new name ("Cam-07" ->
        # "Cam-07 (Drone)"), or an empty duplicate of a folder that has it.
        for move in target.get("cam_renames", []):
            old, new = staging_root / move["from"], staging_root / move["to"]
            try:
                if old.is_dir() and not new.exists():
                    old.rename(new)
                elif old.is_dir() and new.is_dir() and not any(old.iterdir()):
                    old.rmdir()
            except OSError as e:
                errors.append(f"Could not rename {move['from']} to {move['to']}: {e}")
        # A template's empty Cam folders are part of what it defines, so they are
        # created whether or not a clip was assigned to them.
        for rel in target.get("ensure_dirs", []):
            try:
                (staging_root / rel).mkdir(parents=True, exist_ok=True)
            except OSError as e:
                errors.append(f"Could not create {rel}: {e}")

    paired = set()
    for target in plan.get("targets", []):
        for item in target["items"]:
            if id(item) in paired:
                continue
            # Checked per item, not just inside the copy loop: a same-volume move
            # never enters that loop, so Cancel would otherwise do nothing at all.
            if should_cancel():
                cancelled = True
            if cancelled:
                item["status"] = "skipped"
                item["message"] = "Cancelled"
                results.append(item)
                continue

            src, dst = Path(item["src"]), Path(item["dst"])
            emit(current=src.name, target=target["role"])
            try:
                require_destination(target)
                dst.parent.mkdir(parents=True, exist_ok=True)

                if src.exists():
                    if src.stat().st_size != item["size"]:
                        raise OSError("Source size changed since planning")
                    if item.get("source_id") and identity(src) != item["source_id"]:
                        raise OSError("Source changed since planning")
                    item["source_id"] = identity(src)
                if dst.exists() or dst.is_symlink():
                    moved = (not src.exists() and item.get("moved_id", item.get("source_id")) == identity(dst)
                             and item.get("relocating") and not dst.is_symlink())
                    if not moved and not identical(src, dst, should_cancel):
                        raise OSError(f"Destination conflict at {dst}. Existing file left untouched")
                    item["verification"] = "relocated" if moved or src.samefile(dst) else "hash"
                    item.pop("digest", None)
                    item["status"] = "skipped"
                    item["message"] = "Already present and confirmed"
                    done_bytes += item["size"]
                    # An already-present copy still counts as copy progress, so the
                    # bar reaches 100% on a resumed run; a relocation never does.
                    if not relocate_by_id.get(id(item)):
                        copy_done_bytes += item["size"]
                    results.append(item)
                    emit(current=src.name, target=target["role"])
                    continue

                if not src.exists():
                    # Already relocated on a previous run, or genuinely missing.
                    raise FileNotFoundError("Source file is gone")

                chunk_acc = {"n": 0}

                def on_chunk(n, _acc=chunk_acc):
                    nonlocal done_bytes, active_copy_bytes
                    done_bytes += n
                    active_copy_bytes += n
                    _acc["n"] += n
                    if _acc["n"] >= CHUNK * 4:
                        _acc["n"] = 0
                        emit(current=src.name, target=target["role"])

                src_key = os.path.normcase(item["src"])
                # RELOCATE (rename into the folder) only when this file has a
                # single destination AND is already on that drive — the master.
                # A clip bound for both SSDs is always COPIED, and no source is
                # ever deleted: the camera cards are cleared by hand.
                require_destination(target)
                relocate = relocate_by_id[id(item)] and _same_volume(src.parent, dst.parent)
                if relocate:
                    item["relocating"] = True
                    publish(src, dst)
                    item["moved_id"] = identity(dst)
                    item["verification"] = "relocated"
                    done_bytes += item["size"]
                    problem = _verify_moved(dst, item["size"])
                else:
                    _t0 = time.time()
                    active_copy_started = _t0
                    active_copy_bytes = 0
                    try:
                        group = streams.get(src_key, [])
                        twin = group[1] if len(group) == 2 and group[0] is item else None
                        second = None
                        if twin and twin["size"] == item["size"]:
                            require_destination(owners[id(twin)])
                            other = Path(twin["dst"])
                            if (not other.exists() and not other.is_symlink()
                                    and not _same_volume(dst.parent, _nearest_existing(other.parent))
                                    and twin.get("source_id", item["source_id"]) == item["source_id"]):
                                other.parent.mkdir(parents=True, exist_ok=True)
                                second = other
                        if second or verify != "size" or checkpoint:
                            def verifying():
                                emit(current=f"Checking {src.name}", target=target["role"])
                            copier.copy(src, dst, on_chunk, should_cancel, second, verifying)
                        else:
                            _copy_with_progress(src, dst, on_chunk, should_cancel)
                        if verify != "size":
                            item["digest"] = copier.last_digest
                            if second:
                                twin["digest"] = copier.last_digest
                    finally:
                        _elapsed = time.time() - _t0
                        active_copy_started = None
                        active_copy_bytes = 0
                    copy_seconds += _elapsed
                    if second:
                        twin.update(status="done", message="copied", verification=verify)
                        results.append(twin)
                        paired.add(id(twin))
                        copied_bytes += twin["size"]
                        copy_done_bytes += twin["size"]
                    copied_bytes += item["size"]
                    copy_done_bytes += item["size"]
                    item["verification"] = verify
                    problem = _verify_moved(dst, item["size"])

                if problem:
                    item["status"] = "failed"
                    item["message"] = problem
                    errors.append(f"{src.name}: {problem}")
                else:
                    item["status"] = "done"
                    item["message"] = "moved" if relocate else "copied"

            except Cancelled:
                cancelled = True
                item["status"] = "skipped"
                item["message"] = "Cancelled"
            except (OSError, shutil.Error) as e:
                item["status"] = "failed"
                item["message"] = str(e)
                errors.append(f"{src.name}: {e}")
            results.append(item)

    cancelled = cancelled or should_cancel()

    # Informal folders carry a "Clips-NN" tally of the clips they hold. Now that
    # the copy has finished, count what actually landed on disk and set that
    # exact count on the folder name — the authoritative version of the estimate
    # build_plan showed, applying the same rule as the standalone rename script
    # (scripts/renaming_informal_standalone.py). Only done on a clean run, so an
    # interrupted copy never stamps a folder with a half-filed count.
    if not cancelled and not errors:
        for target in plan.get("targets", []):
            if not _is_informal(target):
                continue
            staging = Path(target["staging_path"])
            if not staging.is_dir():
                continue
            final_name = naming.set_clips_count(staging.name, _count_clip_files(staging))
            final_path = staging.with_name(final_name)
            target["rename_from"] = staging.name
            target["rename_to"] = "" if final_name == staging.name else final_name
            target["session_path"] = str(final_path)
            target["session_folder"] = final_name
            for item in target.get("items", []):
                try:
                    rel = Path(item.get("dst", "")).relative_to(staging)
                except ValueError:
                    continue
                item["final_dst"] = str(final_path / rel)

    # Keep evidence of the filed clips if we lose power between the folder
    # rename and the next checkpoint on a volume with unstable directory IDs.
    if checkpoint and not cancelled and not errors:
        for target in plan.get("targets", []):
            if target.get("rename_to"):
                for item in target["items"]:
                    item["filed_id"] = identity(Path(item["dst"]))

    # The folder rename happens last, and only if every file landed. Renaming
    # first would invalidate the source paths of anything living inside it, and
    # renaming after a failure would label an incomplete folder as finished.
    if checkpoint:
        checkpoint()
    renames = []
    for target in plan.get("targets", []):
        if not target.get("rename_to"):
            continue
        staging = Path(target["staging_path"])
        final = Path(target["session_path"])
        record = {"role": target.get("role"), "source": target.get("source_root"),
                  "from": target.get("rename_from"),
                  "to": target.get("rename_to"), "done": False, "message": "",
                  # Full paths, so Rename now can finish it later without a new copy.
                  "from_path": str(staging), "to_path": str(final), "locked": False}
        if cancelled or errors:
            record["message"] = ("Left as-is: the copy did not finish cleanly, so the "
                                 "folder keeps its original name.")
        elif not staging.exists():
            record["message"] = "Source folder no longer exists"
            errors.append(record["message"])
        elif staging == final:
            record["done"] = True
        elif final.exists():
            record["message"] = f"“{final.name}” already exists — renamed nothing."
            errors.append(record["message"])
        else:
            try:
                _session_rename(target, staging, final)
                record["done"] = True
            except OSError as e:
                record["locked"] = isinstance(e, PermissionError) or getattr(e, "winerror", None) in (5, 32)
                record["message"] = (f"Could not rename the session folder: {e}" if not record["locked"] else
                                     "The session folder is open in another program, so it keeps its old name. "
                                     "Close what has it open, then press Rename now.")
                errors.append(record["message"])
        renames.append(record)

    # Report the post-rename location, which is what the operator will look for.
    # Key by source path, not role — two drives can share a codec role, and only
    # the one whose folder actually renamed should have its items relocated.
    renamed_sources = {r.get("from_path") for r in renames if r["done"]}
    for target in plan.get("targets", []):
        if target.get("staging_path") not in renamed_sources:
            continue
        for item in target.get("items", []):
            if item.get("final_dst"):
                item["dst"] = item["final_dst"]

    for target in plan.get("targets", []):
        for match in target.get("existing_matches", []):
            if not match.get("skipped"):
                continue
            dst = Path(match["dst"])
            # An existing lone clip can be renumbered when more clips join it.
            for item in target["items"]:
                if Path(item["src"]) == dst and item.get("verification") == "relocated":
                    dst = Path(item["dst"])
                    break
            else:
                if target.get("staging_path") in renamed_sources:
                    dst = Path(target["session_path"]) / dst.relative_to(target["staging_path"])
            match["final_dst"] = str(dst)
            results.append(dict(match, dst=str(dst), kind="clip", status="skipped",
                                verification="hash", message="Already present and confirmed"))
    ok = sum(1 for i in results if i["status"] == "done")
    return {
        "completed": not cancelled and not errors,
        "verify": verify,
        "cancelled": cancelled,
        "copied": ok,
        "skipped": sum(1 for i in results if i["status"] == "skipped" and i.get("message") != "Cancelled"),
        "failed": sum(1 for i in results if i["status"] == "failed"),
        "bytes": done_bytes,
        "copied_bytes": copied_bytes,
        "copy_seconds": round(copy_seconds, 1),
        "rate_bps": round(copied_bytes / copy_seconds) if copy_seconds > 0.05 else 0,
        "seconds": round(time.time() - started, 1),
        "renames": renames,
        "errors": errors,
        "items": results,
    }


def _verify_moved(dst: Path, expected: int) -> str | None:
    """Confirm a same-volume move actually produced the file it promised."""
    try:
        size = dst.stat().st_size
    except OSError as e:
        return f"Moved file is missing: {e}"
    return None if size == expected else \
        f"Moved file is {size} bytes, expected {expected}"


def suggest_cam_groups(files: list[dict], gap_minutes: float = 45.0) -> dict:
    """A starting point for the manual cam assignment.

    Files are grouped by resolution + fps + codec first (different bodies
    usually differ in at least one), and each group is offered as a cam. The
    operator still confirms or reshuffles everything in the GUI.
    """
    groups: dict[str, list[dict]] = {}
    for f in files:
        key = f"{f.get('width')}x{f.get('height')}@{f.get('fps')}/{f.get('video_codec')}"
        groups.setdefault(key, []).append(f)
    ordered = sorted(groups.items(), key=lambda kv: -len(kv[1]))
    return {
        "groups": [
            {"cam": i + 1, "signature": key,
             "files": sorted(v, key=lambda f: f.get("mtime") or 0)}
            for i, (key, v) in enumerate(ordered)
        ],
        "basis": "resolution + frame rate + codec",
    }


def group_by_date(files: list[dict], session_date: str | None = None) -> dict:
    """Bucket files by the day they were last modified.

    The session folder already states its shoot date, so the files written on
    that day are almost certainly the ones belonging to it. This does not filter
    anything — it reports the buckets and flags the matching one, leaving the
    operator to accept the suggestion or ignore it.
    """
    buckets: dict[str, dict] = {}
    for f in files:
        day = f.get("shoot_date")
        if not day:
            continue
        b = buckets.setdefault(day, {"date": day, "count": 0, "bytes": 0,
                                     "duration": 0.0, "paths": []})
        b["count"] += 1
        b["bytes"] += f.get("size") or 0
        b["duration"] += f.get("duration") or 0.0
        b["paths"].append(f["path"])

    for b in buckets.values():
        b["is_session_date"] = session_date is not None and b["date"] == session_date

    ordered = sorted(buckets.values(), key=lambda b: b["date"])
    matching = next((b for b in ordered if b["is_session_date"]), None)

    # The busiest day is a reasonable guess only when the folder states no date at
    # all. If it states one and nothing on the drive matches, that mismatch is the
    # useful signal — quietly proposing a different day's shoot would hide it.
    fallback = None
    if ordered and not matching and session_date is None:
        fallback = max(ordered, key=lambda b: b["count"])

    pick = matching or fallback
    if matching:
        basis = "the session date stated in the folder name"
    elif fallback:
        basis = "the busiest day, since the folder states no date"
    elif session_date:
        basis = (f"nothing on this source was modified on {session_date}, "
                 f"the date the folder states — check you have the right drive, "
                 f"or choose a day below")
    else:
        basis = ""

    return {
        "session_date": session_date,
        "dates": [{k: v for k, v in b.items() if k != "paths"} for b in ordered],
        "suggested": (pick or {}).get("paths", []),
        "suggested_date": (pick or {}).get("date"),
        "suggestion_basis": basis,
        "matched_session_date": matching is not None,
        "date_mismatch": bool(session_date and ordered and not matching),
        "other_count": sum(b["count"] for b in ordered
                           if not pick or b["date"] != pick["date"]),
    }
