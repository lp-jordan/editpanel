#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Cut-through Sync only, offline (needs numpy + ffmpeg):  python scripts/test_sync_only.py
1. the timecoded mic copies (stamp_mics.py), checked by reading the mixer's own timecode track back from a copy
2. Prep from a fake shoot with SYNC_ONLY=1   3. Build (headless_media.py + sync_build.py) on a fake Resolve."""
import json
import os
import struct
import subprocess
import sys
import tempfile
from fractions import Fraction
from urllib.parse import quote

import numpy as np

CT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "cut_through")
sys.path.insert(0, CT)
import ltc  # noqa: E402
import stamp_mics  # noqa: E402

FD, SR, T0 = Fraction(1001, 24000), 48000, 864000        # 10:00:00:00


def time_ref(path):
    b = open(path, "rb").read(700)
    at = b.index(b"bext") + 8 + 256 + 32 + 32 + 10 + 8
    lo, hi = struct.unpack("<II", b[at:at + 8])
    return lo + (hi << 32)


def reads_right(path, start, fd=FD):
    """Every decoded frame of a copied timecode track is the frame its place in the file says. → worst error (frames), count"""
    w = ltc.Wav(path)
    spf = float(fd) * w.rate
    got = ltc.decode(w.read(0, w.frames), fd, w.rate, 0)
    err = [abs((start + pos / spf) - f) for pos, f in got]
    return sorted(err), len(got)


# ── 1. copies ──
with tempfile.TemporaryDirectory() as d:
    for fd, speed, name in ((FD, 1.0, "23.976"), (Fraction(1001, 30000), 1.0, "29.97"), (Fraction(1, 25), 1.0, "25"), (FD, 1.0005, "23.976, fast clock")):
        a = ltc.encode(T0 + 24, 1440, fd, speed=speed)
        b = ltc.encode(T0 + 24 + 1440 + 144, 480, fd, speed=speed)         # 144 frames lost
        src = os.path.join(d, "07.wav")
        ltc.write_wav(src, np.concatenate([a, b]))
        frames, w = ltc.read_file(src, fd, 0)
        res = {**ltc.pieces(frames, fd, w.rate, w.frames), "rate": w.rate, "samples": w.frames}
        out = stamp_mics.write(src, res, fd, 0, T0, T0 + 10000, os.path.join(d, name), "Mic 7 T")
        assert len(out) == 1, out
        o = out[0]
        assert abs(o["start"] - (T0 + 24)) <= 1, o
        assert time_ref(o["path"]) == round(o["start"] * float(fd) * SR), name
        assert ltc.Wav(o["path"]).frames == round((o["end"] - o["start"]) * float(fd) * SR)
        err, n = reads_right(o["path"], o["start"], fd)
        assert n > 1800 and err[int(n * 0.99)] < 0.5, (name, n, err[-5:])
        # trimmed to the cameras
        cut = stamp_mics.write(src, res, fd, 0, T0 + 100, T0 + 1700, os.path.join(d, name), "Mic 7 cut")[0]
        assert (cut["start"], cut["end"]) == (T0 + 100, T0 + 1700), cut
        err, n = reads_right(cut["path"], cut["start"], fd)
        assert n > 1300 and err[int(n * 0.99)] < 0.5, (name, n, err[-5:])
    print("✓ copies carry the right timecode at 23.976, 25 and 29.97, through a skip, a drifting clock and a trim")

    # the samples are the originals' bytes; kept when nothing changed; a long take goes on in a second file
    rng = np.random.default_rng(1)
    src = os.path.join(d, "mic.wav")
    ltc.write_wav(src, rng.uniform(-0.5, 0.5, SR * 12))
    w = ltc.Wav(src)
    spf = float(FD) * SR
    res = {"pieces": [{"file_from": 0.0, "file_to": float(w.frames), "tc_from": float(T0), "rate": 1.0}], "samples": w.frames, "rate": SR}
    o = stamp_mics.write(src, res, FD, 0, T0, T0 + 9999, d, "Mic 1 A")[0]
    c = ltc.Wav(o["path"])
    raw = lambda x, n: open(x.path, "rb").read()[x.data_at: x.data_at + n]
    assert raw(c, c.frames * c.align) == raw(w, c.frames * c.align) and c.bits == w.bits
    was = os.stat(o["path"]).st_mtime_ns
    said = []
    stamp_mics.write(src, res, FD, 0, T0, T0 + 9999, d, "Mic 1 A", said.append)
    assert os.stat(o["path"]).st_mtime_ns == was and not said
    stamp_mics.write(src, res, FD, 2, T0, T0 + 9999, d, "Mic 1 A", said.append)
    assert said, "a changed mic delay makes the copy again"
    stamp_mics.MAX_BYTES = 5 * SR * 3
    parts = stamp_mics.write(src, res, FD, 0, T0, T0 + 9999, d, "Mic 1 B")
    stamp_mics.MAX_BYTES = 3_900_000_000
    assert len(parts) == 3 and all(x["end"] == y["start"] for x, y in zip(parts, parts[1:])), parts
    assert b"".join(raw(ltc.Wav(p["path"]), ltc.Wav(p["path"]).frames * 3) for p in parts) == raw(w, c.frames * 3)
    print("✓ same samples, kept when unchanged, split past the size limit without losing any")


# ── 2. Prep ──
def clip(path, tc, seconds):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=24000/1001",
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", str(seconds), "-timecode", tc,
                    "-c:v", "libx264", "-c:a", "aac", "-shortest", "-y", path], check=True)


def talk(n, spans, level=0.2):
    """Speech-like noise in `spans` (seconds), near silence elsewhere."""
    rng = np.random.default_rng(int(spans[0][0] * 10) + 3)
    x = rng.normal(0, 0.0002, n)
    for a, b in spans:
        i, j = int(a * SR), min(n, int(b * SR))
        x[i:j] += rng.normal(0, level, j - i) * (0.3 + 0.7 * np.abs(np.sin(np.arange(j - i) / SR * 4)))
    return np.clip(x, -0.99, 0.99)


def prep(shoot, out, label, *more):
    r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), f"FOLDER={shoot}", f"LABEL={label}", f"OUT_DIR={out}",
                        "SYNC_ONLY=1", *more], capture_output=True, text=True)
    assert r.returncode == 0, r.stdout[-1500:] + r.stderr[-1500:]
    return json.load(open(os.path.join(out, f"day_{label}.json"))), r.stdout


tmp = tempfile.TemporaryDirectory()
D = tmp.name
shoot = os.path.join(D, "Simlive")
clip(os.path.join(shoot, "A CAM", "A001.mov"), "10:00:00:00", 60)
clip(os.path.join(shoot, "B CAM", "B001.mov"), "10:00:02:00", 60)
take = os.path.join(shoot, "AUDIO", "CQ-MT001")
os.makedirs(take)
code = np.concatenate([ltc.encode(T0 - 48, 900, FD), ltc.encode(T0 - 48 + 900 + 144, 600, FD)])     # starts before the cameras; 6 s lost
n = len(code)
ltc.write_wav(os.path.join(take, "07MIC7.WAV"), code)
everyone = {1: [(1, 20), (30, 50)], 2: [(20, 30)], 3: [(40, 42)], 4: [(5, 15)], 5: [(10, 12), (50, 58)]}        # mic 3: two seconds all take
for ch, spans in everyone.items():
    ltc.write_wav(os.path.join(take, f"0{ch}MIC{ch}.WAV"), talk(n, spans))
ltc.write_wav(os.path.join(take, "06MIC6.WAV"), talk(n, [(0, 0)]))                                     # nobody on it
lost = os.path.join(shoot, "AUDIO", "CQ-MT002")                                                         # no timecode, no ATEM
os.makedirs(lost)
ltc.write_wav(os.path.join(lost, "01MIC1.WAV"), talk(SR * 20, [(1, 15)]))
before = {f: os.stat(os.path.join(r, f)).st_mtime_ns for r, _, fs in os.walk(shoot) for f in fs}
run = os.path.join(D, "run")
day, log = prep(shoot, run, "Sim")
assert day["sync_only"] and day["punch"] is None and day["angles"] == ["Camera 1", "Camera 2"], day["angles"]
assert [m["angle"] for m in day["mics"]] == [f"Mic {c}" for c in everyone], day["mics"]
assert day["audio_source"] == "wav" and day["wav_mics"] == 5
for m in day["mics"]:
    assert m["path"].startswith(os.path.join(run, "MICS")) and os.path.isfile(m["path"])
    assert m["from_sec"] == 0 and m["start_tc"] == "10:00:00:00" and m["to_sec"] <= day["length_sec"] + 1e-6
    assert time_ref(m["path"]) == round(T0 * float(FD) * SR)
assert any("no sound on track 6" in x for x in day["notes"]), day["notes"]
assert any("CQ-MT002 left out: no timecode" in x for x in day["notes"]), day["notes"]
assert len(day["mixer"]["takes"][0]["skips"]) == 1
# the sound itself: mic 1 starts talking 1 s into the take = 2 s before the cameras … its second stretch is 6 s later than in the file
m1 = ltc.Wav(day["mics"][0]["path"])
x = np.abs(m1.read(0, m1.frames))
loud = lambda sec: x[int(sec * SR): int((sec + 0.5) * SR)].mean() > 0.01
assert loud(1) and loud(17) and not loud(19), "before the skip: file time − 2 s"
assert loud(42) and loud(53) and not loud(55), "after it: file time − 2 s + 6 s"
assert not (np.abs(m1.read(int(36.5 * SR), SR * 4))).any(), "the lost seconds are silence"
assert before == {f: os.stat(os.path.join(r, f)).st_mtime_ns for r, _, fs in os.walk(shoot) for f in fs}, "the shoot folder isn't written to"
print("✓ Prep keeps all five mics (one used for 2 s), each its own copy, in sync through a skip; the shoot folder is untouched")

bare = os.path.join(D, "Bare")
clip(os.path.join(bare, "A CAM", "A001.mov"), "10:00:00:00", 10)
day0, _ = prep(bare, os.path.join(D, "run0"), "Bare")
assert day0["mics"] == [] and day0["angles"] == ["Camera 1"] and any("only the cameras" in x for x in day0["notes"])
print("✓ no mixer: the cameras alone")


# ── 3. Build ──
class Clip:
    def __init__(self, name, kind="Video", path="", tc=""):
        self.name, self.p, self.meta = name, {"Type": kind, "File Path": path, "Start TC": tc}, {}

    def GetName(self): return self.name
    def GetUniqueId(self): return str(id(self))
    def GetClipProperty(self, k): return self.p.get(k, "")
    def GetMetadata(self, k): return self.meta.get(k, "")

    def SetMetadata(self, k, v):
        self.meta[k] = v
        return True

    def SetClipProperty(self, k, v):
        self.p[k] = v
        return True


class Folder:
    def __init__(self, name): self.name, self.clips, self.subs = name, [], []
    def GetName(self): return self.name
    def GetUniqueId(self): return str(id(self))
    def GetClipList(self): return list(self.clips)
    def GetSubFolderList(self): return list(self.subs)


class Item:
    def __init__(self, start, dur): self.s, self.d = start, dur
    def GetStart(self): return self.s
    def GetDuration(self): return self.d


class Timeline:
    def __init__(self, name, res): self.name, self.res, self.start, self.tracks, self.on, self.items = name, res, 0, ["Audio 1"], {1: True}, []
    def GetName(self): return self.name
    def GetSetting(self, _k): return self.res.rate
    def GetTrackCount(self, _k): return len(self.tracks)
    def GetStartFrame(self): return self.start

    def SetStartTimecode(self, tc):
        h, m, s, f = map(int, tc.split(":"))
        self.start = (h * 3600 + m * 60 + s) * 24 + f
        return True

    def AddTrack(self, _k, kind):
        assert kind == "mono"
        self.tracks.append("")
        self.on[len(self.tracks)] = True
        return True

    def SetTrackName(self, _k, i, n):
        self.tracks[i - 1] = n
        return True

    def SetTrackEnable(self, _k, i, on):
        self.on[i] = on
        return True


class Resolve:
    """mics: how it takes mic clips into a multicam: 'name' (Camera # text), 'number' (only digits) or 'no'."""
    MULTICAM_ANGLE_SYNC_TIMECODE = MULTICAM_ANGLE_NAME_CAMERA = MULTICAM_DETECT_BY_CAMERA_NUMBER = 1

    def __init__(self, day, mics, rate="23.976"):
        self.root = self.cur = Folder("Master")
        self.day, self.mics, self.rate, self.tls, self.made = day, mics, rate, [], []
    def GetProjectManager(self): return self
    def GetCurrentProject(self): return self
    def GetMediaPool(self): return self
    def GetVersionString(self): return "fake"
    def GetName(self): return "P"
    def GetRootFolder(self): return self.root
    def SetCurrentTimeline(self, _t): return True
    def GetTimelineCount(self): return len(self.tls)
    def GetTimelineByIndex(self, i): return self.tls[i - 1]

    def SetCurrentFolder(self, f):
        self.cur = f
        return True

    def AddSubFolder(self, parent, name):
        parent.subs.append(Folder(name))
        return parent.subs[-1]

    def ImportMedia(self, paths):
        got = [Clip(os.path.basename(p), "Audio" if p.endswith(".wav") else "Video", p, "00:00:00:00") for p in paths]
        self.cur.clips += got
        return got

    def CreateMulticamClip(self, clips, options):
        if self.mics == "no" and any(c.GetClipProperty("Type") == "Audio" for c in clips):
            return []
        mc = Clip(options["name"], "Multicam")
        mc.inside = [(c, c.GetMetadata("Camera #")) for c in clips]
        self.cur.clips.append(mc)
        self.made.append(mc)
        return [mc]

    def DeleteClips(self, clips):
        for f in [x for s in self.root.subs for x in [s] + s.subs]:
            f.clips = [c for c in f.clips if c not in clips]
        return True

    def CreateTimelineFromClips(self, name, clips):
        self.tls.append(Timeline(name, self))
        self.tls[-1].mc = clips[0]
        return self.tls[-1]

    def DeleteTimelines(self, tls):
        self.tls = [t for t in self.tls if t not in tls]
        return True

    def AppendToTimeline(self, infos):
        i = infos[0]
        assert i["mediaType"] == 2 and i["startFrame"] == 0
        it = Item(i["recordFrame"], i["endFrame"])
        self.tls[-1].items.append((i["trackIndex"], i["mediaPoolItem"].GetName(), i["recordFrame"], i["endFrame"]))
        return [it]

    def export(self, mc):
        """The multicam as Resolve writes it; a 'number' Resolve puts a clip with a text Camera # on one shared angle."""
        s = lambda v: f"{Fraction(v).limit_denominator(10 ** 6)}s"
        where = {p["path"]: p for p in self.day["picture_clips"] + self.day["mics"]}
        angles, assets = {}, []
        for k, (c, tag) in enumerate(mc.inside):
            p = where[c.GetClipProperty("File Path")]
            assets.append(f'<asset id="a{k}" name="{c.GetName()}" start="0s" hasAudio="1"><media-rep src="file://localhost/{quote(p["path"])}"/></asset>')
            name = f"Camera {tag}" if tag.isdigit() else tag if self.mics == "name" else "Camera ?"
            angles.setdefault(name, []).append(f'<asset-clip ref="a{k}" offset="{s(p["from_sec"])}" start="0s" duration="{s(p["to_sec"] - p["from_sec"])}"/>')
        n, dd = self.day["frame_sec"]
        path = os.path.join(D, "export.fcpxml")
        open(path, "w").write(f'<fcpxml><resources><format id="r0" frameDuration="{n}/{dd}s"/>{"".join(assets)}<media name="{mc.GetName()}" id="r1">'
                              f'<multicam tcStart="{s(self.day["tc_start_sec"])}" format="r0">'
                              + "".join(f'<mc-angle name="{a}">{"".join(x)}</mc-angle>' for a, x in angles.items())
                              + "</multicam></media></resources></fcpxml>")
        return path


def build(day, label, out, mics, r=None, **kw):
    src = os.path.abspath(os.path.join(CT, "headless_media.py"))
    r = r or Resolve(day, mics, **kw)
    g = {"__name__": "test", "__file__": src, "LABEL": label, "OUT_DIR": out, "SEQ_BIN": "MASTER / SEQUENCES", "resolve": r}
    exec(open(src, encoding="utf-8").read().split("\ntry:\n    main()")[0], g)
    g["export_multicam"] = lambda _r, _p, _mp, mc, *_a: ("1.14", r.export(mc), True)
    g["main"]()
    return r, json.load(open(os.path.join(out, f"headless_{label}.json"))), g["_lines"]


def bin_of(r, *names):
    f = r.root
    for n in names:
        f = next(x for x in f.subs if x.name == n)
    return f


state_file = os.path.join(run, "headless_Sim.json")
for mics, inside in (("name", {str(c): f"Mic {c}" for c in everyone}), ("number", {str(c): f"Camera {10 + c}" for c in everyone}), ("no", {})):
    if os.path.exists(state_file):
        os.remove(state_file)
    r, state, lines = build(day, "Sim", run, mics)
    assert state["mic_angles"] == inside, (mics, state, lines)
    assert [c.name for c in bin_of(r, "SEQUENCES", "MC").clips] == ["Sim"], "one multicam, failed tries removed"
    assert state["ok"] and state["timeline"] == "Sim_SYNC" and [t.name for t in r.tls] == ["Sim_SYNC"]
    tl = r.tls[0]
    assert tl.tracks == ["Camera sound"] + [f"Mic {c}" for c in everyone] and tl.on == {1: False, 2: True, 3: True, 4: True, 5: True, 6: True}
    assert [(k, rec - T0) for k, _n, rec, _l in tl.items] == [(k, 0) for k in range(2, 7)], tl.items
    assert len(bin_of(r, "FOOTAGE", "Simlive", "AUDIO", "CQ-MT001").clips) == 5
    assert all(c.GetClipProperty("Start TC") == "10:00:00:00" for c in bin_of(r, "FOOTAGE", "Simlive", "AUDIO", "CQ-MT001").clips)
print("✓ Build: one multicam with every mic on its own angle (or cameras only when Resolve refuses), and the starter timeline")

r, state, _ = build(day, "Sim", run, "no", r=r)
assert len(r.made) == 1 and [t.name for t in r.tls] == ["Sim_SYNC", "Sim_SYNC_2"]
print("✓ Build again keeps the multicam and the first timeline")

os.remove(state_file)
try:
    build(day, "Sim", run, "name", rate="24")
    raise SystemExit("a project at another frame rate should stop the Build")
except RuntimeError as exc:
    assert "24 fps" in str(exc), exc
r, state, _ = build(day0, "Bare", os.path.join(D, "run0"), "name")
assert state["mic_angles"] == {} and r.tls[0].tracks == ["Audio 1"] and r.tls[0].on[1]
print("✓ a project at another frame rate is said; no mics: the cameras' sound stays on")

# the check itself: a mic a second off, or two on one angle, isn't accepted
sb = {"__name__": "x"}
exec(open(os.path.join(CT, "sync_build.py"), encoding="utf-8").read(), sb)
r = Resolve(day, "name")
mc = Clip("Sim", "Multicam")
mc.inside = [(Clip(m["name"], path=m["path"]), m["angle"]) for m in day["mics"]]
xml = open(r.export(mc)).read()
assert sb["mics_in_multicam"](xml, "Sim", day)["problems"] == []
late = {**day, "mics": [{**day["mics"][0], "from_sec": 1.0}] + day["mics"][1:]}
assert "frame(s) off" in sb["mics_in_multicam"](xml, "Sim", late)["problems"][0]
mc.inside = [(c, "Mic 1") for c, _ in mc.inside]
assert any("shares" in p for p in sb["mics_in_multicam"](open(r.export(mc)).read(), "Sim", day)["problems"])
print("✓ a mic out of place, or sharing an angle, is caught")
tmp.cleanup()
