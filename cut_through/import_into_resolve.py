#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through (Build, step 3): import the joined FCPXML write_timeline_xml.py wrote.

Every import makes a new copy of the day multicam (tested 2026-11-04), so the build imports
ONE joined timeline (one copy) and split_into_videos.py cuts it up afterwards. That copy
becomes the primary: ARCHIVE=True moves the original multicam to its own root bin ORIG_BIN
(default "MC ORIGINAL"), renamed <name>_original, where it stays the source of the raw/prep
timelines; the copy stays in the multicam's bin. RAW="*" (or a list of names) moves the
timelines that use the original into ORIG_BIN too.

The import goes through the scripting API with importSourceClips=False and sourceClipsFolders
= only the bins holding the exact files the FCPXML names, then:
  - appends the mic WAV pieces from <XML>_mics.json (MIC_PIECES) with AppendToTimeline, 50 at a
    time, each naming the exact media pool clip by file path; closed mics disabled, quieter
    backchannels set with AudioVolume (as ~3,800 clips inside the import file they froze Resolve
    three times — ELEVATE_MC_4, 2026-11-16/17; the spike timed this route at ~5 ms/clip),
  - puts every mic clip on its person's track (A1 = the multicam's audio angle when there is one),
  - checks every audio clip uses the file the multicam uses,
  - self-checks the copy (a frame per picture angle: red = Media Offline; each audio track's
    loudness: -100 LUFS = silent). A failed check leaves the original in place, nothing archived,
    and CHECK_OK=False tells build_rough_cut.py not to split.

