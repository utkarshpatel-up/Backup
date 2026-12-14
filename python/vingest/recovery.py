"""Durable approved plans. On restart reconcile moves against file identities."""
import json
import os
from pathlib import Path
from uuid import UUID

from .integrity import identity, temp_prefix


def pending(directory):
    return [json.loads(path.read_text(encoding="utf8"))
            for path in sorted(Path(directory).glob("*.json"), key=lambda p: p.stat().st_mtime,
                               reverse=True)]


def journal_path(directory, key):
    return Path(directory) / (UUID(key).hex + ".json")


def checkpoint(path, plan, context):
    path.parent.mkdir(exist_ok=True, parents=True)
    tmp = path.with_suffix(".tmp")
    with tmp.open("w", encoding="utf8") as f:
        json.dump(dict(plan=plan, context=context), f, ensure_ascii=False)
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)


def capture(plan):
    """Bind the preview to the source files and destination volumes it showed."""
    for target in plan["targets"]:
        staging = Path(target.get("staging_path") or target["session_path"])
        anchor = next(p for p in (staging, *staging.parents) if p.is_dir())
        target.update(anchor=str(anchor), volume=identity(anchor)[0])
        if staging.is_dir():
            target["folder_id"] = identity(staging)[:2]
        for item in target["items"]:
            item["source_id"] = identity(Path(item["src"]))
    return plan


def prepare(plan):
    """Fail before writing if a card, destination or partial move changed."""
    for target in plan["targets"]:
        staging = Path(target.get("staging_path") or target["session_path"])
        final = Path(target["session_path"])
        if target.get("folder_id") and not staging.exists():
            if not final.is_dir() or identity(final)[:2] != target["folder_id"]:
                raise ValueError(f"Restore the original session folder or drive: {staging}")
            target.update(staging_path=str(final), rename_to="", rename_from=final.name)
            for item in target["items"]:
                item["dst"] = item.get("final_dst") or str(final / Path(item["dst"]).relative_to(staging))
            for match in target.get("existing_matches", []):
                match["dst"] = str(final / Path(match["dst"]).relative_to(staging))
            staging = final
        if target.get("folder_id") and identity(staging)[:2] != target["folder_id"]:
            raise ValueError(f"Destination folder changed: {staging}")
        if "anchor" not in target:
            anchor = next(p for p in (staging, *staging.parents) if p.is_dir())
            target.update(anchor=str(anchor), volume=identity(anchor)[0])
        mount = staging if staging.is_dir() else Path(target["anchor"])
        if not mount.is_dir() or identity(mount)[0] != target["volume"]:
            raise ValueError(f"Reconnect destination: {target['anchor']}")
        for item in target["items"]:
            src, dst = Path(item["src"]), Path(item["dst"])
            if src.is_file():
                current = identity(src)
                if current != item.setdefault("source_id", current) or src.stat().st_size != item["size"]:
                    raise ValueError(f"Source changed: {src}")
            elif not (item.get("relocating") and dst.is_file()
                      and identity(dst) == item.get("source_id")):
                raise ValueError(f"Reconnect original source: {src}")

def clean_interrupted(plan):
    """Only remove private transfer scratch files from this journal's destinations."""
    UUID(plan["run_id"])
    folders = {Path(i["dst"]).parent for t in plan["targets"] for i in t["items"]}
    for folder in folders:
        for part in folder.glob(temp_prefix(plan) + "????????.vingest-part"):
            if part.is_file() and not part.is_symlink():
                part.unlink()
