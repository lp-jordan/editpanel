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
                     folder only ATEM input 6 (the slate) is used, as Camera 6, and any of 1–4 that has
                     no card, where it has a picture; the rest are listed
                     in the day file ("atem") for the picture check. With no cards, the ATEM inputs are
                     the cameras.
  A subfolder with its own camera clips and its own AUDIO (a "DAY 2" put inside day 1's folder) is a separate
                     shoot and is left out, as long as the rest of the folder is a shoot without it.
  Copies still in progress (".ingesting"), hidden files and empty files are skipped.
  …/AUDIO/<take>/…   the mixer's takes (Allen & Heath CQ: one mono WAV per channel, e.g.
                     CQ-MT030/01MIC1.WAV; the channel is the name's leading number). One
                     multichannel WAV per take also works (channel n = the file's nth channel).
The mixer's files have no timecode of their own: the LTC track (LTC_CHANNEL, default 7, else
whichever channel decodes as LTC) is decoded through each take. A take with no LTC is placed by finding
its sound in the ATEM's recording (sound_place.py; shoots from before the TC-1s). One that isn't there,
or whose time isn't during the cameras (an older shoot left on the mixer's card), is listed and left out. Each take (ltc.py), and every take is cut into pieces at its skips and where its clock
drifts, each piece placed at its own true time. Mic entries are per piece, so the lost seconds of a
skip become a real gap.

