#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through headless step 1 (Prep from a folder): describe a shoot from its footage folder, with no
Resolve — the overnight run's stand-in for prepare_multicam.py. Plan: docs/cut-through-headless-plan.md.

Writes the same day_<LABEL>.json prepare_multicam.py writes (Transcribe, Videos, Plan and Build read
only that), describing the multicam the morning Build will make from the same files with the
multicam button's rules (helper/commands/create_multicam.py): cameras 1–4 and 6 (slate), angles
"Camera N", synced by timecode, starting at the earliest camera clip.

Folder layout (any depth under FOLDER):
  …/A CAM/… (B, C, D)  camera cards (.mxf .mp4 .mov), timecoded by Deity TC-1s: A–D = Camera 1–4.
  …/CAM <n>/…        also camera clips, Camera n
  …/<Session> CAM <n> NN.mp4  the ATEM's own recording (its ISO files, by name). With cards in the
                     folder only ATEM input 6 (the slate) is used, as Camera 6; inputs 1–4 are listed
                     in the day file ("atem") for the picture check. With no cards, the ATEM inputs are
                     the cameras.
  Copies still in progress (".ingesting"), hidden files and empty files are skipped.
  …/AUDIO/<take>/…   the mixer's takes (Allen & Heath CQ: one mono WAV per channel, e.g.
                     CQ-MT030/01MIC1.WAV; the channel is the name's leading number). One
                     multichannel WAV per take also works (channel n = the file's nth channel).
The mixer's files have no timecode of their own: the LTC track (LTC_CHANNEL, default 7, else
whichever channel decodes as LTC) is decoded through each take. A take with no LTC, or whose time
isn't during the cameras (an older shoot left on the mixer's card), is listed and left out. Each take (ltc.py), and every take is cut into pieces at its skips and where its clock
drifts, each piece placed at its own true time. Mic entries are per piece, so the lost seconds of a
skip become a real gap.

