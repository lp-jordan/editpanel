#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through: line a mixer take up with the ATEM's recording by sound (folder Prep, step 3 of
docs/cut-through-build-plan-2026-12-14.md). The ATEM records the mixer's mix, so the two share a
waveform. Used to put the ATEM's sound (the stereo mix) on A1 in step with the mics (the ATEM's
audio runs a few frames ahead of its picture), and to tell this shoot's take from another day's take
at the same time of day (timecode has no date; the mixer's files carry none either).
"""
import subprocess
from fractions import Fraction
from typing import List, Optional

import numpy as np

import ltc
from picture_check import ncc

SR = 8000          # analysis rate
HOP = 40           # envelope: 200 per second
SEARCH = 2.0       # seconds either way


def _env(x: np.ndarray) -> np.ndarray:
    n = len(x) // HOP
    return np.log(np.abs(x[: n * HOP]).reshape(n, HOP).mean(axis=1) + 1e-4)


def lag(ffmpeg: str, atem: dict, mic_paths: List[str], res: dict, shift: int, fd: Fraction,
        window_sec: float = 180.0) -> Optional[dict]:
    """atem: a probed ATEM clip {path, in_f (TC-1 frames), frames}; the take: its live mic files and
    ltc.pieces result. → {lag_frames (move the ATEM clip by this to match the mixer), score} or None
    (they don't overlap long enough)."""
    p = res["pieces"][0]
    tc0 = p["tc_from"] + shift
    plen = (p["file_to"] - p["file_from"]) / res["rate"] / float(fd)
    o0, o1 = max(tc0, atem["in_f"]), min(tc0 + plen, atem["in_f"] + atem["frames"])
    margin = 3 / float(fd)
    if (o1 - o0) * float(fd) < 30:
        return None
    t0 = o0 + margin
    w = min(window_sec, (o1 - o0) * float(fd) - 6)
    rate = res["rate"]
    at = int(p["file_from"] + (t0 - tc0) * float(fd) * rate)
    mix = None
    for path in mic_paths:
        x = ltc.Wav(path).read(at, int(w * rate), 0).astype(np.float64)
        mix = x if mix is None else mix[: len(x)] + x[: len(mix)]
    if mix is None or len(mix) < rate * 20:
        return None
    k = rate // SR
    mix = mix[: len(mix) // k * k].reshape(-1, k).mean(axis=1)
    start = (t0 - atem["in_f"]) * float(fd) - SEARCH
    raw = subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-ss", f"{max(0.0, start):.6f}", "-i", atem["path"],
                          "-map", "0:a:0", "-t", f"{w + 2 * SEARCH:.3f}", "-ac", "1", "-ar", str(SR), "-f", "s16le", "-"],
                         capture_output=True, timeout=600).stdout
    a = np.frombuffer(raw[: len(raw) // 2 * 2], "<i2").astype(np.float64)
    pad = -start if start < 0 else 0.0                 # the ATEM clip starts inside the search margin
    if pad:
        a = np.concatenate([np.zeros(int(pad * SR)), a])
    r = ncc(_env(a), _env(mix))
    if not len(r):
        return None
    kk = int(np.argmax(r))
    score = float(r[kk])
    # refine to the sample on the first minute
    m = mix[: SR * 60]
    m = (m - m.mean()) / (m.std() + 1e-9)
    best, bj = -2.0, kk * HOP
    for j in range(max(0, kk * HOP - 2 * HOP), min(len(a) - len(m), kk * HOP + 2 * HOP) + 1):
        seg = a[j: j + len(m)]
        c = float(np.dot(seg - seg.mean(), m) / (len(m) * (seg.std() + 1e-9)))
        if c > best:
            best, bj = c, j
    found = bj / SR - SEARCH                            # the mixer's sound sits this much later in the ATEM clip
    return {"lag_frames": -found / float(fd), "score": score}
