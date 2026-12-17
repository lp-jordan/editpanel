#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through headless, morning Build step 1: put the overnight run's footage into Resolve and make its
multicam, then check it is the multicam the plans were made for. Plan: docs/cut-through-headless-plan.md.

  1. Imports the exact files the day file names (prepare_folder.py) into the project's footage bin,
     keeping the project's own bin layout: <FOOTAGE_BIN> / <shoot folder> / CAM n, and
     <FOOTAGE_BIN> / <shoot folder> / AUDIO / <take> for the mixer's mic files (never the LTC track).
     A file already in the media pool (same path) is used where it is.
     A Redo (redo_<LABEL>.json) adds only what's missing, beside the first run's footage and multicam.
  2. Sets the Start TC of any clip Prep placed by picture (its file's timecode was wrong: a TC-1 not
     plugged in, the ATEM's own clock), then makes the multicam the way the multicam button does (create_multicam.py):
     cameras 1–4 and 6, synced by timecode, angles named by camera number, into SEQUENCES / MC.
     The mixer's mics stay plain clips; Build places them from the day file.
  3. Exports it and compares it with the day file: start timecode, angles, length (to the frame).
     A mismatch stops here, before anything is built.
A Sync only shoot (day "sync_only") ends here, with sync_build.py: its mics are copies with real timecode and go
inside the multicam too, an angle per mixer track. Resolve not taking them that way leaves a multicam of the
cameras. Either way a starter timeline holds the multicam with every mic on its own track.
Writes OUT_DIR/headless_<LABEL>.json: {multicam, id (the new multicam's unique id), ok, checks}.
delete_original_mc.py reads the id after Build to remove this multicam once Build's copy is good.

Run in EditPanel's Resolve worker (or Resolve → Console → Py3, project open):
    LABEL="Session"; OUT_DIR=r"<run folder>"; exec(open(r"C:\\lp-app-ecosystem\\editpanel\\cut_through\\headless_media.py", encoding="utf-8").read())
Optional: FOOTAGE_BIN="FOOTAGE", DAY_FILE=r"…\\day_Session.json".
Report: OUT_DIR/headless_media_<LABEL>.txt.
"""
import importlib.util
import json
import os
import re
import xml.etree.ElementTree as ET
from fractions import Fraction
from typing import Any, List

LABEL = globals().get("LABEL", "")
OUT_DIR = globals().get("OUT_DIR") or os.path.expanduser("~/Desktop")
DAY_FILE = globals().get("DAY_FILE") or os.path.join(OUT_DIR, f"day_{LABEL}.json")
FOOTAGE_BIN = globals().get("FOOTAGE_BIN") or "FOOTAGE"
SEQ_BIN = globals().get("SEQ_BIN") or ""   # Sync only: the starter timeline's bin (default SEQUENCES)
MC_BIN = ["SEQUENCES", "MC"]              # where the multicam button puts multicams
PIPELINE = (os.path.dirname(os.path.abspath(globals()["__file__"])) if globals().get("__file__")
            else r"C:\lp-app-ecosystem\editpanel\cut_through")
_lines: List[str] = []


def _common():
    spec = importlib.util.spec_from_file_location("cut_through_common", os.path.join(PIPELINE, "common.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_c = _common()
_safe, walk, secs, frame_duration, export_multicam = _c._safe, _c.walk, _c.secs, _c.frame_duration, _c.export_multicam


def say(msg: str = "") -> None:
    print(msg)
    _lines.append(msg)


def phase(text: str) -> None:
    print(f"▸ {text}", flush=True)


def norm(p: str) -> str:
    return str(p or "").replace("/", "\\").lower()


def child(mp: Any, parent: Any, name: str) -> Any:
    for sub in _safe(lambda: parent.GetSubFolderList(), []) or []:
        if _safe(lambda: sub.GetName()) == name:
            return sub
    made = _safe(lambda: mp.AddSubFolder(parent, name))
    if not made:
        raise RuntimeError(f"Couldn't make the bin {name!r}")
    return made


def bin_path(mp: Any, parts: List[str]) -> Any:
    f = _c.bins_home(mp.GetRootFolder())
    for p in parts:
        f = child(mp, f, p)
    return f


def is_multicam(c: Any) -> bool:
    return "multicam" in str(_safe(lambda: c.GetClipProperty("Type"), "")).lower()


def session_bin(mp: Any, paths: set) -> Any:
    """The bin an earlier run's footage is in: the one above its CAM n bins (or the bin itself when the
    clips sit loose in it). None when none of these files is in the project."""
    root = mp.GetRootFolder()
    votes = {}
    for _, parent, f in _c._folders(root):
        n = sum(1 for c in _safe(lambda: f.GetClipList(), []) or [] if norm(_safe(lambda: c.GetClipProperty("File Path"), "")) in paths)
        if n:
            home = parent if re.match(r"cam\s*\d+$", str(_safe(lambda: f.GetName(), "")).strip(), re.I) else f
            k = _safe(lambda: home.GetUniqueId()) or id(home)
            votes[k] = (votes.get(k, (0, home))[0] + n, home)
    return max(votes.values(), key=lambda x: x[0])[1] if votes else None


def compare(xml: str, mc_name: str, day: dict) -> List[str]:
    """The made multicam vs the day file: [] when they match, else what differs."""
    res = re.search(r"<resources>.*?</resources>", xml, re.S).group(0)
    m = re.search(r'<media [^>]*name="%s"[^>]*>\s*<multicam ([^>]*)>(.*?)</multicam>' % re.escape(mc_name), res, re.S)
    if not m:
        return [f"no multicam {mc_name!r} in the export"]
    fd = frame_duration(xml, {mc_name})
    day_fd = Fraction(*day["frame_sec"])
    out = []
    if fd != day_fd:
        out.append(f"frame rate {float(1 / fd):.3f} vs the plans' {float(1 / day_fd):.3f}")
    tc = secs(_c.attrs(m.group(1)).get("tcStart", "0s"))
    if abs(float(tc) - day["tc_start_sec"]) > float(fd) / 2:
        out.append(f"starts at {float(tc):.3f}s vs the plans' {day['tc_start_sec']:.3f}s "
                   f"({(float(tc) - day['tc_start_sec']) / float(fd):+.1f} frames)")
    angles = re.findall(r'<mc-angle [^>]*name="([^"]+)"', m.group(2))
    punch = (day.get("punch") or {}).get("angle")
    want = [a for a in day["angles"] if a != punch or punch in angles]     # Build adds the punch-in angle
    if day.get("sync_only"):                                              # the mics are angles too (sync_build checks them)
        angles = [a for a in angles if a in want]
    if sorted(angles) != sorted(want):
        out.append(f"angles {angles} vs the plans' {want}")
    length = Fraction(0)
    # only the angle's own clips: an MXF comes wrapped (<clip><video offset=…>), and the offset inside the
    # wrapper is the file's timecode, not a place in the multicam (Apollo, 2026-12-15: read as 9.7 hours)
    for ang in ET.fromstring(f"<mc>{m.group(2)}</mc>").iter("mc-angle"):
        for el in ang:
            if "offset" in el.attrib:
                length = max(length, secs(el.get("offset")) + secs(el.get("duration", "0s")))
    if abs(float(length) - day["length_sec"]) > float(fd) * 1.5:
        out.append(f"length {float(length):.2f}s vs the plans' {day['length_sec']:.2f}s")
    return out


def _sync_build():
    spec = importlib.util.spec_from_file_location("cut_through_sync_build", os.path.join(PIPELINE, "sync_build.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def make_multicam(r: Any, mp: Any, clips: List[Any], day: dict, mc_bin: Any) -> List[Any]:
    """The multicam the way the multicam button makes it → what Resolve made ([] = nothing)."""
    mp.SetCurrentFolder(mc_bin)
    options = {"name": day["multicam"], "startTimecode": day["start_tc"],
               "frameRate": round(1 / float(Fraction(*day["frame_sec"])), 3),
               "angleSyncMode": r.MULTICAM_ANGLE_SYNC_TIMECODE,
               "angleNameMode": r.MULTICAM_ANGLE_NAME_CAMERA,
               "detectSameCameraClipsMode": r.MULTICAM_DETECT_BY_CAMERA_NUMBER,
               "createBinForSourceClips": False}
    return _safe(lambda: mp.CreateMulticamClip(clips, options)) or []


def multicam_with_mics(r: Any, project: Any, mp: Any, cams: List[Any], day: dict, mic_items: dict, mc_bin: Any, sb: Any):
    """Sync only: (multicam with the mics inside, {track: angle}), or (None, {}) when Resolve won't do it right.
    Tried with the angle called Mic n, then with a plain camera number (10 + n): which one Resolve groups a
    track's takes by isn't documented. A multicam that fails the check is removed again."""
    tries = (lambda ch: f"Mic {ch}", lambda ch: str(10 + ch))
    for tag in tries:
        for m in day["mics"]:
            _safe(lambda: mic_items[m["path"]].SetMetadata("Camera #", tag(m["mixer_channel"])))
        made = make_multicam(r, mp, cams + [mic_items[m["path"]] for m in day["mics"]], day, mc_bin)
        why = "Resolve didn't make it" if not made else f"Resolve split it into {len(made)} multicams" if len(made) > 1 else None
        if not why:
            _v, src, _gone = export_multicam(r, project, mp, made[0], LABEL, OUT_DIR)
            if not src:
                why = "couldn't export it to check"
            else:
                xml = open(src, encoding="utf-8").read()
                got = sb.mics_in_multicam(xml, day["multicam"], day)
                bad = compare(xml, day["multicam"], day) + got["problems"]
                if not bad:
                    return made[0], got["angles"]
                why = "; ".join(bad[:4])
        say(f"   mics inside the multicam (as {tag(day['mics'][0]['mixer_channel'])!r}): {why}")
        if made and not _safe(lambda: mp.DeleteClips(made), False):
            raise RuntimeError(f"Couldn't remove the multicam that didn't work: delete {day['multicam']!r} from {' / '.join(MC_BIN)}, then Build again")
    return None, {}


def main() -> None:
    r = globals().get("resolve")
    if r is None:
        import DaVinciResolveScript as dvr  # type: ignore
        r = dvr.scriptapp("Resolve")
    if getattr(r, "MULTICAM_ANGLE_SYNC_TIMECODE", None) is None:
        raise RuntimeError("Making multicams needs Resolve 21.1 or later")
    project = r.GetProjectManager().GetCurrentProject()
    mp = project.GetMediaPool()
    day = json.load(open(DAY_FILE, encoding="utf-8"))
    if day.get("source") != "folder":
        raise RuntimeError(f"{os.path.basename(DAY_FILE)} wasn't made from a footage folder (Prep read a multicam): use Build")
    mc_name = day["multicam"]
    session = os.path.basename(str(day["folder"]).rstrip("\\/"))
    say(f"Resolve {_safe(lambda: r.GetVersionString(), '?')} — project '{project.GetName()}' — headless {LABEL}: "
        f"{session} → multicam {mc_name}")

    # 0. an earlier morning run's multicam (by id) is used again; any other one of that name stops here
    state_path = os.path.join(OUT_DIR, f"headless_{LABEL}.json")
    state = json.load(open(state_path, encoding="utf-8")) if os.path.isfile(state_path) else {}
    redo_path = os.path.join(OUT_DIR, f"redo_{LABEL}.json")
    redo = json.load(open(redo_path, encoding="utf-8")) if os.path.isfile(redo_path) else None
    mc_bin = (redo and _c.bin_with(mp.GetRootFolder(), lambda c: is_multicam(c) and c.GetName() == redo.get("of"))) \
        or bin_path(mp, MC_BIN)
    existing = [c for c in _safe(lambda: mc_bin.GetClipList(), []) or [] if _safe(lambda: c.GetName()) == mc_name]
    mine = [c for c in existing if state.get("id") and _safe(lambda: c.GetUniqueId()) == state["id"]]
    if existing and not mine:
        raise RuntimeError(f"A multicam named {mc_name!r} is already in {' / '.join(MC_BIN)} and this run didn't make it — "
                           "rename or remove it, then Build again")

    # 1. the files, into the footage bin
    phase("Importing the footage")
    in_pool, copies = {}, {}
    for _, c in walk(mp.GetRootFolder(), set()):
        fp = norm(_safe(lambda: c.GetClipProperty("File Path"), ""))
        if fp:
            in_pool.setdefault(fp, c)
            copies.setdefault(fp, []).append(c)
    groups = {}
    for p in day["picture_clips"]:
        if p.get("punch"):
            continue                                 # Camera 1's own files again: Build adds the punch-in angle
        groups.setdefault((f"CAM {p.get('card_cam') or _c.cam_no(p['angle'])}",), []).append(p["path"])
    for m in day["mics"]:
        if not m.get("camera"):
            groups.setdefault(("AUDIO", m.get("take") or "mixer"), []).append(m["path"])
    beside = redo and session_bin(mp, {norm(p["path"]) for p in day["picture_clips"]})
    into = _safe(lambda: beside.GetName(), "?") if beside else f"{FOOTAGE_BIN} / {session}"
    imported = reused = 0
    failed = []
    for sub, paths in sorted(groups.items()):
        want = sorted(set(paths))
        new = [p for p in want if norm(p) not in in_pool]
        reused += len(want) - len(new)
        if not new:
            continue
        missing = [p for p in new if not os.path.isfile(p)]
        if missing:
            raise RuntimeError(f"{len(missing)} file(s) the plans use are gone, e.g. {missing[0]}")
        folder = beside or bin_path(mp, [FOOTAGE_BIN, session])
        for p in sub:
            folder = child(mp, folder, p)
        mp.SetCurrentFolder(folder)
        got = _safe(lambda: mp.ImportMedia(new), []) or []
        for c in got:
            in_pool.setdefault(norm(_safe(lambda: c.GetClipProperty("File Path"), "")), c)
        imported += len(got)
        failed += [p for p in new if norm(p) not in in_pool]
    say(f"1. Footage into {into}: {imported} imported, {reused} already in the project")
    if failed:
        raise RuntimeError(f"Resolve didn't import {len(failed)} file(s), e.g. {failed[0]}")

    # Sync only: the mics' timecode, as Resolve read it from the copies
    sync = bool(day.get("sync_only"))
    sb = _sync_build() if sync else None
    mic_items = {}
    if sync:
        for m in day["mics"]:
            c = in_pool.get(norm(m["path"]))
            if c is None:
                raise RuntimeError(f"{m['path']} isn't in the media pool")
            if str(_safe(lambda: c.GetClipProperty("Start TC")) or "") != m["start_tc"]:
                _safe(lambda: c.SetClipProperty("Start TC", m["start_tc"]), False)
                if str(_safe(lambda: c.GetClipProperty("Start TC")) or "") != m["start_tc"]:
                    say(f"   ⚠ {m['name']}: Start TC reads {_safe(lambda: c.GetClipProperty('Start TC'))}, should be {m['start_tc']}")
            mic_items[m["path"]] = c

    # 2. the multicam, as the multicam button makes it
    if mine:
        mc = mine[0]
        say(f"2. Using the multicam an earlier run made ({mc_name})")
    else:
        phase("Making the multicam")
        cams = []
        for p in day["picture_clips"]:
            if p.get("punch"):
                continue
            c = in_pool.get(norm(p["path"]))
            n = _c.cam_no(p["angle"])
            if c is None:
                raise RuntimeError(f"{p['path']} isn't in the media pool")
            if p.get("file_tc"):                     # Prep placed it by picture: its own timecode is wrong
                want = p["start_tc"]
                # every copy of the file in the project: Resolve may pick any of them for the cut
                for one in copies.get(norm(p["path"])) or [c]:
                    if str(_safe(lambda: one.GetClipProperty("Start TC")) or "") == want:
                        continue
                    _safe(lambda: one.SetClipProperty("Start TC", want), False)
                    if str(_safe(lambda: one.GetClipProperty("Start TC")) or "") != want:
                        raise RuntimeError(f"Couldn't set {os.path.basename(p['path'])}'s Start TC to {want} "
                                           f"(its file says {p['file_tc']}, which is wrong) — set it in Clip Attributes, then Build again")
                    say(f"   {os.path.basename(p['path'])}: Start TC {p['file_tc']} → {want} (placed by picture)")
            if str(_safe(lambda: c.GetMetadata("Camera #")) or "") != str(n):
                if not _safe(lambda: c.SetMetadata("Camera #", str(n)), False):
                    say(f"   ⚠ couldn't tag {os.path.basename(p['path'])} as camera {n}")
            cams.append((n, p["from_sec"], c))
        cams.sort(key=lambda x: (x[0], x[1]))
        mc, mic_angles = None, {}
        if mic_items:
            mc, mic_angles = multicam_with_mics(r, project, mp, [c for _, _, c in cams], day, mic_items, mc_bin, sb)
        made = [mc] if mc else make_multicam(r, mp, [c for _, _, c in cams], day, mc_bin)
        if not made:
            raise RuntimeError("Resolve didn't make the multicam")
        if len(made) > 1:
            raise RuntimeError(f"Resolve split the cameras into {len(made)} multicams — check the clips' timecode")
        mc = made[0]
        state = {"multicam": mc_name, "id": _safe(lambda: mc.GetUniqueId()), "ok": False}
        if sync:
            state["mic_angles"] = {str(k): v for k, v in mic_angles.items()}
        json.dump(state, open(state_path, "w", encoding="utf-8"), indent=1)
        say(f"2. Made {mc_name} in {' / '.join(MC_BIN)} from {len(cams)} camera clip(s)"
            + (f" and the mics: {', '.join(f'Mic {k} = {v}' if v != f'Mic {k}' else v for k, v in mic_angles.items())}" if mic_angles
               else "; Resolve wouldn't take the mics inside it, so they're on the timeline only" if mic_items else ""))

    # 3. is it the multicam the plans were made for?
    phase("Checking the multicam against the plans")
    _v, src, gone = export_multicam(r, project, mp, mc, LABEL, OUT_DIR)
    if not src:
        raise RuntimeError("Couldn't export the multicam to check it")
    diffs = compare(open(src, encoding="utf-8").read(), mc_name, day)
    state.update({"ok": not diffs, "checks": diffs})
    json.dump(state, open(state_path, "w", encoding="utf-8"), indent=1)
    if diffs:
        raise RuntimeError("the multicam isn't the one the plans were made for: " + "; ".join(diffs))
    say(f"3. Matches the plans: starts {day['start_tc']}, angles {day['angles']}, {day['length_sec'] / 60:.1f} min "
        f"(throwaway timeline deleted: {gone})")
    if sync:
        phase("Making the timeline")
        seq = _c.find_bin(mp.GetRootFolder(), "SEQUENCES") if not SEQ_BIN else bin_path(mp, [p.strip() for p in SEQ_BIN.split(" / ") if p.strip() and p.strip().lower() != "master"])
        state["timeline"] = sb.starter_timeline(project, mp, mc, day, seq or bin_path(mp, ["SEQUENCES"]), mic_items, say)
        json.dump(state, open(state_path, "w", encoding="utf-8"), indent=1)


try:
    main()
except Exception as exc:
    say(f"\n✗ STOPPED: {exc}")
finally:
    try:
        with open(os.path.join(OUT_DIR, f"headless_media_{LABEL}.txt"), "w", encoding="utf-8") as fh:
            fh.write("\n".join(_lines) + "\n")
    except Exception as exc:
        print(f"(Couldn't save report: {exc})")
    for _k in ("LABEL", "OUT_DIR", "DAY_FILE", "FOOTAGE_BIN", "SEQ_BIN"):
        globals().pop(_k, None)