Settings (globals, or key=value on the command line):
  FOLDER   the shoot folder                      LABEL   the run's label
  OUT_DIR  the run folder                        MC      the multicam's name (default LABEL)
  ROLES    mixer channel → the angle of the person on that mic, "1=Camera 2;2=Camera 3" (overrides the
           automatic choice below for every take)
  Without ROLES, each take's live tracks decide (live_tracks): a solo track (SOLO_TRACKS, "1,2") is
  SOLO_CAMERA's person (default Camera 1 = A CAM); a conversation track is its speaker's close-up
  (SPEAKERS, track → camera, "4=Camera 2;5=Camera 3;6=Camera 4").
  SOUND_CHECK  1 (default): with an ATEM recording, each take is matched to the ATEM's sound: of two
           takes at the same time of day (another day on the mixer's card) the one that isn't the
           ATEM's is left out, and the ATEM's sound goes on A1 (day "a1_angle", the slate angle, moved
           to line up with the mixer — the ATEM's audio leads its picture). 0 = off.
  WHO_CHECK  1 (default): without ROLES, a conversation's mics are paired with the close-ups by picture
           (who_is_who.py: people move more while they talk). 0 = off.
  LTC_CHANNEL  7                                 AUDIO_SHIFT_FRAMES  0 (+ = mics later, the
                                                 wireless delay; measured on a real shoot)
  FFMPEG   ffmpeg to read clip timecode (env FFMPEG_PATH, else ffmpeg on the PATH)
  PICTURE_CHECK  1 (default): with cards and an ATEM recording, check every card against the ATEM by
           picture (picture_check.py): camera numbers follow the ATEM inputs, a card with wrong
           timecode is placed by picture (its file_tc + start_tc go in the day file; the morning Build
           sets the clip's Start TC), the ATEM's clips move onto the TC-1s' clock, and an ATEM input no
           card covers becomes that camera. 0 = off.
  SYNC_ONLY  1: no edit follows, the editor cuts by hand. Every mixer track with sound is kept, as "Mic <track>"
           (no people, no close-ups, no punch-in, cameras keep their numbers), and is written to
           OUT_DIR/MICS as a copy with the real timecode in its header (stamp_mics.py), so Build can put it
           inside the multicam. No mixer sound is fine: the cameras are still synced. 0 = off (default).
  REDO     a redo_<LABEL>.json (EditPanel's Redo): only these videos of an earlier run of this folder ("scan": true =
           all of the folder, cameras only, to find its videos again: EditPanel's Add new footage). Its clips
           stay exactly where that run put them (both multicams use the same media pool clips), files added to
           the folder since are placed as usual, and everything outside the videos is left out.
  NO_MIXER  camera = with no mixer audio and no sound on the ATEM's recording, use a camera's own sound (the rare
           shoot recorded that way). Unset (default): Prep stops there. Shoemaker 2026-12-17: Prep ran before the
           mixer's and the ATEM's files were copied in, and cut from B CAM's sound.
No mixer mics: the day's audio is the ATEM's recording on the slate angle (the mix everyone was on), with a note
that there are no separate mics; with NO_MIXER=camera, else Camera 1, then the other cameras (pick_sound). With no
cards the ATEM's inputs are the cameras, and Camera 1 carries the mix. A silent camera is never used.

Run with the transcription pack's Python (ltc.py needs numpy):
    python prepare_folder.py FOLDER="D:\\Shoots\\Session" LABEL=Session OUT_DIR="…" ROLES="1=Camera 2"
Report: OUT_DIR/day_prep_<LABEL>.txt. Nothing in FOLDER is ever written.
"""
import importlib.util
import json
import os
import re
import shutil
import statistics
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
AUDIO_DIR_RE = re.compile(r"^(?:audio|CQ-?MT\s*\d+)$", re.IGNORECASE)   # AUDIO/…, or the mixer's take folders on their own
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
    # the camera's own recording date (creation_time / MXF modification_date): a copy's file date isn't the shoot's
    day = re.search(r"(?:creation_time|modification_date)\s*:\s*(\d{4}-\d\d-\d\d)", t)
    return {"tc": tc.group(1), "fd": fd, "frames": int(round(seconds / float(fd))),
            "audio": bool(re.search(r"Stream #\d+:\d+.*?Audio:", t)), "date": day.group(1) if day else None}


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


def own_shoots(folder: str, cams: List[str], takes: List[str]) -> List[str]:
    """Subfolders (relative) that are shoots of their own, as scanFolder in cut_through_headless.js: they hold
    camera clips and mixer takes, and the folder without them still has both. FOLDER/DAY 1 + FOLDER/DAY 2 → none."""
    def parents(p):
        parts = os.path.relpath(p, folder).split(os.sep)[:-1]
        for i, part in enumerate(parts):
            if AUDIO_DIR_RE.match(part) or folder_cam(part) is not None:
                return
            yield os.sep.join(parts[:i + 1])
    inside = lambda p, d: os.path.relpath(p, folder).startswith(d + os.sep)
    both = {d for c in cams for d in parents(c)} & {d for t in takes for d in parents(t)}
    out: List[str] = []
    for d in sorted(both, key=lambda d: (d.count(os.sep), d)):     # the outermost first
        if any(d.startswith(o + os.sep) for o in out):
            continue
        others = [x for x in both if not d.startswith(x + os.sep)]          # d, and its neighbours like it
        if all(any(not any(inside(p, x) for x in others) for p in ps) for ps in (cams, takes)):
            out.append(d)
    return out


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


# ── Redo: some videos of an earlier run ─────────────────────────────────────────────────────────────

REDO_MIN_SEC = 2          # a clip has to cover this much of a video to be used
REDO_PAD_SEC = 2          # audio kept either side of a video


def clip_key(path: str) -> str:
    """A clip by its folder and name, so a shoot that moved is still recognised."""
    return "/".join(re.split(r"[\\/]", str(path))[-2:]).lower()


ATEM_MISS_SEC = 300       # a recording shorter than this without the ATEM is a test or an overrun
ATEM_SAME_SEC = 6         # the ATEM and the cameras start and stop together: the same recording is the same length


def atem_missing(cards: List[tuple], atem: List[tuple]) -> Optional[dict]:
    """Camera recordings the ATEM has no recording of: its "<Session> 2" folder wasn't copied in. By length, as the
    cameras' clocks are often hours off the ATEM's. cards, atem = (camera or input, seconds) → {n, minutes} or None.
    As atemMissing in cut_through_headless.js."""
    by = lambda rows: {n: sorted((s for k, s in rows if k == n), reverse=True) for n in sorted({k for k, _ in rows})}
    inputs = by(atem)
    if not inputs:
        return None
    recs = max(inputs.values(), key=len)
    best = None
    for secs in by(cards).values():
        left, held, missing = list(recs), 0.0, []
        for s in secs:
            m = min(left, key=lambda r: abs(r - s), default=None)
            if m is not None and abs(m - s) <= ATEM_SAME_SEC:
                left.remove(m)
                held += s
            elif s >= ATEM_MISS_SEC:
                missing.append(s)
        rank = (int(held // 60), -len(missing), sum(missing))
        if held >= ATEM_MISS_SEC and (best is None or rank > best[0]):
            best = (rank, missing)                      # the camera that follows the ATEM best says what's missing
    return {"n": len(best[1]), "minutes": round(sum(best[1]) / 60)} if best and best[1] else None


class Redo:
    """The earlier run's day file and the videos to do again, on that run's clock."""

    def __init__(self, data: dict, names_fps: float, folder: str = ""):
        self.day = data["day"]
        self.folder = folder
        self.scan = bool(data.get("scan"))              # Add new footage: the whole folder on that run's clock, to find its videos
        self.fd = Fraction(*self.day["frame_sec"])
        self.origin = _c.tc_to_frames(self.day["start_tc"], names_fps)
        self.atem_offset = (self.day.get("picture_check") or {}).get("atem_offset") or 0
        self.videos = [{**v, "from": self.origin + v["from"], "to": self.origin + v["to"]} for v in data.get("videos") or []]
        self.known: Dict[str, List[tuple]] = {}         # clip_key → [(its path in the shoot folder then, where it was)]
        for c in self.day["picture_clips"]:
            if c.get("punch"):
                continue
            self.known.setdefault(clip_key(c["path"]), []).append((self.rel_then(c["path"]), {"in_f": _c.tc_to_frames(c["start_tc"], names_fps), "tc_fixed": bool(c.get("file_tc")),
                                               "cam": c.get("card_cam") or _c.cam_no(c["angle"]),
                                               "frames": int(round((c["to_sec"] - c["from_sec"]) / float(self.fd)))}))
        # what the first run saw and didn't use (the ATEM's copies of the cards): not new footage either
        self.aside = None if self.day.get("atem") is None else {}
        for a in self.day.get("atem") or []:
            self.aside.setdefault(clip_key(a["path"]), []).append((self.rel_then(a["path"]), {}))

    def rel_then(self, path: str) -> Optional[str]:
        """The clip's path inside the shoot folder when the first run read it (its day file may be from the PC)."""
        p, root = (re.sub(r"[\\/]+", "/", str(x or "")).rstrip("/") for x in (path, self.day.get("folder")))
        return p[len(root) + 1:] if root and p.lower().startswith(root.lower() + "/") else None

    def same(self, table: Dict[str, List[tuple]], path: str) -> Optional[dict]:
        """This clip's entry in `table`. The ATEM's second folder ("<Session> 2") repeats the first one's names
        ("CAM 6/<Session> CAM 6 01.mp4"), so the place in the shoot folder decides; a clip that was moved is
        known by its folder and name, as long as the one it could be isn't still where it was."""
        rel = re.sub(r"[\\/]+", "/", os.path.relpath(path, self.folder)) if self.folder else None
        rows = table.get(clip_key(path)) or []
        for then, k in rows:
            if then is not None and rel is not None and then.lower() == rel.lower():
                return k
        for then, k in rows:
            if then is None or rel is None or not os.path.exists(os.path.join(self.folder, *then.split("/"))):
                return k
        return None

    def is_new(self, c: dict) -> bool:
        """A clip the first run never saw."""
        return not c.get("known") and self.aside is not None and self.same(self.aside, c["path"]) is None

    def used(self, rel: str) -> bool:
        """Was this clip (path in the shoot folder) in the first run?"""
        rel = "/" + re.sub(r"[\\/]+", "/", rel).lower()
        return any(re.sub(r"[\\/]+", "/", c["path"]).lower().endswith(rel) for c in self.day["picture_clips"])

    def covers(self, a: float, b: float) -> bool:
        need = REDO_MIN_SEC / float(self.fd)
        return self.scan or any(min(b, v["to"]) - max(a, v["from"]) >= min(need, (v["to"] - v["from"]) / 2) for v in self.videos)

    def maybe(self, c: dict) -> bool:
        """Before anything is read: False for a clip the earlier run placed somewhere else."""
        k = self.same(self.known, c["path"])
        return k is None or self.covers(k["in_f"], k["in_f"] + k["frames"])

    def seed(self, clips: List[dict]) -> None:
        for c in clips:
            k = self.same(self.known, c["path"])
            if k:
                c["known"] = k
                if not c["atem"]:
                    c.update(in_f=k["in_f"], cam=k["cam"])

    def checked(self, cards: List[dict], atem: List[dict]) -> Optional[dict]:
        """The first run's picture check, when every camera clip here was in it: nothing to look at again."""
        pc = self.day.get("picture_check") or {}
        if pc.get("atem_offset") is None or not all(c.get("known") for c in cards):
            return None
        if "still" not in pc and {a["cam"] for a in atem} & {2, 3, 4} - {c["cam"] for c in cards}:
            return None                                 # before 1.2.268: a camera the ATEM has may have been left out
        if not self.scan and any(self.is_new(a) and a["cam"] in (1, 2, 3, 4) and a["cam"] not in {c["cam"] for c in cards} for a in atem):
            return None                                 # a late ATEM recording of a camera with no card: is there a picture?
        seen: Dict[str, int] = {}                       # folder → the ATEM input it is
        for p, m in (pc.get("cards") or {}).items():
            seen.setdefault(clip_key(p).split("/")[0], m["input"])
        has = {c["cam"] for c in cards}
        return {"atem_offset": pc["atem_offset"], "cards": pc.get("cards") or {}, "still_inputs": pc.get("still_inputs") or [],
                "still": pc.get("still") or [],
                "atem_used": [a for a in atem if a.get("known") or (a["cam"] == 6 and 6 not in has)],
                "inputs_ok": all(seen.get(clip_key(c["path"]).split("/")[0]) == c["cam"] for c in cards), "kept": True}

    def settle(self, clips: List[dict], offset: Optional[int]) -> None:
        """After the picture check: the earlier run's clips back exactly where it had them, the rest on its clock.
        A new clip moves as the cards both runs have do: the ATEM's own offset isn't one number for the shoot, its
        clock can slip between recordings (Lee Jenkins 2026-12-18: 63 frames before its second folder)."""
        d_cards = sorted(c["known"]["in_f"] - c["in_f"] for c in clips if c.get("known") and not c["atem"])
        for c in clips:
            if c.get("known"):
                c.update(in_f=c["known"]["in_f"], tc_fixed=c["known"]["tc_fixed"])
            else:
                d = (self.atem_offset if c["atem"] else 0) if offset is None else (
                    d_cards[len(d_cards) // 2] if d_cards else self.atem_offset - offset)
                if d:
                    c.update(in_f=c["in_f"] + d, tc_fixed=True)

    def file_spans(self, res: dict, shift: int) -> List[tuple]:
        """The stretches of a take (sample from, to) that are during the videos."""
        out, f = [], float(self.fd)
        for p in res["pieces"]:
            a = p["tc_from"] + shift
            b = a + (p["file_to"] - p["file_from"]) / res["rate"] / f
            for v in self.videos:
                x, y = max(a, v["from"]), min(b, v["to"])
                if (y - x) * f >= REDO_MIN_SEC:
                    out.append((int(p["file_from"] + (x - a) * f * res["rate"]), int(p["file_from"] + (y - a) * f * res["rate"])))
        return out

    def trim(self, mics: List[dict], origin: float) -> List[dict]:
        """Only the audio of the videos: nothing else is transcribed."""
        f, out = float(self.fd), []
        for m in mics:
            for v in self.videos:
                a = max(m["from_sec"], (v["from"] - origin) * f - REDO_PAD_SEC, 0.0)
                b = min(m["to_sec"], (v["to"] - origin) * f + REDO_PAD_SEC)
                if b > a:
                    out.append({**m, "from_sec": round(a, 6), "to_sec": round(b, 6)})
        return out


# ── day file ─────────────────────────────────────────────────────────────────────────────────────

def live_tracks(take: dict, ltc_ch: int, blocks: int = 300, spans: Optional[List[tuple]] = None) -> Dict[int, float]:
    """Which of a take's channel files carry sound: ~`blocks` half-seconds spread through the take.
    → {channel: loud level (dBFS, 90th percentile)} for the live ones. Live = it gets loud (above
    −50 dBFS) and moves (10 dB between quiet and loud), so hiss or an unplugged input doesn't count.
    spans: only these stretches (sample from, to)."""
    import numpy as np
    out = {}
    for ch, path in sorted(take.get("files", {}).items()):
        if ch == ltc_ch:
            continue
        try:
            w = ltc.Wav(path)
        except Exception:
            continue
        n = w.rate // 2
        parts = spans if spans is not None else [(0, w.frames)]
        step = max(n, sum(b - a for a, b in parts) // blocks)
        lv = []
        for at in (x for a, b in parts for x in range(a, max(a + 1, b - n), step)):
            x = w.read(at, n, 0)
            lv.append(20 * np.log10(float(np.sqrt(np.mean(x.astype(np.float64) ** 2))) + 1e-12))
        if not lv:
            continue
        hi, lo = float(np.percentile(lv, 90)), float(np.percentile(lv, 10))
        if hi > -50 and hi - lo > 10:
            out[ch] = round(hi, 1)
    return out


def tracks_with_sound(take: dict, ltc_ch: Optional[int], blocks: int = 1500) -> Dict[int, float]:
    """Sync only: every track somebody could be on, also one worn for a few minutes of a long day
    (live_tracks goes by how loud a track is most of the time, and would miss it).
    → {channel: its loudest half-second, dBFS}. Out: silence, hiss, and a steady tone."""
    import numpy as np
    out = {}
    for ch, path in sorted(take.get("files", {}).items()):
        if ch == ltc_ch:
            continue
        try:
            w = ltc.Wav(path)
        except Exception:
            continue
        n = w.rate // 2
        step = max(n, w.frames // blocks)
        lv = [20 * np.log10(float(np.sqrt(np.mean(x.astype(np.float64) ** 2))) + 1e-12)
              for x in (w.read(at, n, 0) for at in range(0, max(1, w.frames - n), step)) if len(x)]
        if lv and max(lv) > -50 and max(lv) - float(np.percentile(lv, 10)) > 10:
            out[ch] = round(max(lv), 1)
    return out


def two_people(path_a: str, path_b: str, blocks: int = 300) -> bool:
    """Two live mics: two people talking in turn (each mic is clearly the louder one part of the time;
    Frenzy's read about 12 dB either way), or one person with a backup mic (the same one always is)?"""
    import numpy as np
    try:
        a, b = ltc.Wav(path_a), ltc.Wav(path_b)
    except Exception:
        return False
    n = a.rate // 2
    total = min(a.frames, b.frames)
    step = max(n, total // blocks)
    lv = np.array([[20 * np.log10(float(np.sqrt(np.mean(w.read(at, n, 0).astype(np.float64) ** 2))) + 1e-12) for w in (a, b)]
                   for at in range(0, max(1, total - n), step)])
    top = lv.max(axis=1)
    diff = (lv[:, 0] - lv[:, 1])[top > np.percentile(top, 90) - 15]         # while somebody talks
    return len(diff) > 0 and float(np.mean(diff > 6)) >= 0.05 and float(np.mean(diff < -6)) >= 0.05


def only_hears_others(files: Dict[int, str], ch: int, others: List[int], spans: Optional[List[tuple]] = None, blocks: int = 300) -> bool:
    """A solo mic left open in a conversation: live, but somebody else's mic is louder all along (Jason
    Huggins 2026-12-15: never the loudest). A third person's own mic is the loudest while they talk."""
    import numpy as np
    try:
        ws = [ltc.Wav(files[c]) for c in (ch, *others)]
    except Exception:
        return False
    n = ws[0].rate // 2
    total = min(w.frames for w in ws)
    parts = spans if spans is not None else [(0, total)]
    step = max(n, sum(b - a for a, b in parts) // blocks)
    lv = np.array([[float(np.mean(w.read(at, n, 0).astype(np.float64) ** 2)) for w in ws]
                   for a, b in parts for at in range(a, max(a + 1, min(b, total) - n), step)])
    top = lv.max(axis=1)
    loud = (top >= np.percentile(top, 40)) & (top > 1e-6)           # while anybody talks (above -60 dBFS)
    return bool(loud.any()) and float((lv[loud].argmax(axis=1) == 0).mean()) < 0.03


def auto_roles(take: str, live: Dict[int, float], speakers: Dict[int, str], solo_tracks: List[int],
               solo_cam: str, angles: List[str], notes: List[str], files: Optional[Dict[int, str]] = None,
               spans: Optional[List[tuple]] = None) -> Dict[int, str]:
    """A take's mics from its live tracks: a solo track (1 or 2) is the main camera's person; a
    conversation track (4–6) is its speaker's close-up, from the Speakers table."""
    out = {}
    solos = [c for c in solo_tracks if c in live]
    if len(solos) == 2 and not any(c in live for c in speakers) and files and two_people(files[solos[0]], files[solos[1]]):
        cams = [cam for _, cam in sorted(speakers.items()) if cam in angles][:2]       # a conversation on the solo mics
        if len(cams) == 2:
            return dict(zip(solos, cams))
    talkers = [c for c in speakers if c in live]
    if len(talkers) >= 2 and files:
        open_ = [c for c in solos if only_hears_others(files, c, talkers, spans)]
        if open_:
            notes.append(f"Take {take}: ch {', '.join(map(str, open_))} (solo mic) only hears the others: left out")
            solos = [c for c in solos if c not in open_]
            live = {c: v for c, v in live.items() if c not in open_}
    if solos:
        pick = max(solos, key=lambda c: live[c])
        out[pick] = solo_cam
        if len(solos) > 1:
            notes.append(f"Take {take}: solo tracks {solos} both live — used ch {pick} (louder)")
    for ch, cam in sorted(speakers.items()):
        if ch in live:
            if cam in angles:
                out[ch] = cam
            elif solo_cam in angles and solo_cam not in out.values():
                out[ch] = solo_cam                     # no close-up of this person: the cut goes to the wide for them
                notes.append(f"Take {take}: no {cam} for the person on ch {ch}: they're on {solo_cam}")
            else:
                notes.append(f"Take {take}: ch {ch} is live but its camera ({cam}) isn't in this shoot — left out")
    rest = [c for c in live if c not in out and c not in solos]
    if rest:
        notes.append(f"Take {take}: ch {rest} live but not a solo or speaker track — left out")
    return out


def place_by_picture(cards: List[dict], atem: List[dict], ffmpeg: str, folder: str, notes: List[str],
                     run: bool = True) -> dict:
    """Check the cards against the ATEM's recording (picture_check.py) and apply it, in place:
    camera numbers follow the ATEM inputs, a card whose timecode is wrong is placed by picture, the
    ATEM's clips move onto the TC-1s' clock. → {atem_offset, cards, atem_used (ATEM clips to use:
    the slate and any input no card covers)}."""
    card_cams = {c["cam"] for c in cards}
    res = {"atem_offset": None, "cards": {}, "still_inputs": [], "still": []}
    all_matched = False
    unsure: Dict[int, List[str]] = {}                   # ATEM input → the cards that could be it
    if run:
        import picture_check
        r = picture_check.check(cards, atem, ffmpeg, say, phase)
        res.update({"atem_offset": r["atem_offset"], "still_inputs": r["still_inputs"], "still": r["still"]})
        rel = lambda p: os.path.relpath(p, folder)
        # 1. which ATEM input each card folder is (most of its clips agree)
        votes: Dict[str, Dict[int, int]] = {}
        for c in cards:
            m = r["clips"].get(c["path"])
            if m and m["input_ok"]:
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
        # a card whose input isn't certain: which inputs it could be (no clip placed: any of them)
        for d in sorted(mapping):
            if d in want and want[d] not in clash:
                continue
            looks = [r["clips"][c["path"]]["looks"] for c in cards if os.path.dirname(c["path"]) == d and c["path"] in r["clips"]]
            for i in {a["cam"] for a in atem}:
                if not looks or any(x.get(i, 0) >= max(x.values()) - picture_check.MIN_MARGIN for x in looks):
                    unsure.setdefault(i, []).append(rel(d))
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
    use, doubt = [], set()
    for a in atem:
        if a["cam"] == 6 and 6 not in card_cams:
            use.append(a)
        elif (res["atem_offset"] is not None and a["cam"] in (1, 2, 3, 4) and a["cam"] not in covered and a["path"] not in res["still"]
              # only while a camera card rolled: the ATEM's tests and leftovers aren't videos
              and any(min(a["in_f"] + a["frames"], c["in_f"] + c["frames"]) > max(a["in_f"], c["in_f"]) for c in cards)):
            if a["cam"] in unsure:
                doubt.add(a["cam"])
            else:
                use.append(a)
    for n in sorted({a["cam"] for a in use if a["cam"] != 6}):
        notes.append(f"Camera {n} comes from the ATEM's recording (no card for input {n})")
    for n in sorted(doubt):
        notes.append(f"No card for Camera {n}; the ATEM has it, but it could be the same camera as {' or '.join(unsure[n])}: left out")
    res["atem_used"] = use
    res["inputs_ok"] = all_matched
    return res


SILENT_DB = -65           # a camera with nothing plugged in reads about -88 dBFS; a quiet room about -45
ATEM_LEAD = 5             # frames the ATEM's sound runs ahead of its picture (measured on both December shoots)


def atem_lead(slate: List[dict], clips: List[dict], ffmpeg: str, fd: Fraction):
    """Frames the ATEM's sound runs ahead of its picture, measured against the cameras' own sound.
    → (frames, measured?)"""
    import sound_check
    lags = []
    for a in slate:
        for c in clips:
            if c["atem"] or not c["audio"] or len(lags) >= 4:
                continue
            phase(f"Lining the ATEM's sound up with {c['name']}")
            r = sound_check.clip_lag(ffmpeg, a, c, fd)
            if r and r["score"] >= 0.6:
                lags.append(r["lag_frames"])
    return (int(round(statistics.median(lags))), True) if lags else (ATEM_LEAD, False)


def no_mixer_why(takes: List[dict], mixer: dict) -> str:
    """Why there are no mixer mics for this shoot."""
    if not takes:
        return "No mixer audio in the folder"
    gone = mixer["not_this_shoot"] + [{"take": t["take"], "why": t["error"]} for t in mixer["takes"] if t.get("error")]
    if not gone:
        return "No live mic on the mixer's takes"
    return ("None of the mixer's takes can be used (" + "; ".join(f"{g['take']}: {g['why']}" for g in gone[:4])
            + (" …" if len(gone) > 4 else "") + ")")


def pick_sound(clips: List[dict], ffmpeg: str, fd: Fraction, notes: List[str], cards: bool, why: str, camera_ok: bool) -> dict:
    """No mixer mics: which clips' own sound the day uses → {angle cam, paths, levels}. Moves the ATEM's slate
    clips, in place, so their sound is in step with the cameras' picture. Only the ATEM's recording, unless camera_ok."""
    import sound_check
    groups: Dict[tuple, List[dict]] = {}
    for c in clips:
        if c["audio"] and (c["atem"] or camera_ok):
            groups.setdefault((c["cam"], bool(c["atem"])), []).append(c)
    # cards: the ATEM's mix first. The ATEM alone: every input carries the same mix, so Camera 1 as ever
    order = sorted(groups, key=lambda g: (not (cards and g == (6, True)), g[0] == 6, g[0]))
    levels, got = {}, None
    for g in order:
        phase(f"Listening for sound on Camera {g[0]}")
        db = levels[f"Camera {g[0]}"] = round(sound_check.level(ffmpeg, groups[g]), 1)
        if db >= SILENT_DB:
            got = g
            break
    silent = [a for a, db in levels.items() if db < SILENT_DB]
    if got is None:
        if not camera_ok:
            raise RuntimeError(f"{why}, and no sound from the ATEM's recording. Copy the audio into the shoot folder, then Start over. "
                               "If it's only on a camera, start a new cut-through and pick Use camera sound")
        raise RuntimeError("No sound: no mixer mics, and " + (", ".join(f"{a} is silent ({levels[a]:.0f} dB)" for a in silent)
                                                              or "no camera clip has an audio track"))
    if silent:
        notes.append(f"{', '.join(silent)}: no sound recorded (silent)")
    if got[1]:
        notes.append(f"{why}: cut from the ATEM's mix, one track for everyone, no separate mics. A conversation needs the mixer's files")
    if cards and got == (6, True):
        move, lags = atem_lead(groups[got], clips, ffmpeg, fd)
        for a in groups[got]:
            if a.get("known"):
                continue                                # moved by the first run already
            a["in_f"] += move
            a["tc_fixed"] = a["tc_fixed"] or bool(move)
        notes.append(f"No mixer files: the audio is the ATEM's mix (Camera 6), moved {move:+d} frame(s) "
                     + ("to line up with the cameras' sound" if lags else "(its usual lead: no camera sound to check by)"))
    else:
        notes.append(f"No mixer files: the audio is Camera {got[0]}'s own sound")
    return {"paths": {c["path"] for c in groups[got]}, "levels": levels}


def stamp(tracks: List[tuple], fd: Fraction, shift: int, lo: int, hi: int, st: Dict[str, str], sec, fps: float, drop: bool) -> List[dict]:
    """Sync only: the mics as copies with timecode, in OUT_DIR/MICS → the day file's mic entries."""
    import stamp_mics
    out_dir = os.path.join(st.get("OUT_DIR") or os.path.expanduser("~/Desktop"), "MICS")
    os.makedirs(out_dir, exist_ok=True)
    need = sum(stamp_mics.size(path, res, fd, shift, lo, hi) for _, res, _, path in tracks)
    have = sum(os.path.getsize(os.path.join(out_dir, f)) for f in os.listdir(out_dir))
    free = shutil.disk_usage(out_dir).free
    if need - have > free:
        raise RuntimeError(f"Not enough room for the synced mics: {need / 1e9:.1f} GB needed, {free / 1e9:.1f} GB free in {out_dir}")
    mics = []
    used = set()
    for i, (take, res, ch, path) in enumerate(tracks, 1):
        phase(f"Writing synced mics {i}/{len(tracks)}")
        name, k = f"Mic {ch} {take}", 2
        while name in used:                              # two takes of the same name, in different folders
            name, k = f"Mic {ch} {take} ({k})", k + 1
        used.add(name)
        for c in stamp_mics.write(path, res, fd, shift, lo, hi, out_dir, name):
            mics.append({"name": os.path.basename(c["path"]), "angle": f"Mic {ch}", "path": c["path"], "source": path,
                         "file_zero_sec": sec(c["start"] - lo), "from_sec": sec(c["start"] - lo), "to_sec": sec(c["end"] - lo),
                         "start_tc": _c.frames_to_tc(c["start"], fps, drop), "channels": 1, "take": take, "mixer_channel": ch})
    if mics:
        say(f"Mics: {', '.join(sorted({m['angle'] for m in mics}, key=_c.cam_no))} — {len(mics)} file(s) with timecode in {out_dir}")
    return mics


def build_day(st: Dict[str, str]) -> dict:
    folder = st.get("FOLDER") or ""
    if not os.path.isdir(folder):
        raise RuntimeError(f"Footage folder not found: {folder!r}")
    label = st.get("LABEL") or os.path.basename(folder.rstrip("\\/"))
    ffmpeg = st.get("FFMPEG") or os.environ.get("FFMPEG_PATH") or "ffmpeg"
    roles = parse_roles(st.get("ROLES", ""))
    ltc_ch = int(st.get("LTC_CHANNEL") or 7)
    shift = int(st.get("AUDIO_SHIFT_FRAMES") or 0)

    sync = st.get("SYNC_ONLY", "0") == "1"
    if sync:
        roles, st = {}, {**st, "PUNCH": "0", "WHO_CHECK": "0"}

    redo = None
    if st.get("REDO"):
        data = json.load(open(st["REDO"], encoding="utf-8"))
        redo = Redo(data, data["day"]["frame_sec"][1] / data["day"]["frame_sec"][0], folder)
        if redo.scan:
            st = {**st, "PUNCH": "0", "WHO_CHECK": "0"}

    phase("Reading the camera clips")
    notes: List[str] = []
    found, takes = find_cameras(folder), find_takes(folder)
    own = own_shoots(folder, [c["path"] for c in found], [t["dir"] for t in takes])
    if redo:                                            # a first run that used them keeps them
        own = [d for d in own if not any(redo.used(os.path.relpath(c["path"], folder)) for c in found
                                         if os.path.relpath(c["path"], folder).startswith(d + os.sep))]
    if own:
        ours = lambda p: not any(os.path.relpath(p, folder).startswith(d + os.sep) for d in own)
        found, takes = [c for c in found if ours(c["path"])], [t for t in takes if ours(t["dir"])]
        notes += [f"{d}: its own cameras and audio, so a separate shoot: left out" for d in own]
    if redo:
        found = [c for c in found if redo.maybe(c)]
        takes = [] if redo.scan else takes              # the videos come from the pictures and the slate
    left_out = sorted({c["cam"] for c in found if c["cam"] not in CAMERAS})
    probed = []
    for i, c in enumerate(found, 1):
        if c["cam"] not in CAMERAS:
            continue
        if i == 1 or i % 10 == 0 or i == len(found):
            phase(f"Reading the camera clips {i}/{len(found)}")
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
    if redo:
        fd = redo.fd
    if len(rates) > 1:
        say(f"   ⚠ mixed frame rates {rates}: using {fd}")
        # a clip at another rate (B-roll, a slow-mo take) can't sit in this multicam: its timecode in this
        # timebase lands hours away (Jason Huggins 2026-12-14: two 59.94 A CAM clips put the multicam at 26 h)
        off = [c for c in probed if c["fd"] != fd]
        for c in off:
            notes.append(f"{os.path.relpath(c['path'], folder)}: {1 / float(c['fd']):.2f} fps, not the shoot's "
                         f"{1 / float(fd):.3f}: left out")
        probed = [c for c in probed if c["fd"] == fd]
        cards = [c for c in probed if not c["atem"]]
        atem = [c for c in probed if c["atem"]]
        basis = cards or atem
    fps = 1 / float(fd)
    for c in probed:
        c["in_f"] = _c.tc_to_frames(c["tc"], 1 / float(c["fd"]))
    drop = _c._is_drop_frame(basis[0]["tc"])
    if redo:
        redo.seed(probed)
    if atem:
        say(f"ATEM recording: inputs {sorted({c['cam'] for c in atem})}" + ("" if cards else " — used as the cameras"))
    check = None
    if cards and atem:
        check = redo and redo.checked(cards, atem)
    if cards and atem and not check:
        if redo and all(c.get("known") for c in cards):      # no new card: the other recordings can't tell us anything
            atem = [a for a in atem if redo.covers(a["in_f"] + redo.atem_offset, a["in_f"] + redo.atem_offset + a["frames"])]
        check = place_by_picture(cards, atem, ffmpeg, folder, notes, st.get("PICTURE_CHECK", "1") != "0")
    clips = cards + (check["atem_used"] if check else []) if cards else atem
    aside = [c for c in atem if c not in clips] if cards else []
    if redo:
        redo.settle(cards + atem, check["atem_offset"] if check and not check.get("kept") else None)
        during = lambda c: redo.covers(c["in_f"], c["in_f"] + c["frames"])
        known = {os.path.relpath(c["path"], folder) for c in probed if c.get("known")}
        notes[:] = [n for n in notes if n.split(":")[0] not in known and not n.startswith("ATEM clock")]
        clips, aside = [c for c in clips if during(c)], [c for c in aside if during(c)]
        if not any(c["cam"] != 6 for c in clips):
            raise RuntimeError("No camera clip in the folder covers these videos any more")
        new = [c["name"] for c in clips if not c.get("known")]
        added = [c for c in probed if redo.is_new(c)]
        if redo.scan and not added:
            raise RuntimeError("No new camera or ATEM footage in the folder since the first run (new mixer audio only: use Redo videos)")
        if new:
            notes.append(f"New since the first run: {', '.join(new)}")
    elif cards and atem:
        lost = atem_missing(*([(c["cam"], c["frames"] * float(fd)) for c in cs] for cs in (cards, atem)))
        if lost:
            notes.append(f"{lost['n']} camera recording{'s' if lost['n'] > 1 else ''} ({lost['minutes']} min) with no ATEM recording: "
                         "is a second ATEM folder missing?")
    origin0 = min(c["in_f"] for c in clips)
    end0 = max(c["in_f"] + c["frames"] for c in clips)

    # the mixer: which takes are this shoot's, their timecode, and which tracks are live
    mixer = {"ltc_channel": ltc_ch, "roles": {str(k): v for k, v in roles.items()} or "auto",
             "shift_frames": shift, "takes": [], "not_this_shoot": []}
    speakers = parse_roles(st.get("SPEAKERS") or "4=Camera 2;5=Camera 3;6=Camera 4")
    solo_tracks = [int(x) for x in re.findall(r"\d+", st.get("SOLO_TRACKS") or "1,2")]
    card_angles = sorted({f"Camera {c['cam']}" for c in clips})
    solo_cam = st.get("SOLO_CAMERA") or ("Camera 1" if "Camera 1" in card_angles else card_angles[0])
    if takes and roles:
        bad = [a for a in roles.values() if a not in card_angles]
        if bad:
            raise RuntimeError(f"ROLES names angle(s) {bad} that no camera folder makes (angles: {card_angles})")
    readings = []                                       # (take, t, res, roles)
    scores = {}                                         # take → its match to the ATEM's sound {score, lag_frames}
    atem_audio = next((c for c in sorted(clips, key=lambda c: c["cam"] != 6) if c["atem"] and c["audio"]), None)
    slate = [c for c in clips if atem_audio and c["atem"] and c["audio"] and c["cam"] == atem_audio["cam"]]
    by_sound = None                                     # (Reference, lead), read once, when a take needs it
    slack = 60 / float(fd)                              # a minute either side of the cameras
    def mic_tracks(take, ch):                            # Sync only: every track with sound, under its own number
        live = tracks_with_sound(take, ch)
        quiet = [c for c in sorted(take["files"]) if c != ch and c not in live]
        if quiet:
            notes.append(f"Take {take['take']}: no sound on track{'s' if len(quiet) > 1 else ''} {', '.join(map(str, quiet))}: left out")
        return live, {c: f"Mic {c}" for c in sorted(live)}

    for i, take in enumerate(takes, 1):
        phase(f"Looking for timecode on mixer take {i}/{len(takes)} ({take['take']})")
        ch, q = find_ltc(take, ltc_ch, fd)
        if ch is None:
            if not slate or take.get("poly") or st.get("SOUND_CHECK", "1") == "0":
                mixer["not_this_shoot"].append({"take": take["take"], "why": "no timecode" if slate else
                                                "no timecode, and no ATEM recording to find its sound in"})
                continue
            # no timecode: find its sound in the ATEM's recording
            import sound_place
            live = live_tracks(take, 0)
            if not live:
                mixer["not_this_shoot"].append({"take": take["take"], "why": "no timecode, and silent"})
                continue
            if by_sound is None:
                lead, measured = atem_lead(slate, clips, ffmpeg, fd)
                if not measured and slate[0].get("known"):
                    lead = 0                            # the first run moved it already
                by_sound = (sound_place.Reference(ffmpeg, slate, phase), lead)
            phase(f"Finding mixer take {take['take']} in the ATEM's sound ({i}/{len(takes)})")
            res = sound_place.place(by_sound[0], [take["files"][c] for c in sorted(live)], fd, by_sound[1])
            if res is None:
                mixer["not_this_shoot"].append({"take": take["take"], "why": "no timecode, and its sound isn't in the ATEM's recording"})
                continue
            part = None
            if redo:
                part = redo.file_spans(res, shift)
                if not part:
                    mixer["not_this_shoot"].append({"take": take["take"], "why": "not during these videos"})
                    continue
                live = live_tracks(take, 0, spans=part)
            if sync:
                live, take_roles = mic_tracks(take, None)
            else:
                take_roles = dict(roles) or auto_roles(take["take"], live, speakers, solo_tracks, solo_cam, card_angles, notes, take["files"], part)
            t = {"take": take["take"], "ltc_channel": None, "placed_by": "sound", "coverage": round(res["coverage"], 3),
                 "drift_ppm": None if res["drift_ppm"] is None else round(res["drift_ppm"], 1), "pieces": len(res["pieces"]),
                 "skips": [], "error": None, "live": sorted(live), "roles": {str(k): v for k, v in sorted(take_roles.items())},
                 "atem_match": round(res["score"], 3)}
            mixer["takes"].append(t)
            readings.append((take, t, res, take_roles))
            scores[take["take"]] = {"lag_frames": by_sound[1], "score": max(res["score"], 0.6)}
            if t["coverage"] < 0.6 and not redo:
                notes.append(f"Mixer take {take['take']}: only {t['coverage']:.0%} of it was found in the ATEM's sound — check it")
            say(f"   take {take['take']}: no LTC; found by sound, {t['coverage']:.0%} matched, {t['pieces']} piece(s); "
                + (", ".join(f"ch {k} → {v}" for k, v in sorted(take_roles.items())) or "no live mic tracks"))
            continue
        if q["end"] < origin0 - slack or q["start"] > end0 + slack:
            mixer["not_this_shoot"].append({"take": take["take"], "why": "not during the cameras",
                                            "tc": _c.frames_to_tc(int(q["start"]), fps, drop)})
            continue
        phase(f"Reading timecode on mixer take {take['take']} (channel {ch})")
        res = take_ltc(take, ch, fd)
        t = {"take": take["take"], "ltc_channel": ch, "coverage": round(res.get("coverage", 0.0), 3),
             "drift_ppm": None if res.get("drift_ppm") is None else round(res["drift_ppm"], 1),
             "pieces": len(res["pieces"]), "skips": [], "error": res.get("error")}
        if not res["pieces"]:
            t["error"] = t["error"] or "no readable timecode"
            say(f"   ✗ take {take['take']}: {t['error']} — its mics are left out (the cut uses camera audio there)")
            mixer["takes"].append(t)
            continue
        part = redo.file_spans(res, shift) if redo else None
        if part == []:
            mixer["not_this_shoot"].append({"take": take["take"], "why": "not during these videos"})
            continue
        if take.get("poly"):
            t["error"] = "one multichannel file per take: Transcribe can't read one channel of it yet"
            say(f"   ✗ take {take['take']}: {t['error']} — its mics are left out")
            mixer["takes"].append(t)
            continue
        if roles:
            take_roles = dict(roles)
        elif sync:
            phase(f"Listening for live tracks in mixer take {take['take']}")
            live, take_roles = mic_tracks(take, ch)
            t["live"] = sorted(live)
        else:
            phase(f"Listening for live tracks in mixer take {take['take']}")
            live = live_tracks(take, ch, spans=part)
            t["live"] = sorted(live)
            take_roles = auto_roles(take["take"], live, speakers, solo_tracks, solo_cam, card_angles, notes, take["files"], part)
        t["roles"] = {str(k): v for k, v in sorted(take_roles.items())}
        mixer["takes"].append(t)
        readings.append((take, t, res, take_roles))
        say(f"   take {take['take']}: LTC on channel {ch}, {t['coverage']:.0%} readable, drift "
            f"{'?' if t['drift_ppm'] is None else t['drift_ppm']} ppm, {t['pieces']} piece(s); "
            + (", ".join(f"ch {k} → {v}" for k, v in sorted(take_roles.items())) or "no live mic tracks"))

    def place(res, k):                                   # piece k of a take: (TC-1 frame of its first sample, piece)
        p = res["pieces"][k]
        return p["tc_from"] + shift, p

    # the ATEM's sound: it settles takes that claim the same time (other days on the mixer's card),
    # and it is the stereo mix on A1 (through the slate angle, moved to line up with the mixer)
    if atem_audio is not None and st.get("SOUND_CHECK", "1") != "0":
        import sound_check
        for take, t, res, take_roles in readings:
            if not take_roles or take["take"] in scores:
                continue
            phase(f"Matching mixer take {take['take']} to the ATEM's sound")
            r = sound_check.lag(ffmpeg, atem_audio, [take["files"][c] for c in sorted(take_roles)], res, shift, fd)
            if r:
                scores[take["take"]] = r
                t["atem_match"] = round(r["score"], 3)
    if len(readings) > 1:
        spans = []
        for take, t, res, _r in readings:
            a0, _p = place(res, 0)
            b0, pb = place(res, len(res["pieces"]) - 1)
            spans.append((a0, b0 + (pb["file_to"] - pb["file_from"]) / res["rate"] / float(fd), take["take"]))
        drop_takes = set()
        for x in spans:
            for y in spans:
                if x[2] < y[2] and x[0] < y[1] and y[0] < x[1]:
                    sx, sy = (scores.get(x[2]) or {}).get("score", 0), (scores.get(y[2]) or {}).get("score", 0)
                    if max(sx, sy) >= 0.5 and abs(sx - sy) >= 0.2:
                        drop_takes.add(y[2] if sx > sy else x[2])
                    else:
                        notes.append(f"Mixer takes {x[2]} and {y[2]} cover the same time of day (another day on the card?) "
                                     "and the ATEM's sound can't tell which is this shoot's: both kept — check")
        for take, t, res, _r in [r for r in readings if r[0]["take"] in drop_takes]:
            mixer["takes"].remove(t)
            mixer["not_this_shoot"].append({"take": take["take"], "why": "its sound isn't the ATEM's (another day)"})
        readings = [r for r in readings if r[0]["take"] not in drop_takes]
    a1_angle = None
    if atem_audio is not None and atem_audio in clips and any(r[3] for r in readings):
        good = [scores[r[0]["take"]] for r in readings if r[0]["take"] in scores and scores[r[0]["take"]]["score"] >= 0.6]
        if good:
            best = max(good, key=lambda g: g["score"])
            move = int(round(best["lag_frames"]))
            a1_angle = f"Camera {atem_audio['cam']}"
            if atem_audio["cam"] == 6:                   # the slate: its picture can sit a few frames off, its sound can't
                stay = False
                for c in clips:                          # every take of the slate, not only the one measured
                    if c["atem"] and c["cam"] == 6:
                        if c.get("known"):
                            stay = True                  # the first build's timelines use it where it is
                            continue
                        c["in_f"] += move
                        c["tc_fixed"] = c["tc_fixed"] or bool(move)
                if not stay:
                    notes.append(f"A1 (stereo mix): the ATEM's sound on {a1_angle}, moved {move:+d} frame(s) to line up with the mixer")
                elif abs(move) > 2:
                    notes.append(f"A1 (stereo mix): the ATEM's sound on {a1_angle} is {move:+d} frame(s) off the mixer "
                                 "(left where the first run had it) — check")
            else:
                notes.append(f"A1 (stereo mix): the ATEM's sound on {a1_angle}, {move:+d} frame(s) off the mixer "
                             "(not moved: it's a picture angle)")
        else:
            notes.append("The ATEM's sound didn't match the mixer: A1 not set from the ATEM — check the stereo track")

    # conversations: which close-up is on which mic's person, by who moves while they talk
    if not roles and st.get("WHO_CHECK", "1") != "0":
        import who_is_who
        pictures: Dict[str, List[dict]] = {}
        for c in clips:
            if c["cam"] != 6:
                pictures.setdefault(f"Camera {c['cam']}", []).append(c)
        if check and check["inputs_ok"]:                 # the ATEM's own copy of a camera is far quicker to read
            for a in {f"Camera {c['cam']}" for c in aside} & set(pictures):
                pictures[a] = [c for c in aside if f"Camera {c['cam']}" == a]
        for chans in sorted({tuple(sorted(r[3])) for r in readings if len(r[3]) >= 2}):
            these = [r for r in readings if tuple(sorted(r[3])) == chans]
            r = who_is_who.check(ffmpeg, [{**p, "start": place(x[2], k)[0], "rate": x[2]["rate"], "files": x[0]["files"]}
                                          for x in these for k, p in enumerate(x[2]["pieces"])], pictures, these[0][3], fd, phase,
                                 solo_cam if solo_cam in these[0][3].values() else None)
            if r and r["sure"]:
                if r["roles"] != these[0][3]:
                    notes.append("Who is who, by picture: " + ", ".join(f"mic {c} is on {a}" for c, a in sorted(r["roles"].items())))
                for x in these:
                    x[3].update(r["roles"])
                    x[1]["roles"] = {str(k): v for k, v in sorted(x[3].items())}
                    x[1]["who"] = r["margin"]
                    notes[:] = [n for n in notes if not (n.startswith(f"Take {x[0]['take']}: no ") and n.endswith(f"they're on {solo_cam}"))]
                for c, a in sorted(r["roles"].items()):
                    if a == solo_cam:
                        notes.append(f"No close-up of the person on mic {c}: they're on {solo_cam}")
            else:
                notes.append("Couldn't tell by picture who is on which mic: " +
                             ", ".join(f"mic {c} taken as {a}" for c, a in sorted(these[0][3].items())) + " — check")
            say("   who is who: " + (", ".join(f"ch {c} → {a}" for c, a in sorted(these[0][3].items()))) +
                (f" (by picture, margin {r['margin']})" if r and r["sure"] else " (not confirmed by picture)"))

    heard = [t["take"] for t in mixer["takes"] if t.get("placed_by") == "sound"]
    if heard:
        notes.append(f"No timecode on mixer take{'s' if len(heard) > 1 else ''} {', '.join(heard)}: placed by sound in the ATEM's recording")
    camera_ok = (st.get("NO_MIXER") or "").strip().lower() == "camera"
    sound = None if sync or (redo and redo.scan) or any(r[3] for r in readings) else pick_sound(
        clips, ffmpeg, fd, notes, bool(cards), no_mixer_why(takes, mixer), camera_ok)
    origin = min(c["in_f"] for c in clips)

    def sec(frames) -> float:
        return float(Fraction(frames) * fd)

    # the solo close-up is Camera 1's 4K punched in (Jordan 2026-12-14): a solo-only shoot gets it on
    # angle 2 (a Camera 2 card, usually the side camera, moves to the first free angle); a shoot with
    # conversations too keeps its real Camera 2 and gets the punch-in on a spare angle for the solos
    convo = any(len(r[3]) >= 2 for r in readings)
    solo = any(len(r[3]) == 1 for r in readings) or not readings
    punch, moved = None, None
    zoom = float(st.get("PUNCH_ZOOM") or 1.85)          # a safe start for most people (Jordan 2026-12-15)
    punch_y = float(st.get("PUNCH_Y") or -400)          # Position Y as Resolve shows it, on a 1080 frame
    if st.get("PUNCH", "1") != "0" and solo and any(c["cam"] == 1 for c in clips):
        used = {c["cam"] for c in clips}
        if not convo:
            if 2 in used:
                # 1 = A cam, 2 = the punch-in, 3 = side (the Camera 2 card), 4 = slider, 5 = leftover (Jordan 2026-12-14)
                moved = 3
                spare = next(n for n in (5, 7, 8, 9) if n not in used) if 3 in used else None
                re_cam = {2: 3, **({3: spare} if spare else {})}
                clips = [{**c, "cam": re_cam[c["cam"]], "card_cam": c["cam"]} if c["cam"] in re_cam else c for c in clips]
                if a1_angle in (f"Camera {k}" for k in re_cam):
                    a1_angle = f"Camera {re_cam[int(a1_angle.split()[-1])]}"
                if spare:
                    notes.append(f"The Camera 3 card is Camera {spare} (Camera 3 is the side: the Camera 2 card)")
            punch = {"angle": "Camera 2", "of": "Camera 1", "zoom": zoom, "y": punch_y}
        else:
            punch = {"angle": f"Camera {next(n for n in (5, 7, 8, 9) if n not in used)}", "of": "Camera 1", "zoom": zoom, "y": punch_y}
        notes.append(f"Close-up: Camera 1 punched in on {punch['angle']} ({zoom:g}×, Y {punch_y:g}) — reframe it in the multicam"
                     + (f"; the Camera 2 card is Camera {moved}" if moved else ""))

    angles = [f"Camera {n}" for n in sorted({c["cam"] for c in clips} | ({int(punch["angle"].split()[-1])} if punch else set()))]
    pics, cams, pictures, length = [], [], [], 0
    for c in sorted(clips, key=lambda c: (c["cam"], c["in_f"])):
        a, b = c["in_f"] - origin, c["in_f"] - origin + c["frames"]
        length = max(length, b)
        item = {"angle": f"Camera {c['cam']}", "path": c["path"], "file_zero_sec": sec(a),
                "from_sec": sec(a), "to_sec": sec(b), "start_tc": _c.frames_to_tc(c["in_f"], fps, drop)}
        if c["tc_fixed"]:
            item["file_tc"] = c["tc"]               # what the file says; the morning Build sets start_tc
        if c.get("card_cam"):
            item["card_cam"] = c["card_cam"]        # its card's camera number (the footage bin keeps it)
        pics.append(item)
        if punch and c["cam"] == 1:
            pics.append({**item, "angle": punch["angle"], "punch": True})   # Build adds this angle to the multicam
        if c["cam"] != 6:
            pictures.append((Fraction(a) * fd, Fraction(b) * fd))
        if c["audio"]:
            cams.append({**item, "name": c["name"], "channels": 1, "camera": True})
    say(f"Cameras: {len(clips)} clip(s) on {angles}" + (f"; left out cameras {left_out}" if left_out else "")
        + f"; {fps:.3f} fps; multicam starts {_c.frames_to_tc(origin, fps, drop)}")

    mics = []
    stamped = []                                         # Sync only: (take, its reading, track, its file)
    for take, t, res, take_roles in readings:
        rate = res["rate"]
        for sk in res["skips"]:
            at = (sk["tc_after"] - origin) * float(fd)          # where the new time starts in the multicam
            t["skips"].append({"mc_sec": round(at, 3), "lost_sec": round(sk["lost_sec"], 3)})
        for mch, angle in sorted(take_roles.items()):
            path = take["files"].get(mch)
            if not path:
                say(f"   ⚠ take {take['take']}: no file for channel {mch} ({angle})")
                continue
            if sync:
                stamped.append((take["take"], res, mch, path))
                continue
            for k in range(len(res["pieces"])):
                tc0, p = place(res, k)
                start_mc = (tc0 - origin) * float(fd)          # true time of the piece's first sample
                f_from, f_to = p["file_from"] / rate, p["file_to"] / rate
                mics.append({"name": os.path.basename(path), "angle": angle, "path": path,
                             "file_zero_sec": round(start_mc - f_from, 6),
                             "from_sec": round(start_mc, 6), "to_sec": round(start_mc + (f_to - f_from), 6),
                             "channels": 1, "take": take["take"], "mixer_channel": mch})
        if t["skips"]:
            say(f"   take {take['take']}: " + "; ".join(f"SKIP at {x['mc_sec'] / 60:.2f} min ({x['lost_sec']:+.1f}s lost)"
                                                     for x in t["skips"]) + (" — A1 (the ATEM) covers it" if a1_angle else ""))
    if mixer["not_this_shoot"]:
        nt = mixer["not_this_shoot"]
        say(f"   {len(nt)} mixer take(s) not from this shoot, left out: "
            + ", ".join(f"{t['take']} ({t['why']}{' ' + t['tc'] if t.get('tc') else ''})" for t in nt))
    if sync:
        mics = stamp(stamped, fd, shift, origin, origin + int(round(length)), st, sec, fps, drop)
        for t in mixer["not_this_shoot"]:
            if t["why"] != "not during the cameras":
                notes.append(f"Mixer take {t['take']} left out: {t['why']}")
        notes += [f"Mixer take {t['take']} left out: {t['error']}" for t in mixer["takes"] if t["error"]]
        if not mics:
            notes.append("No mics from the mixer: only the cameras are synced")
    elif mics:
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
           "picture_check": check and {k: v for k, v in check.items() if k not in ("atem_used", "inputs_ok", "kept")},
           "notes": notes, "a1_angle": a1_angle, "punch": punch, "sync_only": sync,
           # the day most clips say they were recorded on (a camera with a wrong clock is outvoted): LPOS's slate by date
           "shoot_date": max(sorted({c.get("date") for c in clips if c.get("date")}),
                             key=lambda d: sum(1 for c in clips if c.get("date") == d), default=None)}
    # the day's audio, as prepare_multicam.pick_audio: mic WAVs, else Camera 1's own sound
    day["camera_audio_angles"] = sorted({c["angle"] for c in cams}, key=lambda a: (len(a), a))
    day["audio_source"], day["wav_mics"] = "wav", len(mics)
    if redo and redo.scan:
        day.pop("camera_audio")
        day["scan"], day["mics"], day["wav_mics"] = True, [], 0
        day["added"] = [{"name": c["name"], "from": int(c["in_f"] - origin), "to": int(c["in_f"] - origin + c["frames"])} for c in added]
        return day
    if redo:
        end = int(round(day["length_sec"] / float(fd)))
        day["only"] = [{**v, "from": int(max(0, v["from"] - origin)), "to": int(min(end, v["to"] - origin))} for v in redo.videos]
        day["only"] = [v for v in day["only"] if v["to"] > v["from"]]
        # the same cameras under the same numbers as the first run: what it was told about them still holds
        had = {clip_key(c["path"]): c["angle"] for c in redo.day["picture_clips"] if not c.get("punch")}
        day["same_layout"] = (all(had.get(clip_key(p["path"]), p["angle"]) == p["angle"] for p in pics if not p.get("punch"))
                              and (redo.day.get("punch") or {}).get("angle") == (punch or {}).get("angle"))
    cams_all = day.pop("camera_audio")
    if sync and not mics:
        day["audio_source"], day["sound_levels"] = "camera", {}
    elif not mics:
        if sound is None:                                # the mixer's takes gave nothing usable after all
            sound = pick_sound([{**c} for c in clips], ffmpeg, fd, notes, False, no_mixer_why(takes, mixer), camera_ok)
        picked = [c for c in cams_all if c["path"] in sound["paths"]]
        day["mics"], day["audio_source"], day["sound_levels"] = picked, "camera", sound["levels"]
        heard = _c.merge_spans([(m["from_sec"], m["to_sec"]) for m in picked], 0)
        missing = sum(r["to_sec"] - r["from_sec"] - sum(max(0, min(b, r["to_sec"]) - max(a, r["from_sec"])) for a, b in heard)
                      for r in day["recordings"])
        if missing > 60:
            notes.append(f"{missing / 60:.1f} min of the cameras have no sound under them")
    if redo:
        day["mics"] = redo.trim(day["mics"], origin)
        if day["wav_mics"]:
            day["wav_mics"] = len(day["mics"])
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
        say("   audio: the cameras' own" if not day["mics"] else f"   audio: " + (f"{len(day['mics'])} mic piece(s) from the mixer" if day["audio_source"] == "wav"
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
