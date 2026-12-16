#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Overnight Build's last step (cut_through/delete_original_mc.py) on a fake project: the original goes,
and MC ORIGINAL with it only when nothing is left in it. Run: python3 scripts/test_delete_original.py"""
import json
import os
import tempfile

SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "cut_through", "delete_original_mc.py")


class Clip:
    def __init__(self, name, uid):
        self.name, self.uid = name, uid

    def GetName(self):
        return self.name

    def GetUniqueId(self):
        return self.uid

    def GetClipProperty(self, _k):
        return "Multicam"


class Folder:
    def __init__(self, name, clips=(), subs=()):
        self.name, self.clips, self.subs = name, list(clips), list(subs)

    def GetName(self):
        return self.name

    def GetUniqueId(self):
        return "bin-" + self.name

    def GetClipList(self):
        return self.clips

    def GetSubFolderList(self):
        return self.subs


class Broken(Folder):
    """The clips read once (the walk), then Resolve stops answering for this bin."""
    reads = 0

    def GetClipList(self):
        self.reads += 1
        return self.clips if self.reads <= 1 else None


class Item:
    def __init__(self, mpi):
        self.mpi = mpi

    def GetMediaPoolItem(self):
        return self.mpi


class Timeline:
    def __init__(self, mpi):
        self.mpi = mpi

    def GetName(self):
        return "raw"

    def GetTrackCount(self, kind):
        return 1 if kind == "video" else 0

    def GetItemListInTrack(self, _kind, _k):
        return [Item(self.mpi)]


class Resolve:
    """resolve, project manager, project and media pool in one."""
    def __init__(self, root, timelines=()):
        self.root, self.timelines, self.current = root, list(timelines), root

    def GetProjectManager(self):
        return self

    GetCurrentProject = GetMediaPool = GetProjectManager

    def GetRootFolder(self):
        return self.root

    def GetCurrentFolder(self):
        return self.current

    def SetCurrentFolder(self, f):
        self.current = f
        return True

    def GetTimelineCount(self):
        return len(self.timelines)

    def GetTimelineByIndex(self, i):
        return self.timelines[i - 1]

    def DeleteClips(self, clips):
        for f in self.root.subs:
            f.clips = [c for c in f.clips if c not in clips]
        return True

    def DeleteFolders(self, folders):
        self.root.subs = [f for f in self.root.subs if f not in folders]
        return True


def run(extra=(), subs=(), used=False, kind=Folder):
    orig, copy = Clip("S1_original", "o"), Clip("S1", "c")
    archive = kind("MC ORIGINAL", [orig, *extra], subs)
    r = Resolve(Folder("Master", subs=[Folder("MC", [copy]), archive]), [Timeline(orig)] if used else [Timeline(copy)])
    r.current = archive
    with tempfile.TemporaryDirectory() as out:
        json.dump({"multicam": "S1", "id": "o", "ok": True}, open(os.path.join(out, "headless_L.json"), "w"))
        open(os.path.join(out, "cut_through_L.txt"), "w").write("done")
        g = {"__name__": "x", "__file__": os.path.abspath(SRC), "resolve": r, "LABEL": "L", "OUT_DIR": out}
        exec(compile(open(SRC, encoding="utf-8").read(), SRC, "exec"), g)
    return g["DELETED"], [f.name for f in r.root.subs], r.current.name


assert run() == (True, ["MC"], "Master")
assert run(extra=[Clip("S2_original", "x")]) == (True, ["MC", "MC ORIGINAL"], "MC ORIGINAL")      # another shoot's original
assert run(subs=[Folder("keep")]) == (True, ["MC", "MC ORIGINAL"], "MC ORIGINAL")
assert run(used=True) == (False, ["MC", "MC ORIGINAL"], "MC ORIGINAL")                            # original still in use
assert run(kind=Broken) == (True, ["MC", "MC ORIGINAL"], "MC ORIGINAL")                           # no answer: kept
print("✓ overnight Build: MC ORIGINAL goes with the original when empty; kept with anything in it, in use, or unreadable")
