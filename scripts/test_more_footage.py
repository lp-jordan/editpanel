#!/usr/bin/env python3
"""The ATEM's second folder ("<Session> 2"), whose files are named exactly like the first one's: Prep's Add new
footage scan and Redo, the missing-folder note, and the import into a bin that holds both (needs numpy + ffmpeg):
  python scripts/test_more_footage.py"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CT = os.path.join(HERE, "..", "cut_through")
sys.path.insert(0, CT)
import prepare_folder as pf  # noqa: E402

fails = 0


def check(name, ok, detail=""):
    global fails
    print(("ok   " if ok else "FAIL ") + name + (f" — {detail}" if detail and not ok else ""))
    fails += 0 if ok else 1


def clip(path, tc, seconds=8):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=24", "-f", "lavfi", "-i", "sine=frequency=440",
                    "-t", str(seconds), "-timecode", tc, "-c:v", "libx264", "-c:a", "aac", "-shortest", "-y", path], check=True)


with tempfile.TemporaryDirectory() as d:
    shoot, out = os.path.join(d, "Shoot"), os.path.join(d, "run")
    os.makedirs(out)
    clip(os.path.join(shoot, "A CAM", "a1.mov"), "10:00:00:00")
    clip(os.path.join(shoot, "A CAM", "a2.mov"), "10:02:00:00")
    for i in (1, 3, 6):                                  # the ATEM's clock is 10 frames ahead
        clip(os.path.join(shoot, "Sess", f"CAM {i}", f"Sess CAM {i} 01.mp4"), "10:00:00:10")

    def prep(label, redo=None):
        more = []
        if redo is not None:
            f = os.path.join(out, f"redo_{label}.json")
            json.dump(redo, open(f, "w"))
            more = [f"REDO={f}"]
        r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), f"FOLDER={shoot}", f"LABEL={label}", f"OUT_DIR={out}",
                            "PUNCH=0", "NO_MIXER=camera", "PICTURE_CHECK=0", "SOUND_CHECK=0", *more], capture_output=True, text=True)
        f = os.path.join(out, f"day_{label}.json")
        return (json.load(open(f)) if r.returncode == 0 else None), r.stdout + r.stderr

    first, log = prep("F")
    check("first run", first is not None, log[-900:])
    # as a run whose picture check worked: the ATEM moved onto the cards' clock, input 3 off
    first["picture_check"] = {"atem_offset": -10, "cards": {}, "still_inputs": [], "still": []}
    for p in first["picture_clips"]:
        if "Sess" in p["path"]:
            p["start_tc"], p["file_tc"] = "10:00:00:00", "10:00:00:10"
    first["picture_clips"] = [p for p in first["picture_clips"] if p["angle"] != "Camera 3"]
    first["atem"] = [{"input": n, "path": os.path.join(shoot, "Sess", f"CAM {n}", f"Sess CAM {n} 01.mp4"), "name": "x"} for n in (1, 3)]
    # the first run was on the PC
    pc = json.loads(json.dumps(first).replace(json.dumps(shoot)[1:-1], "N:\\\\Active\\\\Shoot"))
    for p in pc["picture_clips"] + pc["atem"]:
        p["path"] = p["path"].replace("/", "\\")

    day, log = prep("S", {"scan": True, "day": pc})
    check("scan: nothing new is said", day is None and "No new camera or ATEM footage" in log, log[-500:])
    for i in (1, 3, 6):
        clip(os.path.join(shoot, "Sess 2", f"CAM {i}", f"Sess CAM {i} 01.mp4"), "10:02:00:10")
    day, log = prep("S", {"scan": True, "day": pc})
    check("scan: ran", day is not None, log[-900:])
    if day:
        slate = sorted((os.path.relpath(p["path"], shoot), p["start_tc"]) for p in day["picture_clips"] if p["angle"] == "Camera 6")
        check("scan: both slates, each at its own time", slate == [("Sess 2/CAM 6/Sess CAM 6 01.mp4", "10:02:00:00"), ("Sess/CAM 6/Sess CAM 6 01.mp4", "10:00:00:00")], slate)
        check("scan: only the second folder is new", len(day["added"]) == 3 and {c["from"] for c in day["added"]} == {2880}, day["added"])
        check("scan: no sound read, no picked videos", day["mics"] == [] and "only" not in day and day["scan"] is True)
        check("scan: the first run's clock", day["start_tc"] == "10:00:00:00" and len(day["recordings"]) == 2, (day["start_tc"], day["recordings"]))
    # a Redo of the second recording takes the second folder's slate, not the first one's (5: the ATEM's sound lead)
    day, log = prep("R", {"day": pc, "videos": [{"from": 2880, "to": 3000, "name": "A2"}]})
    check("redo: ran", day is not None, log[-900:])
    if day:
        got = {os.path.relpath(p["path"], shoot): p["start_tc"] for p in day["picture_clips"]}
        check("redo: the second folder's slate at its own time", got.get("Sess 2/CAM 6/Sess CAM 6 01.mp4") == "10:02:00:05"
              and "Sess/CAM 6/Sess CAM 6 01.mp4" not in got, got)
    # the first folder renamed or moved since: still the same clips
    os.rename(os.path.join(shoot, "Sess"), os.path.join(shoot, "ATEM"))
    os.rename(os.path.join(shoot, "Sess 2"), os.path.join(d, "away"))
    day, log = prep("S", {"scan": True, "day": pc})
    check("scan: a moved folder isn't new footage", day is None and "No new camera" in log, log[-500:])

# the ATEM's clock slipped 63 frames before its second recording: the check just made places it, by the shared card
r = pf.Redo({"videos": [], "day": {"start_tc": "10:00:00:00", "frame_sec": [1, 24], "picture_clips": [], "picture_check": {"atem_offset": -10}}}, 24)
card = {"in_f": 5000, "atem": False, "known": {"in_f": 5000, "tc_fixed": False}}
late = {"in_f": 4974, "atem": True}                      # already moved by the new offset, -73
r.settle([card, late], -73)
check("settle: a slipped ATEM clock stays where the picture put it", late["in_f"] == 4974 and card["in_f"] == 5000, late)
late = {"in_f": 5047, "atem": True}
r.settle([late], -73)
check("settle: no shared card: the first run's offset", late["in_f"] == 5110, late)

# as test-more-footage.js
rows = lambda x: [(n, s) for n, secs in x.items() for s in secs]
lee = rows({1: [2422.6, 2242.4], 2: [2422.4, 2242.2], 3: [2422.9, 1741.7, 184.7]})
check("missing: the second ATEM folder", pf.atem_missing(lee, rows({1: [2422.5], 6: [2422.5]})) == {"n": 1, "minutes": 37})
check("missing: both folders there", pf.atem_missing(lee, rows({1: [2422.5, 2242.2], 6: [2422.5, 2242.2]})) is None)
check("missing: a camera that stopped part way", pf.atem_missing(rows({1: [5584.8], 4: [4378.9, 1193.2]}), rows({6: [5584.8]})) is None)
check("missing: a short one is a test", pf.atem_missing(rows({1: [1000, 200]}), rows({6: [1000]})) is None)
check("missing: nothing matches, nothing to say", pf.atem_missing(rows({1: [1000]}), rows({6: [3000]})) is None)


class Clip:
    def __init__(self, name, path): self.n, self.p = name, path
    def GetName(self): return self.n
    def SetName(self, n): self.n = n; return True
    def GetClipProperty(self, _k): return self.p


class Bin:
    def __init__(self, name, clips=(), subs=()): self.name, self.c, self.s = name, clips, subs
    def GetName(self): return self.name
    def GetClipList(self): return list(self.c)
    def GetSubFolderList(self): return list(self.s)


src = os.path.join(CT, "import_into_resolve.py")
g = {"__name__": "test", "__file__": os.path.abspath(src)}
exec(open(src, encoding="utf-8").read().split("\ntry:\n    main()")[0], g)
name = "Sess CAM 6 01.mp4"
old, new = Clip(name, r"N:\S\Sess\CAM 6\Sess CAM 6 01.mp4"), Clip(name, r"N:\S\Sess 2\CAM 6\Sess CAM 6 01.mp4")
root = Bin("Master", subs=[Bin("CAM 6", [old, new])])
mp = type("MP", (), {"GetRootFolder": lambda self: root})()
want = {name: {g["_norm"](new.p)}}
folders, notes = g["source_bins"](mp, want)
check("import: a same-named clip in the bin doesn't stop the build", len(folders) == 1 and notes and not any(n.startswith("✗") for n in notes), notes)
by_path, undo = g["tag_takes"](mp, folders, want)
check("import: only the wanted clip gets a name of its own", old.n == name and new.n != name and by_path == {g["_norm"](new.p): new.n}, (old.n, new.n))
check("import: and gets it back", undo == [(new, name)] and g["real_name"](new.n) == name)

print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
