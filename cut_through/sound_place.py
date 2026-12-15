#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through: place a mixer take that has no timecode (shoots from before the Deity TC-1s) by finding
its sound in the ATEM's recording, which carries the mixer's mix. The take is matched every STEP
seconds, so a place where the mixer dropped time shows as a jump and slow clock drift as a slope: both
go through ltc.pieces, as if each match were a timecode reading.

Measured 2026-12-15: a real match reads 0.95–0.99 (waveform 0.8–0.95); another day's take under 0.45
(waveform under 0.04). Apollo's take lands within half a frame of its LTC.
"""
import subprocess
from fractions import Fraction
from typing import Dict, List, Optional

import numpy as np

import ltc
from picture_check import ncc

SR = 8000            # analysis rate
HOP = 40             # envelope: 200 per second
FIND_SEC = 30        # stretch looked for in the whole recording
WIN_SEC = 15         # stretch followed once the take is found…
STEP = 10            # …this often
TRIES = 12           # stretches tried before the take is called another shoot's
NEAR = 1.5           # seconds either side of where the last match says the next one is
WAVE = 0.3           # waveform match that counts


def decode(ffmpeg: str, path: str) -> np.ndarray:
    raw = subprocess.run([ffmpeg, "-hide_banner", "-loglevel", "error", "-i", path, "-map", "0:a:0", "-vn",
                          "-ac", "1", "-ar", str(SR), "-f", "s16le", "-"], capture_output=True, timeout=3600).stdout
    return np.frombuffer(raw[: len(raw) // 2 * 2], "<i2").astype(np.float32) / 32768


def env(x: np.ndarray) -> np.ndarray:
    n = len(x) // HOP
    return np.log(np.abs(x[: n * HOP]).reshape(n, HOP).mean(axis=1) + 1e-4)


def _wave(x: np.ndarray, w: np.ndarray, at: int, pad: int):
    """`w` in `x` within `pad` samples of `at` → (sample, correlation)."""
    a = max(0, at - pad)
    r = ncc(x[a: at + len(w) + pad], w)
    if not len(r):
        return None
    j = int(np.argmax(np.abs(r)))                       # a feed can be polarity-flipped
    return a + j, abs(float(r[j]))


class Reference:
    """The ATEM clips' sound, held in memory for every take. clips: [{path, in_f (frames), …}]."""

    def __init__(self, ffmpeg: str, clips: List[dict], phase=print):
        self.ffmpeg, self.clips = ffmpeg, []
        for i, c in enumerate(clips, 1):
            phase(f"Reading the ATEM's sound {i}/{len(clips)}")
            x = decode(ffmpeg, c["path"])
            if len(x) > SR * 5:
                self.clips.append({"x": x, "env": env(x), "in_f": c["in_f"]})

    def find(self, w: np.ndarray):
        """A stretch, anywhere in the recording → (clip number, sample, score, waveform) or None."""
        e, best, second = env(w), None, -1.0
        for n, c in enumerate(self.clips):
            r = ncc(c["env"], e)
            if not len(r):
                continue
            k = int(np.argmax(r))
            rest = np.concatenate([r[: max(0, k - 200)], r[k + 200:]])
            second = max(second, float(rest.max()) if len(rest) else -1.0)
            if best is None or r[k] > best[2]:
                if best is not None:
                    second = max(second, best[2])
                best = (n, k * HOP, float(r[k]))
            else:
                second = max(second, float(r[k]))
        if best is None or best[2] < 0.5:
            return None
        hit = _wave(self.clips[best[0]]["x"], w, best[1], 2 * HOP)
        if hit is None or not (hit[1] >= WAVE or (best[2] >= 0.75 and best[2] - second >= 0.25)):
            return None
        return best[0], hit[0], best[2], hit[1]