Settings (globals, or key=value on the command line):
  FOLDER   the shoot folder                      LABEL   the run's label
  OUT_DIR  the run folder                        MC      the multicam's name (default LABEL)
  ROLES    mixer channel → the angle of the person on that mic, "1=Camera 2;2=Camera 3"
  LTC_CHANNEL  7                                 AUDIO_SHIFT_FRAMES  0 (+ = mics later, the
                                                 wireless delay; measured on a real shoot)
  FFMPEG   ffmpeg to read clip timecode (env FFMPEG_PATH, else ffmpeg on the PATH)
  PICTURE_CHECK  1 (default): with cards and an ATEM recording, check every card against the ATEM by
           picture (picture_check.py): camera numbers follow the ATEM inputs, a card with wrong
           timecode is placed by picture (its file_tc + start_tc go in the day file; the morning Build
           sets the clip's Start TC), the ATEM's clips move onto the TC-1s' clock, and an ATEM input no
           card covers becomes that camera. 0 = off.
No ROLES (or no AUDIO folder): the day's audio is Camera 1's own sound, as prepare_multicam.py does
for a multicam without mic WAVs.

Run with the transcription pack's Python (ltc.py needs numpy):
    python prepare_folder.py FOLDER="D:\\Shoots\\Session" LABEL=Session OUT_DIR="…" ROLES="1=Camera 2"
Report: OUT_DIR/day_prep_<LABEL>.txt. Nothing in FOLDER is ever written.
"""
import importlib.util
import json
import os
import re
import subprocess
import sys
from fractions import Fraction
from typing import Dict, List, Optional

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import ltc  # noqa: E402


def _common():
    spec = importlib.util.spec_from_file_location("cut_through_common", os.path.join(HERE, "common.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_c = _common()

CAMERAS = {1, 2, 3, 4, 6}                 # as the multicam button: 1–4 = angles, 6 = slate
VIDEO_EXTS = {".mxf", ".mp4", ".mov"}
AUDIO_EXTS = {".wav", ".bwf"}
CAM_RE = re.compile(r"CAM\s*0*(\d+)", re.IGNORECASE)
LETTER_RE = re.compile(r"^([A-D])\s*[-_ ]?\s*CAM$", re.IGNORECASE)            # "A CAM" → Camera 1
ATEM_FILE_RE = re.compile(r"\bCAM\s*0*(\d+)\s+\d+\.(?:mp4|mov)$", re.IGNORECASE)   # "<Session> CAM 1 01.mp4"
TEMP_RE = re.compile(r"\.ingesting$|\.ci-\d+", re.IGNORECASE)
AUDIO_DIR_RE = re.compile(r"^audio$", re.IGNORECASE)
_lines: List[str] = []


def say(msg: str = "") -> None:
    print(msg, flush=True)
    _lines.append(msg)


def phase(text: str) -> None:
    print(f"▸ {text}", flush=True)


def settings(argv: List[str]) -> Dict[str, str]:
    g = {k: v for k, v in globals().items() if k.isupper() and isinstance(v, str)}
    for a in argv:
        if "=" in a:
            k, v = a.split("=", 1)
            g[k.strip().upper()] = v.strip()
    return g


def parse_roles(text: str) -> Dict[int, str]:
    """"1=Camera 2;2=Camera 3" → {1: "Camera 2", 2: "Camera 3"}."""
    out = {}
    for part in re.split(r"[;,\n]", text or ""):
        if "=" in part:
            ch, angle = part.split("=", 1)
            if ch.strip().isdigit() and angle.strip():
                out[int(ch.strip())] = angle.strip()
    return out


# ── cameras ──────────────────────────────────────────────────────────────────────────────────────

FPS_TEXT = {"23.98": "24000/1001", "23.976": "24000/1001", "29.97": "30000/1001", "59.94": "60000/1001",
            "47.95": "48000/1001", "24": "24/1", "25": "25/1", "30": "30/1", "50": "50/1", "60": "60/1", "48": "48/1"}


def probe(ffmpeg: str, path: str) -> Optional[dict]:
    """A clip's timecode, frame rate, length and whether it has sound, from ffmpeg's own report."""
    try:
        r = subprocess.run([ffmpeg, "-hide_banner", "-i", path], capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=60)
    except Exception:
        return None
    t = r.stderr
    tc = re.search(r"timecode\s*:\s*(\d\d:\d\d:\d\d[:;]\d\d)", t)
    dur = re.search(r"Duration:\s*(\d+):(\d+):([\d.]+)", t)
    fps = re.search(r"Video:.*?,\s*([\d.]+)\s*fps", t)
    if not (tc and dur and fps):
        return None
    fr = FPS_TEXT.get(fps.group(1))
    if not fr:
        n = float(fps.group(1))
        fr = f"{round(n)}/1"
    fd = ltc.frame_duration(fr)
    seconds = int(dur.group(1)) * 3600 + int(dur.group(2)) * 60 + float(dur.group(3))
    return {"tc": tc.group(1), "fd": fd, "frames": int(round(seconds / float(fd))),
            "audio": bool(re.search(r"Stream #\d+:\d+.*?Audio:", t))}


def usable(root: str, f: str) -> bool:
    """Not hidden, not a copy still in progress, not empty."""
    if f.startswith(".") or TEMP_RE.search(f):
        return False
    try:
        return os.path.getsize(os.path.join(root, f)) > 0
    except OSError:
        return False


def folder_cam(part: str) -> Optional[int]:
    m = LETTER_RE.match(part.strip())
    if m:
        return ord(m.group(1).upper()) - 64
    m = CAM_RE.search(part)
    return int(m.group(1)) if m else None


def find_cameras(folder: str) -> List[dict]:
    """Every camera clip: {cam, path, name, atem} — atem = the ATEM's own recording of input `cam`."""
    out = []
    for root, dirs, files in os.walk(folder):
        dirs[:] = [d for d in dirs if not d.startswith(".") and not AUDIO_DIR_RE.match(d) and d.lower() != "cutthrough"]
        rel = os.path.relpath(root, folder).split(os.sep)
        cam = next((n for part in reversed(rel) for n in [folder_cam(part)] if n is not None), None)
        for f in sorted(files):
            if os.path.splitext(f)[1].lower() not in VIDEO_EXTS or not usable(root, f):
                continue
            m = ATEM_FILE_RE.search(f)
            if m:
                out.append({"cam": int(m.group(1)), "path": os.path.join(root, f), "name": f, "atem": True})
            elif cam is not None:
                out.append({"cam": cam, "path": os.path.join(root, f), "name": f, "atem": False})
    return out


# ── mixer ────────────────────────────────────────────────────────────────────────────────────────

def find_takes(folder: str) -> List[dict]:
    """Every take under an AUDIO folder: {take, dir, files: {channel: path}} (or poly: path)."""
    takes = []
    for root, dirs, files in os.walk(folder):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        parts = os.path.relpath(root, folder).split(os.sep)
        if not any(AUDIO_DIR_RE.match(p) for p in parts):
            continue
        wavs = sorted(f for f in files if os.path.splitext(f)[1].lower() in AUDIO_EXTS and usable(root, f))
        if not wavs:
            continue
        chans = {}
        for f in wavs:
            m = re.match(r"^(?:CH)?\s*(\d{1,2})", f, re.IGNORECASE)
            if m:
                chans.setdefault(int(m.group(1)), os.path.join(root, f))
        take = {"take": os.path.basename(root), "dir": root, "files": chans}
        if len(wavs) == 1 and len(chans) <= 1:
            take["poly"] = os.path.join(root, wavs[0])
        takes.append(take)
    return takes


def quick_ltc(path: str, idx: int, fd: Fraction) -> Optional[dict]:
    """10 s of one channel, a third of the way in: LTC there? → the take's rough time span in
    frames {start, end} (exact enough to tell whether it's during the cameras), else None."""
    try:
        w = ltc.Wav(path)
        if idx >= w.channels:
            return None
        n = int(10 * w.rate)
        at = max(0, min(w.frames // 3, w.frames - n))
        fr = ltc.decode(w.read(at, n, idx), fd, w.rate, at)
    except Exception:
        return None
    if len(fr) < 0.5 * 10 / float(fd):
        return None
    pos, f = fr[0]
    start = f - pos / w.rate / float(fd)
    return {"start": start, "end": start + w.frames / w.rate / float(fd)}


def find_ltc(take: dict, preferred: int, fd: Fraction):
    """The take's LTC channel: `preferred` if it decodes, else any channel that does (last first).
    → (channel, quick_ltc result) or (None, None)."""
    if take.get("poly"):
        try:
            n = ltc.Wav(take["poly"]).channels
        except Exception:
            return None, None
        chans = list(range(1, n + 1))
    else:
        chans = sorted(take["files"])
    order = ([preferred] if preferred in chans else []) + [c for c in sorted(chans, reverse=True) if c != preferred]
    for ch in order:
        q = quick_ltc(take["poly"], ch - 1, fd) if take.get("poly") else quick_ltc(take["files"][ch], 0, fd)
        if q:
            return ch, q
    return None, None


def take_ltc(take: dict, ltc_ch: int, fd: Fraction) -> dict:
    """Decode one take's LTC → its pieces (ltc.pieces) + the file it was read from."""
    if take.get("poly"):
        path, idx = take["poly"], ltc_ch - 1
    else:
        path, idx = take["files"].get(ltc_ch), 0
    if not path:
        return {"error": f"no channel {ltc_ch} file", "pieces": [], "skips": [], "coverage": 0.0}
    try:
        frames, w = ltc.read_file(path, fd, idx)
    except Exception as exc:
        return {"error": str(exc), "pieces": [], "skips": [], "coverage": 0.0}
    res = ltc.pieces(frames, fd, w.rate, w.frames)
    res.update({"rate": w.rate, "samples": w.frames, "path": path})
    return res


# ── day file ─────────────────────────────────────────────────────────────────────────────────────

def place_by_picture(cards: List[dict], atem: List[dict], ffmpeg: str, folder: str, notes: List[str],
                     run: bool = True) -> dict:
    """Check the cards against the ATEM's recording (picture_check.py) and apply it, in place:
    camera numbers follow the ATEM inputs, a card whose timecode is wrong is placed by picture, the
    ATEM's clips move onto the TC-1s' clock. → {atem_offset, cards, atem_used (ATEM clips to use:
    the slate and any input no card covers)}."""
    card_cams = {c["cam"] for c in cards}
    res = {"atem_offset": None, "cards": {}, "still_inputs": []}
    all_matched = False
    if run:
        import picture_check
        r = picture_check.check(cards, atem, ffmpeg, say, phase)
        res.update({"atem_offset": r["atem_offset"], "still_inputs": r["still_inputs"]})
        rel = lambda p: os.path.relpath(p, folder)
        # 1. which ATEM input each card folder is (most of its clips agree)
        votes: Dict[str, Dict[int, int]] = {}
        for c in cards:
            m = r["clips"].get(c["path"])
            if m:
                votes.setdefault(os.path.dirname(c["path"]), {}).setdefault(m["input"], 0)
                votes[os.path.dirname(c["path"])][m["input"]] += 1
        want = {d: max(v.items(), key=lambda kv: kv[1])[0] for d, v in votes.items()}
        taken = [i for i in want.values()]
        clash = {i for i in taken if taken.count(i) > 1}
        for d, i in sorted(want.items()):
            if i in clash:
                notes.append(f"{rel(d)} and another card both look like ATEM input {i}: kept their folder numbers")
        mapping = {d: i for d, i in want.items() if i not in clash}
        used = set(mapping.values())
        for d in sorted({os.path.dirname(c["path"]) for c in cards}):
            own = next(c["cam"] for c in cards if os.path.dirname(c["path"]) == d)
            if d not in mapping:
                free = own if own not in used else next((n for n in (1, 2, 3, 4) if n not in used), own)
                mapping[d] = free
            used.add(mapping[d])
            if mapping[d] != own:
                notes.append(f"{rel(d)} is ATEM input {mapping[d]}: Camera {mapping[d]}"
                             if d in want and d not in [x for x in want if want[x] in clash]
                             else f"{rel(d)} moved to Camera {mapping[d]} (its number was taken)")
        for c in cards:
            c["cam"] = mapping[os.path.dirname(c["path"])]
        all_matched = not clash and set(want) == {os.path.dirname(c["path"]) for c in cards}
        # 2. each card clip's start: its timecode, unless the picture says otherwise
        for c in cards:
            m = r["clips"].get(c["path"])
            if m is None:
                why = next((w for p, w in r["unmatched"] if p == c["path"]), "")
                notes.append(f"{rel(c['path'])}: not checked against the ATEM ({why}); placed by its timecode")
                continue
            res["cards"][rel(c["path"])] = {"input": m["input"], "score": m["score"], "off_by_frames": m["off_by_frames"]}
            if not m["tc_ok"]:
                c["in_f"], c["tc_fixed"] = m["true_in_f"], True
                notes.append(f"{rel(c['path'])}: timecode {m['off_by_frames'] * float(c['fd']):+.1f} s off the other "
                             "cameras (TC-1 not driving it?): placed by picture")
        # 3. the ATEM's clips onto the TC-1s' clock
        off = r["atem_offset"]
        if off is None:
            notes.append("No card matched the ATEM's recording: ATEM angles placed by the ATEM's own clock")
        elif off:
            for a in atem:
                a["in_f"] += off
                a["tc_fixed"] = True
            notes.append(f"ATEM clock {abs(off)} frame(s) {'ahead of' if off < 0 else 'behind'} the TC-1s: corrected")
        if r["still_inputs"]:
            notes.append(f"ATEM input(s) {r['still_inputs']} have no picture: left out")
    else:
        notes.append("Picture check off: cards placed by their timecode, ATEM angles by the ATEM's clock")
    covered = {c["cam"] for c in cards}
    use = []
    for a in atem:
        if a["cam"] == 6 and 6 not in card_cams:
            use.append(a)
        elif (all_matched and res["atem_offset"] is not None and a["cam"] in (1, 2, 3, 4)
              and a["cam"] not in covered and a["cam"] not in res["still_inputs"]):
            use.append(a)
    for n in sorted({a["cam"] for a in use if a["cam"] != 6}):
        notes.append(f"Camera {n} comes from the ATEM's recording (no card for input {n})")
    res["atem_used"] = use
    return res


def build_day(st: Dict[str, str]) -> dict:
    folder = st.get("FOLDER") or ""
    if not os.path.isdir(folder):
        raise RuntimeError(f"Footage folder not found: {folder!r}")
    label = st.get("LABEL") or os.path.basename(folder.rstrip("\\/"))
    ffmpeg = st.get("FFMPEG") or os.environ.get("FFMPEG_PATH") or "ffmpeg"
    roles = parse_roles(st.get("ROLES", ""))
    ltc_ch = int(st.get("LTC_CHANNEL") or 7)
    shift = int(st.get("AUDIO_SHIFT_FRAMES") or 0)

    phase("Reading the camera clips")
    notes: List[str] = []
    found = find_cameras(folder)
    left_out = sorted({c["cam"] for c in found if c["cam"] not in CAMERAS})
    probed = []
    for c in found:
        if c["cam"] not in CAMERAS:
            continue
        p = probe(ffmpeg, c["path"])
        if p is None:
            say(f"   ✗ {os.path.relpath(c['path'], folder)}: no timecode or frame rate — left out")
            continue
        probed.append({**c, **p, "tc_fixed": False})
    if not probed:
        raise RuntimeError("No timecoded camera clips (A–D CAM or CAM n folders, or an ATEM recording) under " + folder)
    cards = [c for c in probed if not c["atem"]]
    atem = [c for c in probed if c["atem"]]
    basis = cards or atem
    rates = sorted({str(c["fd"]) for c in basis})
    fd = min((c["fd"] for c in basis), key=lambda f: sum(1 for c in basis if c["fd"] != f))   # the most common
    if len(rates) > 1:
        say(f"   ⚠ mixed frame rates {rates}: using {fd}")
    fps = 1 / float(fd)
    for c in probed:
        c["in_f"] = _c.tc_to_frames(c["tc"], 1 / float(c["fd"]))
    drop = _c._is_drop_frame(basis[0]["tc"])
    if atem:
        say(f"ATEM recording: inputs {sorted({c['cam'] for c in atem})}" + ("" if cards else " — used as the cameras"))
    check = None
    if cards and atem:
        check = place_by_picture(cards, atem, ffmpeg, folder, notes, st.get("PICTURE_CHECK", "1") != "0")
    clips = cards + (check["atem_used"] if check else []) if cards else atem
    aside = [c for c in atem if c not in clips] if cards else []
    origin = min(c["in_f"] for c in clips)

    def sec(frames) -> float:
        return float(Fraction(frames) * fd)

    angles = [f"Camera {n}" for n in sorted({c["cam"] for c in clips})]
    pics, cams, pictures, length = [], [], [], 0
    for c in sorted(clips, key=lambda c: (c["cam"], c["in_f"])):
        a, b = c["in_f"] - origin, c["in_f"] - origin + c["frames"]
        length = max(length, b)
        item = {"angle": f"Camera {c['cam']}", "path": c["path"], "file_zero_sec": sec(a),
                "from_sec": sec(a), "to_sec": sec(b), "start_tc": _c.frames_to_tc(c["in_f"], fps, drop)}
        if c["tc_fixed"]:
            item["file_tc"] = c["tc"]               # what the file says; the morning Build sets start_tc
        pics.append(item)
        if c["cam"] != 6:
            pictures.append((Fraction(a) * fd, Fraction(b) * fd))
        if c["audio"]:
            cams.append({**item, "name": c["name"], "channels": 1, "camera": True})
    say(f"Cameras: {len(clips)} clip(s) on {angles}" + (f"; left out cameras {left_out}" if left_out else "")
        + f"; {fps:.3f} fps; multicam starts {_c.frames_to_tc(origin, fps, drop)}")

    # the mixer
    mics, mixer = [], {"ltc_channel": ltc_ch, "roles": {str(k): v for k, v in roles.items()},
                       "shift_frames": shift, "takes": []}
    takes = find_takes(folder)
    if takes and roles:
        bad = [a for a in roles.values() if a not in angles]
        if bad:
            raise RuntimeError(f"ROLES names angle(s) {bad} that no camera folder makes (angles: {angles})")
    mixer["not_this_shoot"] = []
    slack = 60 / float(fd)                              # a minute either side of the cameras
    for i, take in enumerate(takes, 1):
        phase(f"Looking for timecode on mixer take {i}/{len(takes)} ({take['take']})")
        ch, q = find_ltc(take, ltc_ch, fd)
        if ch is None:
            mixer["not_this_shoot"].append({"take": take["take"], "why": "no timecode"})
            continue
        if q["end"] < origin - slack or q["start"] > origin + length + slack:
            mixer["not_this_shoot"].append({"take": take["take"], "why": "not during the cameras",
                                            "tc": _c.frames_to_tc(int(q["start"]), fps, drop)})
            continue
        phase(f"Reading timecode on mixer take {take['take']} (channel {ch})")
        res = take_ltc(take, ch, fd)
        t = {"take": take["take"], "ltc_channel": ch, "_span": (q["start"], q["end"]), "coverage": round(res.get("coverage", 0.0), 3),
             "drift_ppm": None if res.get("drift_ppm") is None else round(res["drift_ppm"], 1),
             "pieces": len(res["pieces"]), "skips": [], "error": res.get("error")}
        if not res["pieces"]:
            t["error"] = t["error"] or "no readable timecode"
            say(f"   ✗ take {take['take']}: {t['error']} — its mics are left out (the cut uses camera audio there)")
            mixer["takes"].append(t)
            continue
        rate = res["rate"]
        for s in res["skips"]:
            at = (s["tc_after"] - origin) * float(fd)          # where the new time starts in the multicam
            t["skips"].append({"mc_sec": round(at, 3), "lost_sec": round(s["lost_sec"], 3)})
        if take.get("poly"):
            t["error"] = "one multichannel file per take: Transcribe can't read one channel of it yet"
            say(f"   ✗ take {take['take']}: {t['error']} — its mics are left out")
            mixer["takes"].append(t)
            continue
        for mch, angle in sorted(roles.items()):
            path = take["files"].get(mch)
            if not path:
                say(f"   ⚠ take {take['take']}: no file for channel {mch} ({angle})")
                continue
            for p in res["pieces"]:
                start_mc = (p["tc_from"] - origin + shift) * float(fd)          # true time of the piece's first sample
                f_from, f_to = p["file_from"] / rate, p["file_to"] / rate
                mics.append({"name": os.path.basename(path), "angle": angle, "path": path,
                             "file_zero_sec": round(start_mc - f_from, 6),
                             "from_sec": round(start_mc, 6), "to_sec": round(start_mc + (f_to - f_from), 6),
                             "channels": 1, "take": take["take"], "mixer_channel": mch})
        mixer["takes"].append(t)
        say(f"   take {take['take']}: LTC on channel {ch}, {t['coverage']:.0%} readable, drift "
            f"{'?' if t['drift_ppm'] is None else t['drift_ppm']} ppm, {t['pieces']} piece(s)"
            + "".join(f"; SKIP at {s['mc_sec'] / 60:.2f} min ({s['lost_sec']:+.1f}s lost)" for s in t["skips"]))
    if mixer["not_this_shoot"]:
        nt = mixer["not_this_shoot"]
        say(f"   {len(nt)} mixer take(s) not from this shoot, left out: "
            + ", ".join(f"{t['take']} ({t['why']}{' ' + t['tc'] if t.get('tc') else ''})" for t in nt))
    used = [t for t in mixer["takes"] if not t.get("error")]
    spans = sorted((t["_span"][0], t["_span"][1], t["take"]) for t in mixer["takes"] if t.get("_span"))
    for (a0, a1, an), (b0, b1, bn) in zip(spans, spans[1:]):
        if b0 < a1:
            notes.append(f"Mixer takes {an} and {bn} cover the same time of day: from different days? "
                         "(timecode has no date — one day per folder)")
    for t in mixer["takes"]:
        t.pop("_span", None)
    if used and not roles:
        say(f"   ⚠ {len(used)} mixer take(s) with timecode but no ROLES (which channel is whose mic): using camera audio")
    if mics:
        for m in mics:                                  # the multicam ends with its cameras: mics past it are cut there
            m["to_sec"] = min(m["to_sec"], sec(length))
        mics = [m for m in mics if m["to_sec"] > m["from_sec"] and m["to_sec"] > 0]

    mc = st.get("MC") or label
    day = {"multicam": mc, "fps": fps, "frame_sec": [fd.numerator, fd.denominator],
           "tc_start_sec": sec(origin), "length_sec": sec(length), "angles": angles,
           "mics": mics, "camera_audio": cams, "picture_clips": pics,
           "recordings": [{"from_sec": float(a), "to_sec": float(b)} for a, b in _c.merge_spans(pictures, Fraction(1, 2))],
           "label": label, "project": st.get("PROJECT") or "", "source": "folder", "folder": folder,
           "start_tc": _c.frames_to_tc(origin, fps, drop), "mixer": mixer,
           "atem": [{"input": c["cam"], "path": c["path"], "name": c["name"]} for c in aside],
           "picture_check": check and {k: v for k, v in check.items() if k != "atem_used"},
           "notes": notes}
    # the day's audio, as prepare_multicam.pick_audio: mic WAVs, else Camera 1's own sound
    day["camera_audio_angles"] = sorted({c["angle"] for c in cams}, key=lambda a: (len(a), a))
    day["audio_source"], day["wav_mics"] = "wav", len(mics)
    cams_all = day.pop("camera_audio")
    if not mics:
        want = "Camera 1" if "Camera 1" in day["camera_audio_angles"] else (day["camera_audio_angles"] or [None])[0]
        picked = [c for c in cams_all if c["angle"] == want]
        if not picked:
            raise RuntimeError("No audio: no mixer mics and no camera clip with sound")
        day["mics"], day["audio_source"] = picked, "camera"
    return day


def main(argv: List[str]) -> int:
    st = settings(argv)
    out_dir = st.get("OUT_DIR") or os.path.expanduser("~/Desktop")
    label = st.get("LABEL") or "Folder"
    os.makedirs(out_dir, exist_ok=True)
    ok = False
    try:
        say(f"Prep from folder {st.get('FOLDER')} — {label}")
        day = build_day(st)
        out = os.path.join(out_dir, f"day_{day['label']}.json")
        json.dump(day, open(out, "w", encoding="utf-8"), indent=1)
        say(f"Multicam '{day['multicam']}' (made by the morning Build): {day['length_sec'] / 60:.1f} min, "
            f"angles {day['angles']}; {len(day['recordings'])} recording(s)")
        say(f"   audio: " + (f"{len(day['mics'])} mic piece(s) from the mixer" if day["audio_source"] == "wav"
                             else f"{day['mics'][0]['angle']}'s own sound"))
        for n in day["notes"]:
            say(f"   ⚠ {n}")
        skips = [s for t in day["mixer"]["takes"] for s in t["skips"]]
        if skips:
            say(f"   {len(skips)} mixer skip(s): listen there (the lost seconds are a gap on the mics)")
        say(f"Saved {out}")
        ok = True
    except Exception as exc:
        say(f"\n✗ STOPPED: {exc}")
    finally:
        try:
            with open(os.path.join(out_dir, f"day_prep_{label}.txt"), "w", encoding="utf-8") as fh:
                fh.write("\n".join(_lines) + "\n")
        except Exception as exc:
            print(f"(Couldn't save report: {exc})")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
