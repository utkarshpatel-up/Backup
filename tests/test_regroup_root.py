"""Informal: clips filed in the session folder itself (one camera) move into
Cam-01 when a later backup files clips into a camera folder."""

import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "python"))

from vingest import ingest  # noqa: E402

SPEC = {"role": "informal", "masters": [], "allow_no_master": True, "rename_camera_clips": True,
        "direct_camera_folders": True}


def clip(p, t):
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(b"x" * (t % 7 + 1))
    os.utime(p, (t, t))
    return p


def session_with_root_clips(tmp_path, n):
    s = tmp_path / "DEST" / "2636 Dt-03 Dec 2026" / f"Ahmedabad Drama Dt-03-Dec-26 Clips-{n:02d}"
    # Filed earlier with one camera: in the session folder, numbered by recording time.
    for i in range(1, n + 1):
        clip(s / f"Ahmedabad Drama Clip-{i:03d}.MOV", 1000 + i)
    return s


def new_card(tmp_path, n, t0=5000, card="CARD"):
    return [str(clip(tmp_path / card / f"DSC_{6140 + i}.MOV", t0 + i)) for i in range(n)]


def names(folder):
    return sorted(str(p.relative_to(folder)) for p in folder.rglob("*") if p.is_file())


def plan_for(tmp_path, session, cams):
    return ingest.build_plan({"mode": "copy", "targets": [{
        **SPEC, "source_root": str(tmp_path / "CARD"), "dest_root": str(session.parent.parent),
        "session_source": str(session), "cams": cams}]})


def test_a_second_camera_moves_the_root_clips_into_cam_01(tmp_path):
    s = session_with_root_clips(tmp_path, 3)
    plan = plan_for(tmp_path, s, {"2": new_card(tmp_path, 2)})
    t = plan["targets"][0]
    moves = [i for i in t["items"] if i["kind"] == "regroup"]
    assert [(i["original_name"], Path(i["dst"]).name) for i in moves] == [
        ("Ahmedabad Drama Clip-001.MOV", "Cam-01 Ahmedabad Drama Clip-001.MOV"),
        ("Ahmedabad Drama Clip-002.MOV", "Cam-01 Ahmedabad Drama Clip-002.MOV"),
        ("Ahmedabad Drama Clip-003.MOV", "Cam-01 Ahmedabad Drama Clip-003.MOV")]
    assert t["session_folder"].endswith("Clips-05")
    r = ingest.execute_plan(plan)
    assert r["failed"] == 0
    final = s.parent / t["session_folder"]
    assert names(final) == sorted([
        os.path.join("Cam-01", f"Cam-01 Ahmedabad Drama Clip-00{i}.MOV") for i in (1, 2, 3)] + [
        os.path.join("Cam-02", f"Cam-02 Ahmedabad Drama Clip-00{i}.MOV") for i in (1, 2)])
    assert [i["message"] for i in r["items"] if i["kind"] == "regroup"] == ["moved"] * 3


def test_a_lone_root_clip_becomes_cam_01_clip_001(tmp_path):
    s = tmp_path / "DEST" / "2630 Dt-22 Nov 2026" / "Anand JJ Darshan Dt-22-Nov-26"
    clip(s / "Anand JJ Darshan.MOV", 1000)            # the session's only clip: no number
    plan = plan_for(tmp_path, s, {"2": new_card(tmp_path, 1)})
    assert ingest.execute_plan(plan)["failed"] == 0
    final = s.parent / plan["targets"][0]["session_folder"]
    assert names(final) == [os.path.join("Cam-01", "Cam-01 Anand JJ Darshan Clip-001.MOV"),
                            os.path.join("Cam-02", "Cam-02 Anand JJ Darshan Clip-001.MOV")]


def test_more_clips_into_root_move_nothing(tmp_path):
    s = session_with_root_clips(tmp_path, 2)
    plan = plan_for(tmp_path, s, {"0": new_card(tmp_path, 1)})
    assert not [i for i in plan["targets"][0]["items"] if i["kind"] == "regroup"]
    assert ingest.execute_plan(plan)["failed"] == 0
    final = s.parent / plan["targets"][0]["session_folder"]
    assert names(final) == [f"Ahmedabad Drama Clip-00{i}.MOV" for i in (1, 2, 3)]


def test_new_cam_01_clips_follow_the_moved_ones(tmp_path):
    # The first camera's later card: its new clips come after the ones already filed.
    s = session_with_root_clips(tmp_path, 2)
    plan = plan_for(tmp_path, s, {"1": new_card(tmp_path, 2), "2": new_card(tmp_path, 1, 9000, "CARD2")})
    assert ingest.execute_plan(plan)["failed"] == 0
    final = s.parent / plan["targets"][0]["session_folder"]
    cam1 = sorted(p.name for p in (final / "Cam-01").iterdir())
    assert cam1 == [f"Cam-01 Ahmedabad Drama Clip-00{i}.MOV" for i in (1, 2, 3, 4)]
    assert sorted(p.name for p in (final / "Cam-02").iterdir()) == ["Cam-02 Ahmedabad Drama Clip-001.MOV"]
    assert not [p for p in final.iterdir() if p.is_file()], "nothing left loose in the session folder"
    # The moved (older) clips kept their order and came first.
    assert (final / "Cam-01" / "Cam-01 Ahmedabad Drama Clip-001.MOV").stat().st_mtime == 1001
