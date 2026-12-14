import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from vingest import compare, ingest, server
from vingest.hashing import quick_digest


def plan_for(root, mode="balanced"):
    src = root / "card.mov"
    src.write_bytes(b"good")
    targets = []
    for label in ("A", "B"):
        folder = root / label
        folder.mkdir()
        targets.append(dict(role="prores", source_root=str(folder), session_path=str(folder),
                            items=[dict(src=str(src), dst=str(folder / "clip.mov"),
                                        kind="clip", size=4)]))
    return dict(verify=mode, targets=targets)


@pytest.mark.parametrize("mode", ["size", "balanced", "hash"])
@pytest.mark.parametrize("old", [b"bad!", b"unrelated"])
def test_conflict_never_overwrites_or_passes(tmp_path, mode, old):
    plan = plan_for(tmp_path, mode)
    dst = tmp_path / "A/clip.mov"
    dst.write_bytes(old)
    result = ingest.execute_plan(plan)
    assert result["failed"] and not result["completed"]
    assert dst.read_bytes() == old


def test_middle_sample(tmp_path):
    f = tmp_path / "a"
    f.write_bytes(b"000000000")
    before = quick_digest(f, 2)
    f.write_bytes(b"000010000")
    assert quick_digest(f, 2) != before


def test_incomplete_scans(tmp_path):
    plan_for(tmp_path)
    assert not server.m_deep_verify(dict(roots=[str(tmp_path), str(tmp_path/"missing")]), 1)["ok"]
    assert not compare.deep_verify([])["ok"]
    assert not compare.compare([dict(cancelled=True, files={})]*2)["ok"]


def test_partial_rename_manifest(tmp_path):
    targets = []
    for n in ("a", "b"):
        root = tmp_path / n
        (root/"old").mkdir(parents=True)
        targets.append(dict(role="prores", source_root=str(root), staging_path=str(root/"old"),
                            session_path=str(root/"new"), rename_to="new", items=[]))
    (root/"new").mkdir()
    result = server.m_execute_plan(dict(plan=dict(targets=targets)), 1)
    assert not result["completed"]
    assert not list((root/"new").iterdir())
    assert list((root/"old").rglob("*.json"))


@pytest.mark.parametrize("mode", ["size", "balanced", "hash"])
def test_two_volume_stream(tmp_path, monkeypatch, mode):
    from vingest import integrity
    plan = plan_for(tmp_path, mode)
    monkeypatch.setattr(ingest, "_same_volume", lambda *_: False)
    reads = []
    real = integrity.digest
    def record(path, cancel):
        reads.append(path)
        return real(path, cancel)
    monkeypatch.setattr(integrity, "digest", record)
    result = ingest.execute_plan(plan)
    assert result["completed"] and result["copied_bytes"] == 8
    assert len(reads) == (2 if mode == "hash" else 0)
    assert all(p.name.endswith(".vingest-part") for p in reads)
    assert [p.read_bytes() for p in tmp_path.glob("*/clip.mov")] == [b"good", b"good"]
    assert (tmp_path/"card.mov").exists()


def test_bad_hash_does_not_publish(tmp_path, monkeypatch):
    from vingest import integrity
    plan = plan_for(tmp_path, "hash")
    monkeypatch.setattr(integrity, "digest", lambda *_: "bad")
    result = ingest.execute_plan(plan)
    assert result["failed"] == 2
    assert not list(tmp_path.glob("*/*"))


def test_cancel_both_writers(tmp_path):
    from vingest.integrity import Copier, Cancelled
    plan_for(tmp_path)
    with pytest.raises(Cancelled):
        Copier("hash").copy(tmp_path/"card.mov", tmp_path/"A/clip.mov", lambda n: None,
                            lambda: True, tmp_path/"B/clip.mov")
    assert not list(tmp_path.glob("*/*"))


