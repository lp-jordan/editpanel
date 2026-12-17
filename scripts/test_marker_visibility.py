#!/usr/bin/env python3
"""Hide / show cut-through markers, and blue comment markers, on a fake Resolve.
Run: python3 scripts/test_marker_visibility.py"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from helper import resolve_helper as rh
from helper.commands import ct_marker_visibility as mv
from helper.commands.sync_comment_markers import handle_sync_comment_markers as pull

T0 = 86400


class Media:
    def __init__(self, uid): self.uid = uid
    def GetUniqueId(self): return self.uid
    def GetName(self): return self.uid


class Item:
    def __init__(self, a, b, src, media="MC"): self.a, self.b, self.src, self.m = a, b, src, Media(media)
    def GetStart(self): return T0 + self.a
    def GetEnd(self): return T0 + self.b
    def GetSourceStartFrame(self): return float(self.src)
    def GetSourceEndFrame(self): return float(self.src + self.b - self.a)
    def GetMediaPoolItem(self): return self.m


class Timeline:
    def __init__(self, uid, items=(), kind="video"):
        self.uid, self.items, self.kind, self.marks, self.refuse = uid, list(items), kind, {}, False
    def GetUniqueId(self): return self.uid
    def GetName(self): return self.uid
    def GetStartFrame(self): return T0
    def GetSetting(self, _k): return "24"
    def GetItemListInTrack(self, kind, _i): return list(self.items) if kind == self.kind else []
    def GetMarkers(self): return {f: dict(m) for f, m in self.marks.items()}
    def DeleteMarkerAtFrame(self, f): return self.marks.pop(f, None) is not None

    def DeleteMarkerByCustomData(self, cd):
        f = next((f for f, m in self.marks.items() if m["customData"] == cd), None)
        return f is not None and self.DeleteMarkerAtFrame(f)

    def AddMarker(self, f, color, name, note, duration, custom=""):
        if self.refuse or f in self.marks:
            return False
        self.marks[f] = {"color": color, "name": name, "note": note, "duration": float(duration), "customData": custom}
        return True


class Project:
    def __init__(self, *tls): self.tls = list(tls)
    def GetUniqueId(self): return "proj/1"
    def GetName(self): return "P"
    def GetTimelineCount(self): return len(self.tls)
    def GetTimelineByIndex(self, i): return self.tls[i - 1]
    def GetCurrentTimeline(self): return self.tls[-1]


def run(action, **kw):
    return mv.handle_ct_marker_visibility({"action": action, "dir": D, "project_uid": "proj/1", **kw})


def fresh():
    tl = Timeline("A", [Item(0, 100, 1000), Item(100, 200, 1500), Item(200, 300, 2000)])
    tl.AddMarker(50, "Red", "Word cut off", "cuts \"so\"", 1, "cut-through-check")
    tl.AddMarker(120, "Yellow", "Retake replaced + Volume jump", "an earlier take", 1)          # a build before tags
    tl.AddMarker(250, "Purple", "Repeat removed", "\"the\" taken out", 1, "cut-through")
    tl.AddMarker(60, "Blue", "Sam", "louder here", 24, "lpos:c1")
    tl.AddMarker(70, "Red", "Marker 1", "my own", 1)
    tl.AddMarker(80, "Green", "Check", "my own too", 1)
    return tl


D = tempfile.mkdtemp()
tl = rh_tl = fresh()
rh.project = Project(Timeline("empty"), tl)
before = tl.GetMarkers()

# off: only cut-through's go; on: exactly what was there
assert run("state", find_current=True) == {"project_uid": "proj/1", "count": 2, "current": 2, "markers": 0, "timelines": 0}
assert run("hide", index=1) == {"hidden": 0, "failed": 0}
assert run("hide", index=2) == {"hidden": 3, "failed": 0}
assert sorted(tl.marks) == [60, 70, 80]
assert run("state")["markers"] == 3
assert run("show", index=2) == {"shown": 3, "dropped": 0, "failed": 0}
assert tl.GetMarkers() == before and run("state")["markers"] == 0 and os.listdir(D) == []

# edits while hidden: 20 frames ripple-deleted from the first clip's head, the second clip cut out
run("hide", index=2)
tl.items = [Item(0, 80, 1020), Item(80, 180, 2000)]
assert run("show", index=2) == {"shown": 2, "dropped": 1, "failed": 0}
assert tl.marks[30]["name"] == "Word cut off" and tl.marks[130]["name"] == "Repeat removed"

# a small trim over the marked frame: the nearest edge
tl = rh.project.tls[1] = fresh()
run("hide", index=2)
tl.items = [Item(0, 45, 1000), Item(45, 145, 1500), Item(145, 245, 2000)]
run("show", index=2)
assert tl.marks[44]["name"] == "Word cut off" and tl.marks[65]["name"].startswith("Retake")

# the multicam swapped for another: markers keep their frames; a comment on the frame → the next one
tl = rh.project.tls[1] = fresh()
run("hide", index=2)
tl.items = [Item(0, 300, 0, "MC2")]
tl.AddMarker(250, "Blue", "Sam", "x", 1, "lpos:c2")
assert run("show", index=2)["shown"] == 3 and tl.marks[251]["name"] == "Repeat removed"

# narration (no picture): the sound is the footage
tl = rh.project.tls[1] = Timeline("N", [Item(0, 100, 500), Item(100, 200, 900)], "audio")
tl.AddMarker(150, "Red", "Check", "listen", 1, "cut-through")
run("hide", index=2)
tl.items = [Item(0, 100, 900)]
run("show", index=2)
assert list(tl.marks) == [50]

# Resolve refuses: the markers stay saved, a second Show puts them back
tl = rh.project.tls[1] = fresh()
run("hide", index=2)
tl.refuse = True
assert run("show", index=2) == {"shown": 0, "dropped": 0, "failed": 3} and run("state")["markers"] == 3
tl.refuse = False
assert run("show", index=2)["shown"] == 3 and tl.GetMarkers() == before

# a crash after saving, before deleting: nothing doubled
run("hide", index=2)
tl.marks = before
assert run("show", index=2) == {"shown": 0, "dropped": 0, "failed": 0} and tl.marks == before

# Check ran again while hidden: its new markers replace its old ones
tl = rh.project.tls[1] = fresh()
run("hide", index=2)
tl.AddMarker(55, "Red", "Cue kept", "new", 1, "cut-through-check")
assert run("show", index=2)["shown"] == 2 and 50 not in tl.marks and 55 in tl.marks

# a timeline deleted while hidden is forgotten; another project is refused
run("hide", index=2)
rh.project = Project(Timeline("empty"))
assert run("finish") == {"gone": 1} and run("state")["markers"] == 0
try:
    mv.handle_ct_marker_visibility({"action": "hide", "dir": D, "project_uid": "other", "index": 1})
    raise AssertionError("another project was accepted")
except RuntimeError:
    pass

# the save can't be read: an error, not "nothing hidden"
open(os.path.join(D, "proj_1.json"), "w").write("{")
try:
    run("state")
    raise AssertionError("a broken save was read as empty")
except ValueError:
    pass

# comments: blue, an old red one recoloured where it sits, a taken frame → the next
tl = Timeline("C")
tl.AddMarker(33, "Red", "Sam", "edited note", 12, "lpos:old")
tl.AddMarker(48, "Red", "Word cut off", "x", 1, "cut-through-check")
rh.project = Project(tl)
out = pull({"timeline_uid": "C", "fps": 24, "target_comments": [
    {"commentId": "old", "timestamp_s": 0, "name": "Sam", "note": "n"},
    {"commentId": "new", "timestamp_s": 2, "name": "Kim", "note": "n"}]})
assert tl.marks[33] == {"color": "Blue", "name": "Sam", "note": "edited note", "duration": 12.0, "customData": "lpos:old"}
assert tl.marks[48]["color"] == "Red" and tl.marks[49]["customData"] == "lpos:new" and tl.marks[49]["color"] == "Blue"
assert out["placed"] == [{"commentId": "new", "frame": 49}] and not out["skipped"] and out["kept"] == [{"commentId": "old", "frame": 33}]
print("marker visibility: all passed")