Run by build_rough_cut.py (settings as globals: XML, LABEL, OUT_DIR, ARCHIVE, RAW, MICS,
PLAN_FILE, MIC_FILES, ATEM_FILE). Report saved to OUT_DIR/import_<LABEL>.txt.
"""

import base64
import json
import os
import re
import struct
import time
import zlib
from typing import Any, List


def _common():
    """common.py from this script's own folder, loaded fresh each run (see its docstring).
    build_rough_cut.py sets __file__; a console exec(open(...).read()) has none → the LP1 checkout."""
    import importlib.util
    here = (os.path.dirname(os.path.abspath(globals()["__file__"])) if globals().get("__file__")
            else r"C:\lp-app-ecosystem\editpanel\cut_through")
    spec = importlib.util.spec_from_file_location("cut_through_common", os.path.join(here, "common.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_c = _common()
_safe = _c._safe

XML = globals().get("XML", "ConvoTest_xml.fcpxml")
LABEL = globals().get("LABEL", "ConvoTest")
ARCHIVE = bool(globals().get("ARCHIVE"))               # original multicam → its own bin
ORIG_BIN = globals().get("ORIG_BIN", "MC ORIGINAL")
RAW = globals().get("RAW")                             # "*" or [names]: timelines on the original to move with it
MICS = globals().get("MICS") or {}                     # role → mic angle; puts each person's clips on their track
ATEM_FILE = globals().get("ATEM_FILE")                 # the angle whose multicam audio is cut on A1 (write_timeline_xml LAST_ATEM), if any
MIC_FILES = globals().get("MIC_FILES") or {}           # mic WAV file → the angle it sits under
MIC_CLIPS = globals().get("MIC_CLIPS") or {}           # mic WAV file name → clips the build wrote (all must arrive)
MIC_PIECES = globals().get("MIC_PIECES")               # <joined>_mics.json in OUT_DIR: the mic WAV pieces to append
APPEND_BATCH = 50                                      # spike 2026-11-17: 50 per call placed, 200 placed nothing
# the original is out of play in these. "MC QUARANTINE" is the archive bin's old name: projects
# built before it was renamed still have their original multicam there
SKIP_BINS = {ORIG_BIN, "MC QUARANTINE"}
OUT_DIR = globals().get("OUT_DIR") or os.path.expanduser("~/Desktop")   # EditPanel: the run folder
os.makedirs(OUT_DIR, exist_ok=True)
_lines: List[str] = []
_TAKES_UNDO: list = []                                 # (clip, original name) renamed for this import
_T0 = time.time()


def say(msg: str = "") -> None:
    print(msg)
    _lines.append(msg)


def phase(text: str) -> None:
    """What's happening now, for the Cut-through page's live label (a "▸ " line; not in the report)."""
    print(f"▸ {text}", flush=True)


def walk(folder: Any, skip=SKIP_BINS):
    return _c.walk(folder, skip)


def clip_label(item: Any) -> str:
    """The angle for multicam clips, the file name for plain clips (the mic WAVs)."""
    a = angle_of(item)
    return a if a != "?" else real_name(str(_safe(lambda: item.GetName(), "?")))


def _norm(p: str) -> str:
    return str(p or "").replace("/", "\\").lower()


# ── same-named takes ─────────────────────────────────────────────────────────
# A recorder that makes a new file per take names them all alike (27 × 04MIC4.WAV in CQ-MT030…).
# Resolve finds the import's source clips by NAME, so with 27 clips of one name in the search bins
# it can't tell them apart (ELEVATE_MC_4, 2026-11-16: the import froze Resolve). So, for the
# import only, each such clip gets a unique media pool name ("04MIC4.WAV [ct CQ-MT030]"), the
# FCPXML asks for those names, and the names go back afterwards. A run that dies mid-import leaves
# the tags on: the next run takes them off first (the suffix holds everything needed).
_TAG = re.compile(r"^(.*) \[ct [^\]]*\]$")


def real_name(n: str) -> str:
    m = _TAG.match(str(n or ""))
    return m.group(1) if m else str(n or "")


def _rename(clip: Any, name: str) -> bool:
    if not _safe(lambda: clip.SetName(name), False):
        _safe(lambda: clip.SetClipProperty("Clip Name", name), False)
    return _safe(lambda: clip.GetName()) == name


def untag_all(mp: Any) -> int:
    """Take off tags a previous run left (it stopped before it could)."""
    n = 0
    for _, c in walk(mp.GetRootFolder(), set()):
        cur = str(_safe(lambda: c.GetName(), "") or "")
        if _TAG.match(cur) and _rename(c, real_name(cur)):
            n += 1
    return n


def shared_names(folders: list, wanted: dict) -> set:
    """Wanted names that another file in the same bins has too."""
    return {n for f in folders for c in _safe(lambda: f.GetClipList(), []) or [] for n in [_safe(lambda: c.GetName())]
            if n in wanted and _norm(_safe(lambda: c.GetClipProperty("File Path"), "")) not in wanted[n]}


def tag_takes(mp: Any, folders: list, wanted: dict):
    """Give every clip whose name the FCPXML uses for more than one file a unique name, and one that shares its
    bin with another file of that name (the ATEM's second folder repeats the first one's file names).
    Returns ({normalized path: unique name}, [(clip, original name)] to put back)."""
    by_path, undo = {}, []
    multi = {n for n, paths in wanted.items() if len(paths) > 1} | shared_names(folders, wanted)
    if not multi:
        return by_path, undo
    for f in folders:
        for c in _safe(lambda: f.GetClipList(), []) or []:
            n = _safe(lambda: c.GetName())
            if n not in multi:
                continue
            raw = str(_safe(lambda: c.GetClipProperty("File Path"), "") or "")
            fp = _norm(raw)
            if fp not in wanted[n] or fp in by_path:
                continue
            parent = os.path.basename(os.path.dirname(raw.replace("\\", "/"))) or str(len(by_path) + 1)
            tag = f"{n} [ct {parent}]"
            if tag in by_path.values():
                tag = f"{n} [ct {parent} {len(by_path) + 1}]"
            if _rename(c, tag):
                by_path[fp] = tag
                undo.append((c, n))
    return by_path, undo


def tagged_xml(path: str, by_path: dict) -> str:
    """A copy of the FCPXML whose assets (and the clips cut from them) carry the unique names."""
    from urllib.parse import unquote
    from xml.sax.saxutils import quoteattr
    txt = open(path, encoding="utf-8").read()
    names = {}
    for m in re.finditer(r'<asset ([^>]*)>\s*<media-rep[^>]*src="([^"]*)"', txt):
        fp = _norm(unquote(m.group(2)).replace("file://localhost/", ""))
        aid = re.search(r'\bid="([^"]*)"', m.group(1))
        if fp in by_path and aid:
            names[aid.group(1)] = by_path[fp]

    def asset(m):
        aid = re.search(r'\bid="([^"]*)"', m.group(0))
        if not aid or aid.group(1) not in names:
            return m.group(0)
        return re.sub(r'\bname="[^"]*"', lambda _: "name=" + quoteattr(names[aid.group(1)]), m.group(0), count=1)

    def clip(m):
        ref = re.search(r'\bref="([^"]*)"', m.group(0))
        if not ref or ref.group(1) not in names:
            return m.group(0)
        return re.sub(r'\bname="[^"]*"', lambda _: "name=" + quoteattr(names[ref.group(1)]), m.group(0), count=1)

    txt = re.sub(r"<asset [^>]*>", asset, txt)
    txt = re.sub(r"<asset-clip [^>]*>", clip, txt)
    out = os.path.splitext(path)[0] + "_import.fcpxml"
    with open(out, "w", encoding="utf-8") as fh:
        fh.write(txt)
    return out


def xml_sources(path: str) -> dict:
    """{file name: {normalized path}} for every media file the FCPXML references."""
    import re
    import xml.etree.ElementTree as ET
    from urllib.parse import unquote
    txt = open(path, encoding="utf-8").read()
    res = ET.fromstring(re.search(r"<resources>.*?</resources>", txt, re.S).group(0))
    out = {}
    for a in res.iter("asset"):
        rep = a.find("media-rep")
        if rep is not None:
            out.setdefault(a.get("name"), set()).add(_norm(unquote(rep.get("src", "")).replace("file://localhost/", "")))
    return out


def source_bins(mp: Any, wanted: dict):
    """Only the bins holding the EXACT files the FCPXML names. Resolve matches source clips by
    NAME, and the mixer names every recording 01MIC1.WAV, 02MIC2.WAV…: searching every bin let it
    pick another recording's 01MIC1.WAV (Convo2, 2026-11-05). Returns (bins, notes)."""
    def walk_all(folder, path=""):
        here = f"{path} / {folder.GetName()}" if path else folder.GetName()
        yield here, folder
        for sub in _safe(lambda: folder.GetSubFolderList(), []) or []:
            yield from walk_all(sub, here)
    good, decoy, notes = {}, {}, []
    for here, f in walk_all(mp.GetRootFolder()):
        for c in _safe(lambda: f.GetClipList(), []) or []:
            n = _safe(lambda: c.GetName())
            if n not in wanted:
                continue
            fp = _norm(_safe(lambda: c.GetClipProperty("File Path"), ""))
            (good if fp in wanted[n] else decoy).setdefault(here, (f, []))[1].append(n)
    for n in wanted:
        if not any(n in names for _, names in good.values()):
            notes.append(f"✗ no media pool clip for {n} at the path the multicam uses")
    clash = sorted(set(good) & set(decoy))
    for here in clash:
        notes.append(f"bin '{here}' also holds another file with the same name ({sorted(set(decoy[here][1]))})")
    others = sum(len(v[1]) for k, v in decoy.items() if k not in good)
    if others:
        notes.append(f"left out {others} same-named clip(s) from other recordings/files")
    return [f for f, _ in good.values()], notes


