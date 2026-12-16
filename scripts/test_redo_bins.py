#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""A Redo's Build adds only what's missing, beside the first run (Jason Huggins, 2026-12-16: every bin was
made again). Runs headless_media.py's import on a fake media pool. Run: python3 scripts/test_redo_bins.py"""
import json
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
CT = os.path.join(HERE, "..", "cut_through")


def load(script, main, **settings):
    src = os.path.abspath(os.path.join(CT, script))
    g = {"__name__": "test", "__file__": src, **settings}
    exec(open(src, encoding="utf-8").read().split("\ntry:\n    main()")[0], g)
    return g


class Clip:
    def __init__(self, name, kind="Video", path="", tc=""):
        self.name, self.p = name, {"Type": kind, "File Path": path, "Start TC": tc}

    def GetName(self): return self.name
    def GetUniqueId(self): return str(id(self))
    def GetClipProperty(self, k): return self.p.get(k, "")
    def GetMetadata(self, _k): return ""
    def SetMetadata(self, *_a): return True

    def SetClipProperty(self, k, v):
        self.p[k] = v
        return True


class Folder:
    def __init__(self, name, clips=(), subs=()): self.name, self.clips, self.subs = name, list(clips), list(subs)
    def GetName(self): return self.name
    def GetUniqueId(self): return str(id(self))
    def GetClipList(self): return list(self.clips)
    def GetSubFolderList(self): return list(self.subs)


def tree(f, pre=""):
    out = []
    for s in f.subs:
        out += [pre + s.name] + tree(s, pre + s.name + " / ")
    return out


class Resolve:
    MULTICAM_ANGLE_SYNC_TIMECODE = MULTICAM_ANGLE_NAME_CAMERA = MULTICAM_DETECT_BY_CAMERA_NUMBER = 1

    def __init__(self, root): self.root, self.cur, self.imported = root, root, []
    def GetProjectManager(self): return self
    def GetCurrentProject(self): return self
    def GetMediaPool(self): return self
    def GetVersionString(self): return "fake"
    def GetName(self): return "P"
    def GetRootFolder(self): return self.root
    def GetCurrentFolder(self): return self.cur

    def SetCurrentFolder(self, f):
        self.cur = f
        return True

    def AddSubFolder(self, parent, name):
        f = Folder(name)
        parent.subs.append(f)
        self.cur = f
        return f

    def ImportMedia(self, paths):
        got = [Clip(os.path.basename(p), path=p, tc="00:00:00:00") for p in paths]
        self.cur.clips += got
        self.imported += paths
        return got

    def CreateMulticamClip(self, _clips, options):
        mc = Clip(options["name"], "Multicam")
        self.cur.clips.append(mc)
        return [mc]


def build(root, d, redo=True):
    """headless_media.main() on `root`; its multicam check is skipped."""
    files = {n: os.path.join(d, n) for n in ("A.MXF", "S.mp4", "MIC4.WAV")}
    for p in files.values():
        open(p, "w").close()
    day = {"source": "folder", "folder": os.path.join(d, "Shoot"), "multicam": "S_redo", "frame_sec": [1001, 24000], "start_tc": "01:00:00:00",
           "angles": [], "length_sec": 60,
           "picture_clips": [{"angle": "Camera 1", "path": files["A.MXF"], "from_sec": 0, "start_tc": "01:00:00:00", "file_tc": None},
                             {"angle": "Camera 6", "path": files["S.mp4"], "from_sec": 0, "start_tc": "01:00:00:00", "file_tc": "00:59:00:00"}],
           "mics": [{"take": "MT004", "path": files["MIC4.WAV"]}]}
    json.dump(day, open(os.path.join(d, "day_L.json"), "w"))
    rp = os.path.join(d, "redo_L.json")
    if redo:
        json.dump({"of": "S", "videos": []}, open(rp, "w"))
    elif os.path.exists(rp):
        os.remove(rp)
    if os.path.exists(os.path.join(d, "headless_L.json")):
        os.remove(os.path.join(d, "headless_L.json"))
    r = Resolve(root)
    g = load("headless_media.py", None, LABEL="L", OUT_DIR=d, resolve=r)
    xml = os.path.join(d, "x.fcpxml")
    open(xml, "w").close()
    g["export_multicam"] = lambda *a: ("1.10", xml, True)
    g["compare"] = lambda *a: []
    g["main"]()
    return r, files


