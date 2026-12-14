#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through step 4 (Build): the whole build in one run, nothing copied between machines.

  1. Resolve exports the day multicam's description: a throwaway timeline holding just the
     multicam is exported as FCPXML (newest version this Resolve offers), then deleted.
  1b. Finds the mic WAVs Jordan placed in the multicam; the cut uses them as plain clips
     (Resolve places clips inside an imported multicam by timecode, and the recorder's WAVs
     start at 00:00:00:00, so they can't ride along in the copy's angles).
  2. write_timeline_xml.py builds ONE joined timeline from the cut plan (PLAN_FILE; EditPanel keeps it in the run folder) on top
     of that description, plus its ranges file. PLAN_FILES=[[plan, name], ...] (EditPanel's Videos list) puts one
     plan per video into that same timeline, each named (its J-code).
  3. import_into_resolve.py imports it (one multicam copy → primary in the MC bin; the original
     goes to "MC ORIGINAL").
  4. split_into_videos.py cuts it into one timeline per video in SEQ_BIN.
Generated files go to OUT_DIR (EditPanel: the run folder; by hand without OUT_DIR: the Desktop) (they name client media — never into git).

EditPanel runs this inside its Resolve worker (Cut-through page → Build). By hand in Resolve's Py3
console (project open), the same settings as globals:
    LABEL="ConvoTest"; PLAN_FILE=r"<run folder>\\ConvoTest_plan.json"; OUT_DIR=r"<run folder>"; SEQ_BIN="MASTER / SEQUENCES"; exec(open(r"C:\\lp-app-ecosystem\\editpanel\\cut_through\\build_rough_cut.py", encoding="utf-8").read())
Plans carry their mic angles (mic_angles), so MICS={"host": "Camera 2", ...} is only needed for one that doesn't.
Optional: RAW="*" (or names) moves the original's timelines into "MC ORIGINAL" too.
Report saved to OUT_DIR\\cut_through_<LABEL>.txt (includes the import and split reports).
"""

import importlib.util
import json
import os
import re
import time
import xml.etree.ElementTree as ET
from fractions import Fraction
from typing import Any, List
from urllib.parse import unquote

LABEL = globals().get("LABEL", "ConvoTest")
MICS = globals().get("MICS") or {}                     # role → angle carrying that person's mic
SEQ_BIN = globals().get("SEQ_BIN")
RAW = globals().get("RAW")
# ARCHIVE=False: a rebuild on a multicam that is already the primary copy (spike_word_edges.py) — leave it
# where it is instead of renaming it <name>_original next to the true original
ARCHIVE = globals().get("ARCHIVE", True)
# the pipeline folder is this script's own (EditPanel's Resolve worker sets __file__); a console
# exec(open(...).read()) has no __file__, so it falls back to the LP1 checkout
PIPELINE = (os.path.dirname(os.path.abspath(globals()["__file__"])) if globals().get("__file__")
            else r"C:\lp-app-ecosystem\editpanel\cut_through")


def _common():
    """common.py from the pipeline folder, loaded fresh each run (see its docstring)."""
    spec = importlib.util.spec_from_file_location("cut_through_common", os.path.join(PIPELINE, "common.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_c = _common()
_safe, walk, secs, frame_duration, export_multicam = _c._safe, _c.walk, _c.secs, _c.frame_duration, _c.export_multicam
PLAN_FILE = globals().get("PLAN_FILE") or os.path.join(PIPELINE, "plans", f"{LABEL}_plan.json")
# one plan per video (EditPanel's Videos list): [[plan file, timeline name], ...], all of one multicam
PLAN_FILES = [list(x) for x in (globals().get("PLAN_FILES") or [])]
DAY_FILE = globals().get("DAY_FILE")                  # headless: the folder Prep's day file (default: the run folder's)
if PLAN_FILES:
    PLAN_FILE = PLAN_FILES[0][0]
OUT_DIR = globals().get("OUT_DIR") or os.path.expanduser("~/Desktop")   # EditPanel: the run folder
os.makedirs(OUT_DIR, exist_ok=True)
_lines: List[str] = []
_T0 = time.time()


def say(msg: str = "") -> None:
    print(msg)
    _lines.append(msg)


def phase(text: str) -> None:
    """What's happening now, for the Cut-through page's live label (a "▸ " line; not in the report)."""
    print(f"▸ {text}", flush=True)


def wav_timecodes(xml: str, mc_name: str) -> dict:
    """Where Jordan placed each extra-track clip (the mic WAVs) inside the multicam, as the start
    timecode that file needs so Resolve's timecode placement lands it there:
    {file name: (start frame, angle, path, takes)}. Resolve exports an angle's extra tracks as a second
    run restarting at offset 0; a clip's angle position = its offset in that run. A recorder that
    makes a file per take puts many same-named WAVs under one angle: the first one's position is
    kept and `takes` counts them all."""
    res = re.search(r"<resources>.*?</resources>", xml, re.S).group(0)
    root = ET.fromstring(res)
    paths = {a.get("id"): unquote((a.find("media-rep").get("src") if a.find("media-rep") is not None else "")
                                  .replace("file://localhost/", ""))
             for a in root.iter("asset")}
    out = {}
    for media in root.iter("media"):
        if media.get("name") != mc_name:
            continue
        mc = media.find("multicam")
        start = secs(mc.get("tcStart"))
        FD = frame_duration(xml, {mc_name})                 # the multicam's own rate (25p, 29.97 …)
        for ang in mc.iter("mc-angle"):
            end, run = Fraction(0), 0
            for el in ang:
                if "offset" not in el.attrib:
                    continue
                o = secs(el.get("offset"))
                if o < end:
                    run += 1
                end = o + secs(el.get("duration", "0s"))
                if run and el.tag == "asset-clip":
                    frames = round((start + o - secs(el.get("start", "0s"))) / FD)
                    prev = out.get(el.get("name"))
                    out[el.get("name")] = (prev[:3] if prev else (frames, ang.get("name"), paths.get(el.get("ref"), ""))) \
                        + ((prev[3] + 1) if prev else 1,)
    return out


def run_script(name: str, settings: dict, r: Any) -> dict:
    """Run a sibling step script in its own namespace and fold its report into this one."""
    path = os.path.join(PIPELINE, name)
    g = {"__name__": "__main__", "__file__": path, "resolve": r, **settings}     # __file__: it finds common.py
    exec(open(path, encoding="utf-8").read(), g)
    _lines.extend("    " + x for x in g.get("_lines", []))
    return g


def main() -> None:
    r = globals().get("resolve")
    if r is None:
        import DaVinciResolveScript as dvr  # type: ignore
        r = dvr.scriptapp("Resolve")
    project = r.GetProjectManager().GetCurrentProject()
    mp = project.GetMediaPool()
    plan = json.load(open(PLAN_FILE, encoding="utf-8"))
    name = plan["multicam"]
    say(f"Resolve {_safe(lambda: r.GetVersionString(), '?')} — project '{project.GetName()}' — cut-through {LABEL}")
    global MICS
    MICS = MICS or plan.get("mic_angles") or {}         # newer plans carry it (angle N = person on camera N)
    videos = PLAN_FILES or [[PLAN_FILE, f"{LABEL} rough cut"]]
    plans = [json.load(open(p, encoding="utf-8")) for p, _ in videos]
    for other in plans[1:]:
        if other["multicam"] != name:
            raise RuntimeError(f"Every video must come from {name!r}; one plan is for {other['multicam']!r}")
        if list(other["mics"]) != list(plan["mics"]):
            raise RuntimeError(f"Videos have different audio tracks ({list(plan['mics'])} vs {list(other['mics'])}) — plan them again")
        for k, v in (other.get("mic_angles") or {}).items():
            MICS.setdefault(k, v)
    missing = [role for role in plan["mics"] if role not in MICS]
    if missing:
        raise RuntimeError(f"MICS needs an angle for {missing}")
    joined, base = f"Cut-through temp {LABEL}", f"{LABEL} rough cut"
    names = [n for _, n in videos]
    if len(set(names)) != len(names):
        raise RuntimeError(f"Two videos have the same name: {sorted({n for n in names if names.count(n) > 1})}")
    tls = {project.GetTimelineByIndex(i).GetName(): project.GetTimelineByIndex(i)
           for i in range(1, int(project.GetTimelineCount()) + 1)}
    if joined in tls:                                   # our own throwaway from a run that stopped
        cur = _safe(lambda: project.GetCurrentTimeline().GetName())
        if cur == joined:
            other = next((t for n, t in tls.items() if n != joined), None)
            if other:
                project.SetCurrentTimeline(other)
        gone = _safe(lambda: mp.DeleteTimelines([tls[joined]]), False)
        say(f"Deleted {joined!r} left by an earlier run: {gone}")
        if not gone:
            raise RuntimeError(f"Delete the timeline {joined!r} left by an earlier run, then build again")
    stale = sorted(n for n in tls if (n in names if PLAN_FILES else n.startswith(base)))
    if stale:
        raise RuntimeError(f"Rename or delete these from an earlier run first: {stale}")
    mcs = [c for _, c in walk(mp.GetRootFolder())
           if _safe(lambda: c.GetName()) == name
           and "multicam" in str(_safe(lambda: c.GetClipProperty("Type"), "")).lower()]
    if len(mcs) != 1:
        raise RuntimeError(f"Expected one multicam named {name!r} outside the archive bins, found {len(mcs)}"
                           + (" — a copy from a run that stopped is probably still in the MC bin; delete the newer one"
                              if len(mcs) > 1 else ""))
    orig = mcs[0]

    # 1. the multicam's description, straight from Resolve
    phase("Reading the multicam's layout from Resolve")
    t1 = time.time()
    version, src, gone = export_multicam(r, project, mp, orig, LABEL, OUT_DIR)
    if not src:
        raise RuntimeError(f"FCPXML {version} export failed")
    xml = open(src, encoding="utf-8").read()
    angles = [re.search(r'name="([^"]+)"', a).group(1) for a in re.findall(r"<mc-angle ([^>]*)>", xml)]
    say(f"1. Exported {name} as FCPXML {version} in {time.time() - t1:.1f}s "
        f"({os.path.relpath(src, OUT_DIR)}, {os.path.getsize(src) // 1024} KB, {len(re.findall(r'<asset ', xml))} source file(s), "
        f"angles {angles}); throwaway timeline deleted: {gone}")

    # 1b. which mic WAV Jordan placed under which angle (the cut uses them as plain clips;
    # their timecode is never changed — stamping it knocked them offline in the original)
    wavs = wav_timecodes(xml, name)
    day_mics = None
    day_a1 = None
    if not wavs:
        # headless (prepare_folder.py): the mixer files were never put in the multicam; the day file says
        # where every piece goes (DAY_FILE, else the run folder's day_<LABEL>.json when Prep read a folder)
        day_path = DAY_FILE or os.path.join(OUT_DIR, f"day_{LABEL}.json")
        day = json.load(open(day_path, encoding="utf-8")) if os.path.isfile(day_path) else {}
        if day.get("source") == "folder" and day.get("audio_source") == "wav":
            day_mics = [m for m in day.get("mics") or [] if not m.get("camera")]
            day_a1 = day.get("a1_angle")                 # the ATEM's sound (the stereo mix) is on this angle
            wavs = {m["name"]: (0, m["angle"], m["path"], 1) for m in day_mics}
    if not wavs and any((pl.get("audio") or {}).get("source") == "wav" for pl in plans):
        # the plans were cut from mic WAVs but this multicam has none: it's the copy an earlier
        # cut-through left (its angles carry no WAVs) — cutting from it would use camera audio
        raise RuntimeError(f"{name!r} has no separate audio files but the plans use them — it's probably the copy from an "
                           f"earlier cut-through. Delete it, move {name}_original out of 'MC ORIGINAL' and rename it "
                           f"{name!r}, then build again")
    say(("1b. Audio files from the day file (headless): " if day_mics else "1b. Audio files in the multicam: ") + (", ".join(f"{n} under {a}" + (f" ({k} takes)" if k > 1 else "")
                                                     for n, (_, a, _, k) in sorted(wavs.items()))
                                           or "none (the audio is in the camera files)"))

    # 2. the joined timeline, built on that description
    phase("Writing the edit as a timeline file")
    t1 = time.time()
    spec = importlib.util.spec_from_file_location("write_timeline_xml", os.path.join(PIPELINE, "write_timeline_xml.py"))
    mk = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mk)
    mk.DAY_MICS = day_mics
    mk.DAY_A1 = day_a1
    punch_day = DAY_FILE or os.path.join(OUT_DIR, f"day_{LABEL}.json")
    mk.DAY_PUNCH = (json.load(open(punch_day, encoding="utf-8")).get("punch")
                    if os.path.isfile(punch_day) else None)      # the solo close-up: Camera 1 punched in (folder runs)
    out = os.path.join(OUT_DIR, f"{LABEL}_joined.fcpxml")
    plan_args = [f"{p}:{n}" for p, n in videos]
    args = [src, out, *(f"{k}={v}" for k, v in MICS.items()), f"joined={joined}", *plan_args]
    ranges = mk.main(args)
    say(f"2. Built {os.path.basename(out)} (written as FCPXML 1.14): {len(ranges)} video(s) in one timeline "
        f"({time.time() - t1:.1f}s)")
    mic_clips = getattr(mk, "LAST_MIC_CLIPS", None) or {}
    if mic_clips:
        say("   audio clips written: " + ", ".join(f"{n} {c}" for n, c in sorted(mic_clips.items())))
    if getattr(mk, "LAST_MIC_UNCOVERED", 0):
        say(f"   ⚠ {mk.LAST_MIC_UNCOVERED} audio frame(s) inside the cuts have no audio under them (left silent)")

    # 3. import → one copy (primary); original archived
    phase("Importing into Resolve")
    t1 = time.time()
    g = run_script("import_into_resolve.py", {"XML": os.path.basename(out), "LABEL": LABEL, "OUT_DIR": OUT_DIR,
                                          "ARCHIVE": bool(ARCHIVE), "RAW": RAW, "MICS": MICS, "PLAN_FILE": PLAN_FILE,
                                              "MIC_FILES": {n: a for n, (_, a, *_) in wavs.items()},
                                              "MIC_CLIPS": dict(getattr(mk, "LAST_MIC_CLIPS", None) or {}),
                                              "MIC_PIECES": (os.path.basename(out).rsplit(".", 1)[0] + "_mics.json"
                                                             if getattr(mk, "LAST_MIC_PIECES", None) else None),
                                              "ATEM_FILE": getattr(mk, "LAST_ATEM", None)}, r)
    say(f"3. Import done ({time.time() - t1:.1f}s)")
    if g.get("IMPORT_ERROR"):
        raise RuntimeError(f"the import stopped ({g['IMPORT_ERROR']}) — not splitting "
                           "(delete any new multicam copy and joined timeline before rerunning)")
    if not g.get("CHECK_OK", True):
        raise RuntimeError("the imported multicam copy failed its self-check — not splitting "
                           "(delete the new copy and the joined timeline before rerunning)")

    # 4. split into one timeline per video
    phase("Cutting into one timeline per video")
    t1 = time.time()
    run_script("split_into_videos.py", {"RANGES": os.path.basename(out).rsplit(".", 1)[0] + "_ranges.json",
                                        "SEQ_BIN": SEQ_BIN, "OUT_DIR": OUT_DIR}, r)
    say(f"4. Split done ({time.time() - t1:.1f}s)")


try:
    main()
    say(f"\nTotal time: {time.time() - _T0:.1f}s")
except (Exception, SystemExit) as exc:                # write_timeline_xml stops with SystemExit
    say(f"\n✗ STOPPED after {time.time() - _T0:.1f}s: {exc}")
finally:
    try:
        with open(os.path.join(OUT_DIR, f"cut_through_{LABEL}.txt"), "w", encoding="utf-8") as fh:
            fh.write("\n".join(_lines) + "\n")
    except Exception as exc:
        print(f"(Couldn't save report: {exc})")
    for _k in ("LABEL", "MICS", "SEQ_BIN", "RAW", "ARCHIVE", "OUT_DIR", "PLAN_FILE", "PLAN_FILES", "DAY_FILE"):   # the console keeps run-line settings between runs
        globals().pop(_k, None)