def wrong_sources(tl: Any, wanted: dict) -> list:
    """Audio items whose media pool clip isn't the file the FCPXML asked for."""
    bad = []
    for k in range(1, int(tl.GetTrackCount("audio") or 0) + 1):
        for it in _safe(lambda: tl.GetItemListInTrack("audio", k), []) or []:
            mpi = _safe(lambda: it.GetMediaPoolItem())
            n = real_name(_safe(lambda: mpi.GetName())) if mpi else None
            if n in wanted and _norm(_safe(lambda: mpi.GetClipProperty("File Path"), "")) not in wanted[n]:
                bad.append((k, n, _safe(lambda: mpi.GetClipProperty("File Path"))))
    return bad


def all_folders(folder: Any) -> list:
    out = [folder]
    for sub in _safe(lambda: folder.GetSubFolderList(), []) or []:
        out += all_folders(sub)
    return out


def png_mean(data: bytes):
    """Mean (R, G, B) of an 8-bit RGB/RGBA PNG — enough to spot the red Media Offline frame."""
    pos, w, h, ctype, idat = 8, 0, 0, 2, b""
    while pos < len(data):
        n, kind = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + n]
        if kind == b"IHDR":
            w, h, _, ctype = struct.unpack(">IIBB", body[:10])
        elif kind == b"IDAT":
            idat += body
        pos += 12 + n
    bpp = 4 if ctype == 6 else 3
    raw, stride, prev, tot = zlib.decompress(idat), w * bpp, bytearray(w * bpp), [0, 0, 0]
    for y in range(h):
        f, line = raw[y * (stride + 1)], bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for i in range(stride):
            a = line[i - bpp] if i >= bpp else 0
            b, c = prev[i], prev[i - bpp] if i >= bpp else 0
            if f == 1:
                line[i] = (line[i] + a) & 255
            elif f == 2:
                line[i] = (line[i] + b) & 255
            elif f == 3:
                line[i] = (line[i] + (a + b) // 2) & 255
            elif f == 4:
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        for i in range(0, stride, bpp):
            tot[0] += line[i]; tot[1] += line[i + 1]; tot[2] += line[i + 2]
        prev = line
    return tuple(round(v / (w * h)) for v in tot)


def fix_mic_tracks(project: Any, tl: Any, want: dict) -> None:
    """Put every mic clip on its person's track (track k = k-th role's mic angle): Resolve packs
    the imported mic storylines onto A1/A2 as space allows, mixing the two people."""
    project.SetCurrentTimeline(tl)
    moved = failed = 0
    for k in range(1, int(tl.GetTrackCount("audio") or 0) + 1):
        for it in list(_safe(lambda: tl.GetItemListInTrack("audio", k), []) or []):
            dest = want.get(angle_of(it)) or want.get(real_name(_safe(lambda: it.GetName())))
            if dest and dest != k:
                if _safe(lambda: it.SetPosition({"trackIndex": dest}, False), False):
                    moved += 1
                else:
                    failed += 1
    if moved or failed:
        say(f"    audio clips moved to their person's track: {moved}" + (f" (✗ {failed} could not move)" if failed else ""))


def append_mics(project: Any, mp: Any, tl: Any, pieces: list) -> None:
    """Put the mic WAV pieces on `tl` (see the module docstring). A piece's `rec` counts from the
    timeline's start frame, `in`/`len` are frames of the WAV; AppendToTimeline's endFrame is
    exclusive (spike: in..in+n-1 came out one frame short)."""
    if not pieces:
        return
    t1 = time.time()
    need = {_norm(p["path"]) for p in pieces}
    by_path = {}
    for _, c in walk(mp.GetRootFolder(), set()):
        fp = _norm(_safe(lambda: c.GetClipProperty("File Path"), ""))
        if fp in need and fp not in by_path:
            by_path[fp] = c
    missing = sorted(need - set(by_path))
    if missing:
        say(f"    ✗ {len(missing)} audio file(s) not in the media pool, e.g. {missing[0]} — their pieces stay silent")
        globals()["CHECK_OK"] = False
    project.SetCurrentTimeline(tl)
    t0 = int(tl.GetStartFrame())
    top = max(p["track"] for p in pieces)
    while int(tl.GetTrackCount("audio") or 0) < top:
        if not _safe(lambda: tl.AddTrack("audio", "mono"), False):
            raise RuntimeError(f"couldn't add audio track A{int(tl.GetTrackCount('audio') or 0) + 1} for the audio clips")
    todo = [p for p in pieces if _norm(p["path"]) in by_path]

    def info(p):
        return {"mediaPoolItem": by_path[_norm(p["path"])], "startFrame": int(p["in"]),
                "endFrame": int(p["in"]) + int(p["len"]), "mediaType": 2,
                "trackIndex": int(p["track"]), "recordFrame": t0 + int(p["rec"])}

    def place(batch):
        """[(piece, item)] for the pieces Resolve placed (matched by track + start)."""
        got = _safe(lambda: mp.AppendToTimeline([info(p) for p in batch]), []) or []
        got = got if isinstance(got, list) else []
        at = {}
        for it in got:
            tr = _safe(lambda: it.GetTrackTypeAndIndex(), None) or [None, None]
            at[(tr[1], _safe(lambda: it.GetStart()))] = it
        return [(p, at.get((p["track"], t0 + p["rec"]))) for p in batch]

    placed, failed, retried = [], [], 0
    for i in range(0, len(todo), APPEND_BATCH):
        phase(f"Adding audio clips {i}/{len(todo)}")
        res = place(todo[i:i + APPEND_BATCH])
        placed += [(p, it) for p, it in res if it]
        for p, it in res:
            if it:
                continue
            retried += 1                                   # one at a time: one bad piece can sink a batch
            one = place([p])[0]
            (placed.append(one) if one[1] else failed.append(p))
    phase("Muting unused audio and quieting backchannels")
    muted = sum(1 for p, it in placed if not p["on"] and _safe(lambda: it.SetClipEnabled(False), False))
    vol = sum(1 for p, it in placed if p.get("gain") is not None
              and _safe(lambda: it.SetProperty("AudioVolume", float(p["gain"])), False))
    off = [(p, it) for p, it in placed if _safe(lambda: it.GetDuration()) != p["len"]]
    say(f"    audio clips appended: {len(placed)}/{len(pieces)} in {time.time() - t1:.1f}s"
        + (f" ({retried} retried one at a time)" if retried else "")
        + f"; closed {muted}/{sum(1 for p in pieces if not p['on'])}"
        + f"; volume {vol}/{sum(1 for p in pieces if p.get('gain') is not None)}"
        + (f"; ✗ {len(off)} not the asked length, e.g. {off[0][0]['len']} → {_safe(lambda: off[0][1].GetDuration())}"
           if off else ""))
    if failed:
        p = failed[0]
        say(f"    ✗ {len(failed)} audio piece(s) Resolve wouldn't place, e.g. {p['file']} in {p['in']} +{p['len']} "
            f"at {p['rec']} on A{p['track']}")
        globals()["CHECK_OK"] = False


def self_check(project: Any, tl: Any) -> bool:
    """Look inside what the import built: a frame per picture angle (red = Media Offline) and
    the loudness of each mic track (-100 LUFS = silent). True when nothing looks broken."""
    project.SetCurrentTimeline(tl)
    ok, seen = True, {}
    for it in sorted(_safe(lambda: tl.GetItemListInTrack("video", 1), []) or [], key=lambda x: x.GetStart()):
        seen.setdefault(angle_of(it), it)
    for ang, it in sorted(seen.items()):
        res = _safe(lambda: it.ExportFrame(int((it.GetEnd() - it.GetStart()) // 2),
                                          {"encodedImageFormat": "png", "maxDimension": 48}), {}) or {}
        if not res.get("success"):
            say(f"    check {ang}: frame export failed ({res.get('error')})")
            continue
        rgb = _safe(lambda: png_mean(base64.b64decode(res["data"])))
        offline = bool(rgb) and rgb[0] > 120 and rgb[1] < 60 and rgb[2] < 60
        ok &= not offline
        say(f"    check {ang}: frame mean RGB {rgb} {'✗ looks like Media Offline' if offline else '✓'}")
    modes = [m for m in (_safe(lambda: tl.GetNormalizeAudioModes(), []) or []) if "Peak" not in m]
    for k in range(1, int(tl.GetTrackCount("audio") or 0) + 1):
        its = _safe(lambda: tl.GetItemListInTrack("audio", k), []) or []
        if not its or not modes:
            continue
        its = [x for x in its if _safe(lambda: x.GetClipEnabled(), True)] or its   # an open (enabled) stretch
        # the longest clips, not the first: integrated loudness needs ≥ 0.4 s of audio, and since
        # 1.2.95 the first piece can be a short head before a removal — a crumb reads -100 LUFS
        # (Elevate, 2026-11-06: false "silent"). Silent only when every one measured is silent.
        longest = sorted(its, key=lambda x: -(_safe(lambda: x.GetDuration(), 0) or 0))[:3]
        lufs, used = None, longest[0]
        for it in longest:
            lv = _safe(lambda: it.AnalyzeAudioLevels(modes[0]), {}) or {}
            v = lv.get("Integrated")
            if v is not None:
                lufs, used = v, it
                if v > -90:
                    break
        silent = lufs is not None and lufs <= -90
        # a mic-WAV day: the mics are the cut's sound and A1 is only the camera lane — what that
        # camera recorded doesn't matter (VV_Nov_26, 2026-11-20: Camera 1's MXF has no sound at all)
        camera_lane = k == 1 and bool(ATEM_FILE) and bool(MIC_CLIPS or MIC_FILES)
        ok &= not silent or camera_lane
        secs = (_safe(lambda: used.GetDuration(), 0) or 0) / max(1.0, float(_safe(lambda: tl.GetSetting("timelineFrameRate"), 24) or 24))
        say(f"    check A{k} ({clip_label(used)}, longest {secs:.1f} s clip): {lufs} LUFS "
            + ("— camera lane on a separate-audio day, not checked" if camera_lane else
               '✗ silent' if silent else '✓' if lufs is not None else '(not measured)'))
    return ok


def reference_levels(project: Any, mc_id: str, skip: set, angles: set) -> dict:
    """Control for the silence check: the same loudness measurement on mic clips from an
    existing timeline cut from the ORIGINAL multicam (known to have sound)."""
    modes = None
    out = {}
    for i in range(1, int(project.GetTimelineCount()) + 1):
        tl = project.GetTimelineByIndex(i)
        if tl.GetName() in skip:
            continue
        for k in range(1, int(tl.GetTrackCount("audio") or 0) + 1):
            for it in _safe(lambda: tl.GetItemListInTrack("audio", k), []) or []:
                ang = angle_of(it)
                mpi = _safe(lambda: it.GetMediaPoolItem())
                if ang in angles and ang not in out and mpi and mpi.GetUniqueId() == mc_id:
                    project.SetCurrentTimeline(tl)
                    modes = modes or [m for m in (tl.GetNormalizeAudioModes() or []) if "Peak" not in m]
                    lv = _safe(lambda: it.AnalyzeAudioLevels(modes[0]), {}) or {}
                    out[ang] = (tl.GetName(), lv.get("Integrated"))
        if angles <= set(out):
            break
    return out


def uses(tl: Any) -> set:
    """Unique IDs of the media pool items a timeline's clips come from."""
    ids = set()
    for kind in ("video", "audio"):
        for k in range(1, int(tl.GetTrackCount(kind) or 0) + 1):
            for it in _safe(lambda: tl.GetItemListInTrack(kind, k), []) or []:
                mpi = _safe(lambda: it.GetMediaPoolItem())
                if mpi:
                    ids.add(mpi.GetUniqueId())
    return ids


def multicams(mp: Any, name: str):
    return [(f, c) for f, c in walk(mp.GetRootFolder())
            if _safe(lambda: c.GetName()) == name
            and "multicam" in str(_safe(lambda: c.GetClipProperty("Type"), "")).lower()]


def angle_of(item: Any) -> str:
    return _c.angle_of(str(_safe(lambda: item.GetName(), "")))


def main() -> None:
    r = globals().get("resolve")
    if r is None:
        import DaVinciResolveScript as dvr  # type: ignore
        r = dvr.scriptapp("Resolve")
    project = r.GetProjectManager().GetCurrentProject()
    mp = project.GetMediaPool()
    plan = json.load(open(globals()["PLAN_FILE"], encoding="utf-8"))
    name = plan["multicam"]
    say(f"Resolve {_safe(lambda: r.GetVersionString(), '?')} — project '{project.GetName()}' — import {XML}")

    before = multicams(mp, name)
    if not before:
        raise RuntimeError(f"No multicam named {name!r} in the media pool.")
    orig_folder, orig = before[0]
    orig_id = orig.GetUniqueId()
    say(f"Before: {len(before)} multicam(s) named {name!r}: "
        + ", ".join(f"{_safe(lambda: f.GetName())} [{c.GetUniqueId()[:8]}]" for f, c in before))

    path = os.path.join(OUT_DIR, XML)
    if not os.path.exists(path):
        raise RuntimeError(f"{path} not found.")
    names_before = {project.GetTimelineByIndex(i).GetName() for i in range(1, int(project.GetTimelineCount()) + 1)}
    # Source clips: only the bins that hold the exact files (by path). With only the multicam's
    # bin the angles came in offline; with EVERY bin Resolve matched another recording's
    # same-named mic WAV (2026-11-05).
    wanted = xml_sources(path)
    left = untag_all(mp)
    if left:
        say(f"    took the import tags off {left} clip(s) a stopped run left behind")
    folders, notes = source_bins(mp, wanted)
    for n_ in notes:
        say("    " + n_)
    if any(n_.startswith("✗") for n_ in notes):
        globals()["CHECK_OK"] = False
    opts = {"importSourceClips": False, "sourceClipsFolders": folders}   # timeline name: from the file
    shared = shared_names(folders, wanted)
    by_path, undo = tag_takes(mp, folders, wanted)
    _TAKES_UNDO.extend(undo)
    if any(p not in by_path for n_ in shared for p in wanted[n_]):
        say(f"    ✗ couldn't rename {sorted(shared)} for the import: Resolve may pick the other file of that name")
        globals()["CHECK_OK"] = False
    if undo:
        want_n = sum(len(v) for n_, v in wanted.items() if len(v) > 1 or n_ in shared)
        say(f"    same-named takes given unique names for the import: {len(by_path)} of {want_n}"
            + ("" if len(by_path) == want_n else " ✗ (the rest may not match)"))
        path = tagged_xml(path, by_path)
    mp.SetCurrentFolder(orig_folder)
    t1 = time.time()
    phase("Importing the timeline (Resolve makes one multicam copy)")
    tl = mp.ImportTimelineFromFile(path, opts)
    say(f"ImportTimelineFromFile → {'ok' if tl else 'FAILED'} in {time.time() - t1:.1f}s "
        f"(source clips searched in {len(folders)} bin(s))")
    if not tl:
        alive = _safe(lambda: project.GetTimelineCount()) is not None
        if not alive:
            raise RuntimeError("Resolve stopped answering during the import (it may have frozen). "
                               "Restart Resolve and EditPanel before running Build again")
    new = [project.GetTimelineByIndex(i) for i in range(1, int(project.GetTimelineCount()) + 1)
           if project.GetTimelineByIndex(i).GetName() not in names_before]
    say(f"New timeline(s): {len(new)} — {[x.GetName() for x in new]}")
    if not tl and not new:
        raise RuntimeError("Resolve couldn't import the timeline (nothing was created)")
    if MIC_PIECES:
        mpath = os.path.join(OUT_DIR, MIC_PIECES)
        pieces = json.load(open(mpath, encoding="utf-8")).get("pieces") or [] if os.path.exists(mpath) else None
        if pieces is None:
            raise RuntimeError(f"{mpath} not found (the audio pieces to add)")
        joined = tl or new[0]
        say(f"Adding {len(pieces)} audio clip(s) to '{joined.GetName()}' through the API")
        append_mics(project, mp, joined, pieces)
    after = multicams(mp, name)
    say(f"After: {len(after)} multicam(s) named {name!r} (+{len(after) - len(before)} copies for {len(new)} timeline(s))")
    copies = {}
    for t in new:
        v1 = sorted(_safe(lambda: t.GetItemListInTrack("video", 1), []) or [], key=lambda x: x.GetStart())
        ids = {}
        for it in v1:
            mpi = _safe(lambda: it.GetMediaPoolItem())
            k = mpi.GetUniqueId() if mpi else "none"
            ids[k] = ids.get(k, 0) + 1
            copies[k] = copies.get(k, 0) + 1
        angs = {}
        for it in v1:
            angs[angle_of(it)] = angs.get(angle_of(it), 0) + 1
        auds = []
        for k in range(1, int(t.GetTrackCount("audio") or 0) + 1):
            its = _safe(lambda: t.GetItemListInTrack("audio", k), []) or []
            a = {}
            for x in its:
                a[clip_label(x)] = a.get(clip_label(x), 0) + 1
            auds.append(f"A{k} {len(its)} {a}")
        say(f"  {t.GetName()}: {len(v1)} picture clip(s) {angs}; multicam(s) used {[k[:8] for k in ids]}; " + "; ".join(auds))
        if MICS:
            first = 2 if ATEM_FILE else 1                   # A1 = ATEM mix, then one track per person
            want = {MICS[role]: k for k, role in enumerate(plan["mics"], first) if role in MICS}
            want.update({f: want[a] for f, a in MIC_FILES.items() if a in want})
            if ATEM_FILE:
                want[ATEM_FILE] = 1
            fix_mic_tracks(project, t, want)
            _safe(lambda: say("    after: " + "; ".join(
                f"A{k} " + str({a: sum(1 for x in t.GetItemListInTrack('audio', k) if clip_label(x) == a)
                                for a in {clip_label(x) for x in t.GetItemListInTrack('audio', k)}})
                for k in range(1, int(t.GetTrackCount("audio") or 0) + 1))))
        if MIC_CLIPS:
            # Resolve silently drops a clip whose in-point lies past its file's end (ELEVATE_MC_4,
            # 2026-11-13: 1,748 of 1,807 mic clips gone, 25 of 26 videos silent) — so count them
            got = {}
            for k in range(1, int(t.GetTrackCount("audio") or 0) + 1):
                for x in _safe(lambda: t.GetItemListInTrack("audio", k), []) or []:
                    got[clip_label(x)] = got.get(clip_label(x), 0) + 1
            short = {n: (got.get(n, 0), c) for n, c in MIC_CLIPS.items() if got.get(n, 0) < c}
            say("    check audio clips: " + ("✓ all " + ", ".join(f"{n} {c}" for n, c in sorted(MIC_CLIPS.items())) + " arrived"
                if not short else "✗ Resolve dropped audio clips: "
                + ", ".join(f"{n} {g} of {c}" for n, (g, c) in sorted(short.items()))))
            if short:
                globals()["CHECK_OK"] = False
        wrong = wrong_sources(t, wanted)
        say(f"    check source files: " + ("✓ every audio clip uses the file the multicam uses" if not wrong else
            f"✗ {len(wrong)} audio clip(s) use another file, e.g. A{wrong[0][0]} {wrong[0][1]} → {wrong[0][2]}"))
        phase("Checking picture and sound on the copy")
        good = self_check(project, t) and not wrong
        globals()["CHECK_OK"] = globals().get("CHECK_OK", True) and good
    say(f"Multicam copies used across the new timeline(s): {len(copies)}" +
        ("  ✓ one copy for the whole batch" if len(copies) == 1 else ""))
    if not globals().get("CHECK_OK", True) and MICS:
        ref = reference_levels(project, orig_id, {x.GetName() for x in new}, set(MICS.values()))
        for ang, (tname, lufs) in sorted(ref.items()):
            say(f"    control: {ang} audio on the ORIGINAL in '{tname}': {lufs} LUFS")
        if ref and all(l is not None and l <= -90 for _, l in ref.values()):
            say("    → the original measures silent too: the loudness check can't be trusted here, "
                "listen to the copy instead")
        elif not ref:
            say("    → no timeline on the original uses those audio angles; no control measured")
    if not globals().get("CHECK_OK", True):
        say("✗ SELF-CHECK FAILED — the copy looks broken; original left in place, nothing archived")
    if ARCHIVE and len(after) > len(before) and globals().get("CHECK_OK", True):
        root = mp.GetRootFolder()
        dest = _c.find_bin(root, ORIG_BIN) or mp.AddSubFolder(_c.bins_home(root), ORIG_BIN)
        new_names = {x.GetName() for x in new}
        raw = [project.GetTimelineByIndex(i) for i in range(1, int(project.GetTimelineCount()) + 1)]
        raw = [x for x in raw if x.GetName() not in new_names and orig_id in uses(x)]
        say(f"Timelines on the original {name} [{orig_id[:8]}]: {len(raw)} — {[x.GetName() for x in raw]}")
        pick = {x.GetName() for x in raw} if RAW == "*" else set(RAW or [])
        tl_items = [c for _, c in walk(root, set())
                    if "timeline" in str(_safe(lambda: c.GetClipProperty("Type"), "")).lower()
                    and _safe(lambda: c.GetName()) in pick]
        _safe(lambda: mp.MoveClips([orig] + tl_items, dest), False)
        # Jordan (2026-11-05): name it as the original too, so it can't be mistaken for the copy
        new_name = name if name.endswith("_original") else f"{name}_original"
        if new_name != name:
            if not _safe(lambda: orig.SetName(new_name), False):
                _safe(lambda: orig.SetClipProperty("Clip Name", new_name), False)
            got = _safe(lambda: orig.GetName(), name)
            say(f"Original renamed to '{got}' {'✓' if got == new_name else '✗ (rename did not stick)'}")
        where = {c.GetUniqueId(): _safe(lambda: f.GetName()) for f, c in walk(root, set())}
        say(f"Original {name} [{orig_id[:8]}] now in bin '{where.get(orig_id)}' "
            f"{'✓' if where.get(orig_id) == ORIG_BIN else '✗ (move did not stick)'}; "
            f"copy stays in '{_safe(lambda: orig_folder.GetName())}' as the primary")
        if pick:
            moved = sum(1 for c in tl_items if where.get(c.GetUniqueId()) == ORIG_BIN)
            say(f"Raw timelines moved with it: {moved}/{len(pick)}"
                + ("" if len(tl_items) == len(pick) else f" (only {len(tl_items)} found in the media pool)"))
    say(f"\nOpen the new timeline(s) and check angles + audio.")


try:
    main()
    say(f"\nTotal time: {time.time() - _T0:.1f}s")
except Exception as exc:
    say(f"\n✗ STOPPED after {time.time() - _T0:.1f}s: {exc}")
    CHECK_OK = False                                    # never split a copy whose import didn't finish
    IMPORT_ERROR = str(exc)
finally:
    if _TAKES_UNDO:                                     # the takes get their own names back
        back = sum(1 for c, n in _TAKES_UNDO if _rename(c, n))
        say(f"Take names put back: {back}/{len(_TAKES_UNDO)}"
            + ("" if back == len(_TAKES_UNDO) else " ✗ (the next Build puts the rest back)"))
        _TAKES_UNDO.clear()
    try:
        with open(os.path.join(OUT_DIR, f"import_{LABEL}.txt"), "w", encoding="utf-8") as fh:
            fh.write("\n".join(_lines) + "\n")
    except Exception as exc:
        print(f"(Couldn't save report: {exc})")
    for _k in ("XML", "LABEL", "ARCHIVE", "ORIG_BIN", "RAW", "MICS", "MIC_FILES", "MIC_CLIPS", "MIC_PIECES", "ATEM_FILE", "OUT_DIR", "PLAN_FILE"):  # CHECK_OK / IMPORT_ERROR stay for the caller; the console keeps run-line settings between runs
        globals().pop(_k, None)
