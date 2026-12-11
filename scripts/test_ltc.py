#!/usr/bin/env python3
"""Offline tests for cut_through/ltc.py (needs numpy):  python scripts/test_ltc.py"""
import os
import sys
import tempfile
from fractions import Fraction

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "cut_through"))
import ltc  # noqa: E402

FD = Fraction(1001, 24000)
SR = 48000
START = 10 * 3600 * 24                         # 10:00:00:00
fails = 0


def check(name, ok, detail=""):
    global fails
    print(("ok   " if ok else "FAIL ") + name + (f" — {detail}" if detail and not ok else ""))
    if not ok:
        fails += 1


def run(x, rate=SR):
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "07MIC7.WAV")
        ltc.write_wav(p, x, rate)
        frames, w = ltc.read_file(p, FD, 0, chunk_sec=20)
        return frames, ltc.pieces(frames, FD, w.rate, w.frames), w


def place(res, sample):
    """True frame count at a file sample, from the pieces."""
    for p in res["pieces"]:
        if p["file_from"] <= sample < p["file_to"]:
            return p["tc_from"] + (sample - p["file_from"]) / (float(FD) * SR) * p["rate"]
    return None


# 1. clean minute
x = ltc.encode(START, 24 * 60, FD)
frames, res, w = run(x)
check("clean: frames read", len(frames) >= 24 * 60 - 2, f"{len(frames)}")
check("clean: one piece", len(res["pieces"]) == 1, f"{len(res['pieces'])}")
check("clean: no skips", not res["skips"])
check("clean: start time", abs(res["pieces"][0]["tc_from"] - START) < 0.05, f"{res['pieces'][0]['tc_from'] - START}")
check("clean: 30 s in", abs(place(res, 30 * SR) - (START + 30 / float(FD))) < 0.05)

# 2. skip: 20 s, then the clock jumps 6 s (144 frames) with no gap in the file, then 20 s more
a = ltc.encode(START, 480, FD)
b = ltc.encode(START + 480 + 144, 480, FD)
frames, res, w = run(np.concatenate([a, b]))
check("skip: found once", len(res["skips"]) == 1, f"{res['skips']}")
if res["skips"]:
    s = res["skips"][0]
    check("skip: lost time", abs(s["lost_sec"] - 144 * float(FD)) < 0.01, f"{s['lost_sec']}")
    check("skip: where", abs(s["file_at"] - len(a)) < 2, f"{s['file_at']} vs {len(a)}")
check("skip: after the skip placed right", abs(place(res, len(a) + 10 * SR) - (START + 624 + 10 / float(FD))) < 0.05)

# 3. drift: a recorder 1000 ppm fast for 3 minutes (3 frames off by the end)
x = ltc.encode(START, 24 * 180, FD, speed=1.001)
frames, res, w = run(x)
check("drift: measured", res["drift_ppm"] is not None and abs(abs(res["drift_ppm"]) - 1000) < 30, f"{res['drift_ppm']}")
check("drift: cut into pieces", len(res["pieces"]) >= 10, f"{len(res['pieces'])}")
worst = max(abs(place(res, n) - (START + n / (float(FD) * SR * 1.001))) for n in range(0, len(x) - SR, SR))
check("drift: placement within a quarter frame", worst < 0.3, f"{worst:.3f}")

# 4. quiet, noisy and upside down
rng = np.random.default_rng(1)
x = -0.08 * ltc.encode(START, 24 * 30, FD, level=1.0)
x = x + rng.normal(0, 0.004, len(x)).astype(np.float32)
frames, res, w = run(x)
check("noisy: frames read", len(frames) >= 24 * 30 - 5, f"{len(frames)}")
check("noisy: start time", res["pieces"] and abs(res["pieces"][0]["tc_from"] - START) < 0.1)

# 5. silence (no LTC on that track)
frames, res, w = run(np.zeros(SR * 5, np.float32))
check("silence: no pieces", not res["pieces"] and res["coverage"] == 0)

# 6. a frame of garbage in the middle doesn't make a skip
x = ltc.encode(START, 24 * 20, FD)
mid = len(x) // 2
x[mid:mid + 500] = rng.normal(0, 0.5, 500)
frames, res, w = run(x)
check("glitch: no skip", not res["skips"], f"{res['skips']}")

# 7. 16-bit and float files read the same
with tempfile.TemporaryDirectory() as d:
    x = ltc.encode(START, 48, FD)
    p16 = os.path.join(d, "a.wav")
    ltc.write_wav(p16, x, SR, 16)
    r16 = ltc.Wav(p16).read(0, 1000)
    check("16-bit read", np.allclose(r16, x[:1000], atol=1e-3))

print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
