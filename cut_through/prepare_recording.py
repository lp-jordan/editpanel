#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through Prep for a webinar (a background run): the recording's own files, no Resolve.

Same day file as prepare_audio.py (one speaker, "Narrator", no angles, source "audio_timeline"), so
Transcribe, the slides / script, Plan and place_cuts.py run unchanged. The files are laid end to end in the
order given, each starting on a whole frame. A WAV is used as it is. Any other file (the webinar's video, an
MP3 or M4A) gets its sound written to OUT_DIR/SOUND as a WAV: Resolve and the transcript then count from the
same first sample, whatever the video's frame rate. Originals are only read.

"recording": true tells build_narration.py to import the files and to fit the cuts to the project's frame rate
(not known here: FPS is only the clock the plans are counted in).

    python prepare_recording.py SOURCES=<json: list of files> LABEL= OUT_DIR= [PROJECT=] [FFMPEG=] [FPS=24000/1001]
"""
import json
import os
import re
import subprocess
import sys
from fractions import Fraction
from typing import Dict, List, Optional

SPEAKER = "Narrator"
_lines: List[str] = []


def say(msg: str = "") -> None:
    print(msg, flush=True)
    _lines.append(msg)


def phase(text: str) -> None:
    print(f"▸ {text}", flush=True)


def probe(ffmpeg: str, path: str) -> Optional[dict]:
    """Length in seconds and whether there's sound, from ffmpeg's own report."""
    r = subprocess.run([ffmpeg, "-hide_banner", "-i", path], capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=120)
    dur = re.search(r"Duration:\s*(\d+):(\d+):([\d.]+)", r.stderr)
    if not dur:
        return None
    sound = re.search(r"Stream #\d+:\d+.*?Audio: (\w+)", r.stderr)
    return {"sec": int(dur.group(1)) * 3600 + int(dur.group(2)) * 60 + float(dur.group(3)),
            "codec": sound.group(1) if sound else None}


def sound_of(ffmpeg: str, path: str, k: int, folder: str) -> str:
    """The file's sound as a WAV in the run folder. One made before from the same file is kept."""
    os.makedirs(folder, exist_ok=True)
    out = os.path.join(folder, f"{k} {os.path.splitext(os.path.basename(path))[0]}.wav")
    st = os.stat(path)
    made = {"from": path, "size": st.st_size, "changed": int(st.st_mtime)}
    note = out + ".json"
    try:
        if os.path.getsize(out) and json.load(open(note, encoding="utf-8")) == made:
            return out
    except (OSError, ValueError):
        pass
    part = out + ".part"
    r = subprocess.run([ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", path, "-map", "0:a:0", "-vn",
                        "-ar", "48000", "-c:a", "pcm_s16le", "-rf64", "auto", "-f", "wav", part],
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode:
        if os.path.exists(part):
            os.remove(part)
        raise RuntimeError(f"Couldn't read the sound of {os.path.basename(path)}: {(r.stderr.strip().splitlines() or ['ffmpeg failed'])[-1]}")
    os.replace(part, out)
    json.dump(made, open(note, "w", encoding="utf-8"))
    return out


def build_day(st: Dict[str, str]) -> dict:
    files = json.load(open(st["SOURCES"], encoding="utf-8"))
    if not files:
        raise RuntimeError("No recording chosen")
    ffmpeg, fd = st.get("FFMPEG") or "ffmpeg", 1 / Fraction(st.get("FPS") or "24000/1001")
    mics, notes, seen, at = [], [], [], 0                 # at: frames
    for k, f in enumerate(files, 1):
        name = os.path.basename(f)
        phase(f"Reading {name}" + (f" ({k}/{len(files)})" if len(files) > 1 else ""))
        if not os.path.isfile(f):
            raise RuntimeError(f"Recording not found: {f}")
        info = probe(ffmpeg, f)
        if not info:
            raise RuntimeError(f"Couldn't read {name}")
        if not info["codec"]:
            raise RuntimeError(f"{name} has no sound")
        path = f
        if not (f.lower().endswith((".wav", ".bwf")) and info["codec"].startswith("pcm")):
            path = sound_of(ffmpeg, f, k, os.path.join(st["OUT_DIR"], "SOUND"))
            info = probe(ffmpeg, path) or info
        n = int((Fraction(str(info["sec"])) - Fraction(1, 100)) / fd)     # ffmpeg says the length to 0.01 s
        if n <= 0:
            raise RuntimeError(f"{name} is empty")
        twin = next((o for o, s in seen if abs(s - info["sec"]) < 0.5), None)
        if twin:
            notes.append(f"{twin} and {name} are the same length: if they're the same recording, keep one")
        seen.append((name, info["sec"]))
        a, b = float(at * fd), float((at + n) * fd)
        mics.append({"name": name, "angle": SPEAKER, "path": path, "file_zero_sec": a, "from_sec": a, "to_sec": b,
                     "src_start_sec": 0.0, "channels": 1})
        say(f"   {name}: {info['sec'] / 60:.1f} min, at {a / 60:.1f} min" + ("" if path == f else "; sound written to SOUND"))
        at += n
    label = st["LABEL"]
    return {"label": label, "project": st.get("PROJECT") or "", "multicam": label, "timeline": label,
            "source": "audio_timeline", "recording": True, "punch": None,
            "fps": float(1 / fd), "frame_sec": [fd.numerator, fd.denominator], "tc_start_sec": 0.0, "length_sec": float(at * fd),
            "angles": [], "mics": mics, "camera_audio_angles": [], "picture_clips": [], "audio_source": "wav",
            "wav_mics": len(mics), "audio_track": 1, "notes": notes,
            "recordings": [{"from_sec": m["from_sec"], "to_sec": m["to_sec"]} for m in mics]}


def main(argv: List[str]) -> int:
    st = dict(a.split("=", 1) for a in argv if "=" in a)
    ok = False
    os.makedirs(st["OUT_DIR"], exist_ok=True)
    try:
        say(f"Prep from a recording — {st['LABEL']}")
        day = build_day(st)
        out = os.path.join(st["OUT_DIR"], f"day_{st['LABEL']}.json")
        json.dump(day, open(out, "w", encoding="utf-8"), indent=1)
        for n in day["notes"]:
            say(f"   ⚠ {n}")
        say(f"{day['length_sec'] / 60:.1f} min in {len(day['mics'])} file(s)\nSaved {out}")
        ok = True
    except Exception as exc:
        say(f"\n✗ STOPPED: {exc}")
    finally:
        with open(os.path.join(st["OUT_DIR"], f"day_prep_{st['LABEL']}.txt"), "w", encoding="utf-8") as fh:
            fh.write("\n".join(_lines) + "\n")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