def test_restart_after_partial_folder_rename(tmp_path, monkeypatch):
    from uuid import uuid4
    plan = plan_for(tmp_path, "hash")
    plan["run_id"] = uuid4().hex
    for t in plan["targets"]:
        t["staging_path"] = t["session_path"]
        t["session_path"] += "-final"
        t["rename_to"] = Path(t["session_path"]).name
        t["items"][0]["final_dst"] = str(Path(t["session_path"])/"clip.mov")
    journal = str(tmp_path / "journal")
    real = ingest.rename_retrying
    def crash(src, dest):
        real(src, dest)
        raise RuntimeError("simulated crash")
    monkeypatch.setattr(ingest, "rename_retrying", crash)
    with pytest.raises(RuntimeError):
        server.m_execute_plan(dict(plan=plan, journal_dir=journal), 42)
    monkeypatch.setattr(ingest, "rename_retrying", real)
    pending, = server.m_pending_backups(dict(journal_dir=journal), 43)
    result = server.m_execute_plan(dict(**pending, journal_dir=journal), 44)
    assert result["completed"] and result["skipped"] == 2
    assert not server.m_pending_backups(dict(journal_dir=journal), 45)
    for label in ("A", "B"):
        assert (tmp_path/f"{label}-final"/"clip.mov").read_bytes() == b"good"
        assert not (tmp_path/label).exists()


def test_equal_size_unrelated_clips_are_planned(tmp_path):
    src = tmp_path/"card.MP4"
    src.write_bytes(b"new!")
    spec = dict(targets=[dict(role="informal", source_root=str(tmp_path),
        dest_root=str(tmp_path/"out"), session_name="01 Event Dt-12-06-25",
        allow_no_master=True, rename_camera_clips=True, skip_existing_by_size=True,
        cams={"1": [str(src)]})])
    target = ingest.build_plan(spec)["targets"][0]
    folder = Path(target["items"][0]["dst"]).parent
    folder.mkdir(parents=True)
    (folder/"old.MP4").write_bytes(b"old!")
    plan = ingest.build_plan(spec)
    assert plan["verify"] == "balanced"
    assert not plan["targets"][0]["existing_matches"]
    assert plan["item_count"] == 1


def test_resume_only_cleans_own_scratch_files(tmp_path):
    from uuid import uuid4
    from vingest import recovery, integrity
    plan = plan_for(tmp_path)
    plan["run_id"] = uuid4().hex
    root = tmp_path / "A"
    other = root / ".av-another-run.vingest-part"
    other.write_bytes(b"unrelated")
    part = root / (integrity.temp_prefix(plan) + "abcdefgh.vingest-part")
    part.write_bytes(b"tmp")
    recovery.clean_interrupted(plan)
    assert other.exists() and not part.exists()


def test_replaced_card_rejected_before_first_write(tmp_path):
    from vingest import recovery
    plan = recovery.capture(plan_for(tmp_path))
    card = tmp_path/"card.mov"
    card.rename(tmp_path/"old.mov")
    card.write_bytes(b"diff")
    with pytest.raises(ValueError, match="Source changed"):
        recovery.prepare(plan)
    assert not list(tmp_path.glob("*/*"))


def test_disappearing_destination_cannot_redirect_next_move(tmp_path, monkeypatch):
    from uuid import uuid4
    from vingest import recovery
    plan = plan_for(tmp_path)
    target = plan["targets"][0]
    plan.update(targets=[target], run_id=uuid4().hex)
    root = tmp_path / "A"
    next_clip = tmp_path / "next.mov"
    next_clip.write_bytes(b"safe")
    target["items"].append(dict(src=str(next_clip), dst=str(root/next_clip.name),
                                size=4, kind="clip"))
    recovery.capture(plan)
    disconnected = tmp_path / "disconnected"
    def progress(event):
        if event.get("current") == next_clip.name and not disconnected.exists():
            root.rename(disconnected)
            root.mkdir()  # The path still exists, but now points elsewhere.
    monkeypatch.setattr(server, "_progress", lambda req: progress if req == 91 else None)
    args = dict(plan=plan, journal_dir=str(tmp_path/"journal"))
    result = server.m_execute_plan(args, 91)
    assert not result["completed"]
    assert not list(root.iterdir())
    assert next_clip.read_bytes() == b"safe"
    root.rmdir()
    disconnected.rename(root)
    assert server.m_execute_plan(args, 92)["completed"]


def test_exclusive_publish_preserves_late_collision(tmp_path):
    from vingest.integrity import publish
    src, dst = tmp_path / "source", tmp_path / "destination"
    src.write_bytes(b"source")
    dst.write_bytes(b"other")
    with pytest.raises(FileExistsError):
        publish(src, dst)
    assert src.read_bytes() == b"source" and dst.read_bytes() == b"other"