def place(ref: Reference, paths: List[str], fd: Fraction, lead: float = 0.0) -> Optional[Dict]:
    """The take whose live mic files are `paths` → an ltc.pieces result (frames on the cameras' clock;
    `lead`: how many frames the ATEM's sound runs ahead of its picture) with rate, samples, score and
    matched (share of its loud stretches found), or None: its sound isn't in the recording."""
    w0 = ltc.Wav(paths[0])
    rate, total = w0.rate, w0.frames
    mix = None
    for p in paths:
        x = decode(ref.ffmpeg, p)
        mix = x if mix is None else mix[: len(x)] + x[: len(mix)]
    if mix is None or len(mix) < SR * 20 or not ref.clips:
        return None
    f = float(fd)

    def loud(a, n):
        return float(np.sqrt(np.mean(mix[a: a + n].astype(np.float64) ** 2)))

    # where is it? the loudest stretches, spread through the take
    n = min(FIND_SEC * SR, len(mix) // 2)
    starts = np.linspace(0, len(mix) - n, TRIES * 3).astype(int)
    thirds = [sorted(part, key=lambda a: -loud(a, n))[0] for part in np.array_split(starts, TRIES) if len(part)]
    order = sorted(thirds, key=lambda a: -loud(a, n))
    first = next((h for a in order for h in [ref.find(mix[a: a + n])] if h), None)
    if first is None:
        return None

    # follow it through the take
    m = min(WIN_SEC * SR, n)
    grid = list(range(0, len(mix) - m + 1, STEP * SR))
    quiet = max(loud(a, m) for a in grid) * 10 ** (-35 / 20)
    pts, tried, cur, waves = [], 0, None, []             # pts: (take sample, clip, offset in samples)
    for a in grid:
        if loud(a, m) < quiet:
            continue
        tried += 1
        hit = None
        w = mix[a: a + m]
        if cur is not None:
            x = ref.clips[cur[0]]["x"]
            h = _wave(x, w, a + cur[1], int(NEAR * SR)) if 0 <= a + cur[1] <= len(x) - m else None
            if h and h[1] >= WAVE:
                hit = (cur[0], h[0], 1.0, h[1])
        if hit is None:
            hit = ref.find(mix[a: a + n]) if a + n <= len(mix) else ref.find(w)
        if hit is None:
            continue
        cur = (hit[0], hit[1] - a)
        pts.append((a, *cur))
        waves.append(hit[3])
    if len(pts) < 3:
        return None

    def frame(a, clip, off):                             # take sample a (analysis rate) on the cameras' clock
        return ref.clips[clip]["in_f"] + (a + off) / SR / f + lead

    # a jump between two matches: find the moment it happens, by which side each half second fits
    frames, spf = [], SR * f
    for i, (a, clip, off) in enumerate(pts):
        if i:
            pa, pc, po = pts[i - 1]
            jump = (frame(a, clip, off) - a / spf) - (frame(pa, pc, po) - pa / spf)
            if abs(jump) >= 0.5:
                def fit(c, o, s, q=SR // 2):
                    x = ref.clips[c]["x"]
                    u, v = mix[s: s + q], x[max(0, s + o): s + o + q]
                    if len(u) < q or len(v) < q or s + o < 0:
                        return 0.0
                    u, v = u - u.mean(), v - v.mean()
                    return abs(float(np.dot(u, v) / (np.linalg.norm(u) * np.linalg.norm(v) + 1e-9)))
                spots = list(range(pa, min(a + m, len(mix) - SR // 2), SR // 10))
                gain = np.array([fit(pc, po, s) - fit(clip, off, s) for s in spots])
                cut = spots[int(np.argmax(np.cumsum(gain)))] + SR // 4 if len(gain) else a
                cut = int(min(max(cut, pa + 1), a + m))
                # matches whose window straddles the cut are placed by whichever side won: keep them honest
                frames = [(s, t) for s, t in frames if s < cut]
                frames.append((cut, frame(cut, clip, off)))
                if cut >= a:
                    continue
        frames.append((a, frame(a, clip, off)))
    frames = sorted({s: t for s, t in frames}.items())
    k = rate / SR
    res = ltc.pieces([(s * k, t) for s, t in frames], fd, rate, total, min_run=2)
    if not res["pieces"]:
        return None
    res["skips"] = [s for s in res["skips"] if abs(s["lost_sec"]) >= 0.1]   # two ATEM files a frame apart isn't one
    res.update({"rate": rate, "samples": total, "path": paths[0], "coverage": min(1.0, len(pts) / max(1, tried)),
                "score": float(np.median(waves))})
    return res
