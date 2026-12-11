#!/usr/bin/env python3
"""Offline test for cut_through/prepare_folder.py (needs numpy + ffmpeg):  python scripts/test_prepare_folder.py
A fake shoot: two timecoded camera clips and one mixer take whose LTC skips 6 s."""
import json
import os
import subprocess
import sys
import tempfile
from fractions import Fraction

import numpy as np

CT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "cut_through")
sys.path.insert(0, CT)
import ltc  # noqa: E402

FD = Fraction(1001, 24000)
SR = 48000
fails = 0


def check(name, ok, detail=""):
    global fails
    print(("ok   " if ok else "FAIL ") + name + (f" — {detail}" if detail and not ok else ""))
    fails += 0 if ok else 1


def clip(path, tc, seconds):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                    "testsrc=size=160x90:rate=24000/1001", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
                    "-t", str(seconds), "-timecode", tc, "-c:v", "libx264", "-c:a", "aac", "-shortest", "-y", path], check=True)


with tempfile.TemporaryDirectory() as d:
    shoot = os.path.join(d, "Session")
    clip(os.path.join(shoot, "CAM 1", "A001.mov"), "10:00:00:00", 20)
    clip(os.path.join(shoot, "CAM 2", "B001.mov"), "10:00:02:00", 20)
    take = os.path.join(shoot, "AUDIO", "CQ-MT001")
    os.makedirs(take)
    a = ltc.encode(864000 + 24, 240, FD)                    # 10:00:01:00 for 240 frames
    b = ltc.encode(864000 + 24 + 240 + 144, 144, FD)         # then 6 s of time lost
    code = np.concatenate([a, b])
    ltc.write_wav(os.path.join(take, "07MIC7.WAV"), code)
    ltc.write_wav(os.path.join(take, "01MIC1.WAV"), 0.1 * np.sin(np.arange(len(code)) / 10.0))
    out = os.path.join(d, "run")
    r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), f"FOLDER={shoot}", "LABEL=T1",
                        f"OUT_DIR={out}", "ROLES=1=Camera 2"], capture_output=True, text=True)
    print(r.stdout[-1500:])
    check("ran", r.returncode == 0, r.stderr[-800:])
    day = json.load(open(os.path.join(out, "day_T1.json")))
    check("angles", day["angles"] == ["Camera 1", "Camera 2"], day["angles"])
    check("start", day["start_tc"] == "10:00:00:00", day["start_tc"])
    check("tc_start_sec", abs(day["tc_start_sec"] - 864000 * float(FD)) < 1e-6)
    check("length ≈ 22 s", abs(day["length_sec"] - 22 * 1.001) < 0.1, day["length_sec"])
    check("camera 2 placed at 2 s", abs(day["picture_clips"][1]["from_sec"] - 48 * float(FD)) < 1e-6)
    check("audio from wav", day["audio_source"] == "wav")
    m = day["mics"]
    check("two mic pieces (cut at the skip)", len(m) == 2, len(m))
    if len(m) == 2:
        check("piece 1 starts at 10:00:01:00", abs(m[0]["from_sec"] - 24 * float(FD)) < 0.01, m[0]["from_sec"])
        check("piece 1 file 0:00 there too", abs(m[0]["file_zero_sec"] - 24 * float(FD)) < 0.01)
        check("piece 2 after the lost 6 s", abs(m[1]["from_sec"] - 408 * float(FD)) < 0.01, m[1]["from_sec"])
        check("piece 2's file position", abs((m[1]["from_sec"] - m[1]["file_zero_sec"]) - len(a) / SR) < 0.01)
        check("mics under Camera 2", {x["angle"] for x in m} == {"Camera 2"})
        check("cut at the multicam end", max(x["to_sec"] for x in m) <= day["length_sec"] + 1e-6)
    sk = day["mixer"]["takes"][0]["skips"]
    check("skip reported", len(sk) == 1 and abs(sk[0]["lost_sec"] - 144 * float(FD)) < 0.02, sk)

    # no ROLES: Camera 1's own sound
    r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), f"FOLDER={shoot}", "LABEL=T2",
                        f"OUT_DIR={out}"], capture_output=True, text=True)
    day2 = json.load(open(os.path.join(out, "day_T2.json")))
    check("no roles → camera audio", day2["audio_source"] == "camera" and day2["mics"][0]["angle"] == "Camera 1")

print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