def project(d, wrap=None, names=("FOOTAGE", "SEQUENCES")):
    p = lambda n: os.path.join(d, n)
    own = Clip("S.mp4", path=p("S.mp4"), tc="00:59:00:00")                       # the editor's own copy, file timecode
    run = Clip("S.mp4", path=p("S.mp4"), tc="01:00:00:00")
    main = [Folder(names[0], subs=[Folder("ATEM", [own]),
                                   Folder("Shoot", subs=[Folder("CAM 1", [Clip("A.MXF", path=p("A.MXF"), tc="01:00:00:00")]), Folder("CAM 6", [run])])]),
            Folder(names[1], [Clip("A1", "Timeline"), Clip("B1", "Timeline")], [Folder("MC", [Clip("S", "Multicam")])])]
    return Folder("Master", subs=[Folder(wrap, subs=main)] if wrap else main), own


with tempfile.TemporaryDirectory() as d:
    split = load("split_into_videos.py", None, OUT_DIR=d, RANGES="x", SEQ_BIN="MASTER / SEQUENCES")
    new = ["AUDIO", "AUDIO / MT004"]
    for wrap, names in ((None, ("FOOTAGE", "SEQUENCES")), ("Dec 9", ("FOOTAGE", "SEQUENCES")), (None, ("01 Footage", "02 Timelines"))):
        root, own = project(d, wrap, names)
        before = tree(root)
        r, files = build(root, d)
        at = (wrap + " / " if wrap else "") + names[0] + " / Shoot / "
        made = [x for x in tree(root) if x not in before]
        assert made == [at + x for x in new], (wrap, names, made)
        assert r.imported == [files["MIC4.WAV"]], r.imported
        seq = next(f for _, _, f in split["_common"]()._folders(root) if f.name == names[1])
        assert [c.name for c in seq.subs[0].clips] == ["S", "S_redo"]
        assert own.p["Start TC"] == "01:00:00:00"
        assert split["first_run_bin"](root, ["A1 redo", "B1 redo 2"]) is seq
        assert split["first_run_bin"](root, ["A1"]) is None
        if names[1] == "SEQUENCES":
            assert split["find_folder"](root, "MASTER / SEQUENCES") is seq
    print("✓ a Redo adds only the new audio, beside the first run, wherever the bins are and whatever they're called")

    # any other Build: a new shoot's footage under the project's FOOTAGE, also when the bins were moved
    from helper.commands.create_project_bins import DEFAULT_BINS_STRUCTURE, ensure_bins
    for wrap in (None, "Dec 9"):
        root = Folder("Master", subs=[Folder("FOOTAGE"), Folder("SEQUENCES", subs=[Folder("MC")])])
        if wrap:
            root = Folder("Master", subs=[Folder(wrap, subs=root.subs)])
        top = [f.name for f in root.subs]
        r = Resolve(root)
        ensure_bins(r, DEFAULT_BINS_STRUCTURE, lambda _m: None)
        build(root, d, redo=False)
        pre = wrap + " / " if wrap else ""
        assert pre + "FOOTAGE / Shoot / CAM 1" in tree(root) and pre + "EXPORT" in tree(root), tree(root)
        assert not wrap or [f.name for f in root.subs] == top, tree(root)
    print("✓ bins moved into another bin aren't made again at the top")

    # nothing of the first run left in the project: the usual places
    root = Folder("Master")
    build(root, d)
    assert "FOOTAGE / Shoot / AUDIO / MT004" in tree(root) and "SEQUENCES / MC" in tree(root), tree(root)
    print("✓ a Redo in an empty project still makes what it needs")
