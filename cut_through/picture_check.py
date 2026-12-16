#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through: check camera cards against the ATEM's own recording by picture (folder Prep, step 2 of
docs/cut-through-build-plan-2026-12-14.md). Cameras record no usable sound, but the ATEM records every
input, so each card clip's picture is found in the ATEM's: that says which ATEM input the card is and
where the clip really starts, whatever its timecode says (a TC-1 not plugged in, a camera not jammed).

Picture = how much the image changes frame to frame (32×18 grey thumbnails, one number per frame), so
it doesn't care about resolution, codec or grade. A card clip is checked on a window of up to
WINDOW_SEC. Its place is taken when no other moment comes close; which input it is, only when no other
input does (Jason Huggins 2026-12-15: six clips 27–460 s out were left there because the inputs tied).

The ATEM's clock isn't the TC-1s' (it is a second or so off): the offset is what most cards agree on.
A card whose timecode disagrees with the others by more than a frame is placed by picture instead.
"""
import os
import subprocess
from fractions import Fraction
from typing import Dict, List, Optional

import numpy as np

WINDOW_SEC = 120          # how much of each card clip is matched
MIN_SEC = 8               # shorter clips aren't checked
MIN_SCORE = 0.8           # a match must look this alike…
MIN_MARGIN = 0.1          # …and this much more than the best other input (says which input a card is)
PLACE_SCORE = 0.6         # where a clip sits is a separate question: two cameras on the same person move
PLACE_MARGIN = 0.25       # alike, so inputs can tie while the moment is certain (nowhere else comes close)
STILL = 0.05              # an input whose picture never changes (nothing plugged in)


def motion(ffmpeg: str, path: str, fd: Fraction, first: int = 0, count: Optional[int] = None) -> np.ndarray:
    """Frame-to-frame picture change for frames [first, first+count) of a clip (all if count is None).
    Element k = the change from frame first+k to first+k+1."""
    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error"]
    if first:
        cmd += ["-ss", f"{float(first * fd):.6f}"]
    cmd += ["-i", path, "-an", "-sn", "-dn"]
    if count:
        cmd += ["-frames:v", str(count)]
    cmd += ["-vf", "scale=32:18:flags=area,format=gray", "-f", "rawvideo", "-"]
    raw = subprocess.run(cmd, capture_output=True, timeout=3600).stdout
    x = np.frombuffer(raw[: len(raw) // 576 * 576], np.uint8).reshape(-1, 576).astype(np.float32)
    if len(x) < 2:
        return np.zeros(0, np.float32)
    return np.abs(np.diff(x, axis=0)).mean(axis=1)


def ncc(a: np.ndarray, c: np.ndarray) -> np.ndarray:
    """Normalized cross-correlation of short `c` at every place it fits inside `a`."""
    n = len(c)
    if n < 2 or len(a) < n:
        return np.zeros(0)
    c = (c - c.mean()) / (c.std() + 1e-9)
    size = 1 << int(np.ceil(np.log2(len(a) + n)))
    num = np.fft.irfft(np.fft.rfft(a, size) * np.conj(np.fft.rfft(c, size)), size)[: len(a) - n + 1]
    cs = np.concatenate([[0.0], np.cumsum(a, dtype=np.float64)])
    cs2 = np.concatenate([[0.0], np.cumsum(a.astype(np.float64) ** 2)])
    s, s2 = cs[n:] - cs[:-n], cs2[n:] - cs2[:-n]
    std = np.sqrt(np.maximum(s2 / n - (s / n) ** 2, 1e-12))
    return num / (n * std)


def check(cards: List[dict], atem: List[dict], ffmpeg: str, say=print, phase=print) -> Dict:
    """cards / atem: probed clips {cam, path, name, in_f (frames, by their timecode), fd, frames}.
    Changes nothing; returns
      atem_offset  frames to add to ATEM timecode to get TC-1 time (None: no card matched)
      clips        {path: {input, input_ok, true_in_f (TC-1 time), score, tc_ok, looks}} for every placed card clip;
                   looks = {input: how alike}
                   (input_ok False: placed, but more than one input looks like it)
      unmatched    [(path, why)]
      still        paths of the ATEM recordings with no picture. Each recording for itself: an input can be
                   live for the conversations and off for the solos (Jason Huggins, 2026-12-16)
      still_inputs ATEM inputs with no picture in any recording"""
    sig = {}
    inputs = sorted({a["cam"] for a in atem if a["cam"] != 6})
    for i, a in enumerate([a for a in atem if a["cam"] != 6], 1):
        phase(f"Reading the ATEM's picture {i}/{len([a for a in atem if a['cam'] != 6])} (input {a['cam']})")
        sig[a["path"]] = motion(ffmpeg, a["path"], a["fd"])
    blank = {p for p, s in sig.items() if len(s) == 0 or s.mean() < STILL}
    still = [i for i in inputs if all(a["path"] in blank for a in atem if a["cam"] == i)]
    out = {"atem_offset": None, "clips": {}, "unmatched": [], "still": sorted(blank), "still_inputs": still}
    found = []
    for i, c in enumerate(cards, 1):
        phase(f"Matching camera clip {i}/{len(cards)} to the ATEM ({c['name']})")
        if c["frames"] * float(c["fd"]) < MIN_SEC:
            out["unmatched"].append((c["path"], "too short to check"))
            continue
        win = int(round(WINDOW_SEC / float(c["fd"])))
        first = max(0, min(int(round(30 / float(c["fd"]))), c["frames"] - win)) if c["frames"] > win else 0
        m = motion(ffmpeg, c["path"], c["fd"], first, min(win, c["frames"] - first) + 1)
        if len(m) < 2 or m.std() < 1e-3:
            out["unmatched"].append((c["path"], "no picture change to match"))
            continue
        best = {}                                    # input → (score, ATEM clip, k)
        tries = []                                   # (ATEM clip, score at every place)
        for a in atem:
            if a["cam"] == 6 or a["path"] in blank or a["fd"] != c["fd"]:
                continue
            r = ncc(sig[a["path"]], m)
            if not len(r):
                continue
            tries.append((a, r))
            k = int(np.argmax(r))
            if a["cam"] not in best or r[k] > best[a["cam"]][0]:
                best[a["cam"]] = (float(r[k]), a, k)
        if not best:
            out["unmatched"].append((c["path"], "no ATEM recording at its frame rate covers it"))
            continue
        ranked = sorted(best.items(), key=lambda kv: -kv[1][0])
        inp, (score, a, k) = ranked[0]
        second = ranked[1][1][0] if len(ranked) > 1 else 0.0
        near = int(round(1 / float(c["fd"])))         # the same moment on another input isn't "elsewhere"
        elsewhere = 0.0
        for b, r in tries:
            at = a["in_f"] + k - b["in_f"]
            lo, hi = max(0, at - near), max(0, at + near + 1)
            elsewhere = max([elsewhere, *(float(x.max()) for x in (r[:lo], r[hi:]) if len(x))])
        input_ok = score >= MIN_SCORE and score - second >= MIN_MARGIN
        if not input_ok and (score < PLACE_SCORE or score - elsewhere < PLACE_MARGIN):
            out["unmatched"].append((c["path"], f"no clear match (best input {inp}: {score:.2f}, next input {second:.2f}, "
                                                f"next moment {elsewhere:.2f})"))
            continue
        atem_in = a["in_f"] + k - first             # where the card's first frame is, in ATEM time
        found.append((c, inp, atem_in, score, input_ok, {i: round(b[0], 3) for i, b in best.items()}))
    if found:
        diffs = np.array([c["in_f"] - atem_in for c, _, atem_in, *_ in found], dtype=float)
        rounded = np.round(diffs)
        votes = {v: int(np.sum(np.abs(rounded - v) <= 1)) for v in set(rounded.tolist())}
        top = max(votes.items(), key=lambda kv: (kv[1], -abs(kv[0])))[0]
        off = float(np.median(diffs[np.abs(rounded - top) <= 1]))
        out["atem_offset"] = int(round(off))
        for (c, inp, atem_in, score, input_ok, looks), d in zip(found, diffs):
            ok = abs(d - off) <= 1
            out["clips"][c["path"]] = {"input": inp, "input_ok": bool(input_ok), "score": round(score, 3), "tc_ok": bool(ok),
                                       "true_in_f": int(c["in_f"] if ok else round(atem_in + off)),
                                       "off_by_frames": int(round(d - off)), "looks": looks}
    out["inputs"] = inputs
    return out
