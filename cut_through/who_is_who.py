#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through: which close-up is on which mic's person (folder Prep, conversations). People move more while
they talk, so each close-up's picture change is compared between the seconds each mic is clearly the
loudest. Frenzy 2026-09-22: mic 1's person was on Camera 3, not Camera 2 (1.4–1.6 standard deviations).
"""
from fractions import Fraction
from itertools import permutations
from typing import Dict, List, Optional

import numpy as np

import ltc
import picture_check

WINDOW_SEC = 180      # looked at in one go…
WINDOWS = 4           # …this many times, spread through the conversation
CLEAR_DB = 6          # a mic is the one talking when it's this much louder than the others
MIN_TALK = 20         # seconds each person has to talk for
SURE = 0.6            # how much better than the next best pairing (in standard deviations) to believe it


def check(ffmpeg: str, pieces: List[dict], pictures: Dict[str, List[dict]], roles: Dict[int, str], fd: Fraction,
          phase=print, wide: Optional[str] = None) -> Optional[dict]:
    """pieces: [{start (frame of its first sample on the cameras' clock), file_from, file_to, rate, files {ch: path}}];
    pictures: {angle: [{path, in_f, frames}]}; roles: {ch: angle} as chosen so far;
    wide: everyone's camera, standing in for the one person who has no close-up (it says nothing itself).
    → {roles (the pairing the picture shows), margin, sure} or None: not enough to go on."""
    f = float(fd)
    chans, cams = sorted(roles), sorted(set(roles.values()) - {wide})
    if len(chans) < 2 or not cams or len(set(roles.values())) != len(chans):
        return None
    spans = [(p, (p["file_to"] - p["file_from"]) / p["rate"]) for p in pieces]
    total = sum(s for _, s in spans)
    diffs: Dict[str, List[np.ndarray]] = {c: [] for c in cams}
    who: Dict[str, List[np.ndarray]] = {c: [] for c in cams}
    for k in range(WINDOWS):
        at = total * (k + 0.5) / WINDOWS
        for p, s in spans:
            if at < s or p is spans[-1][0]:
                break
            at -= s
        sec = int(min(WINDOW_SEC, s))
        if sec < MIN_TALK:
            continue
        t = min(max(0.0, at - sec / 2), s - sec)
        rate = p["rate"]
        lv = []
        for c in chans:
            x = ltc.Wav(p["files"][c]).read(int(p["file_from"] + t * rate), sec * rate).astype(np.float64)
            n = len(x) // rate
            lv.append(10 * np.log10((x[: n * rate].reshape(n, rate) ** 2).mean(axis=1) + 1e-12))
        n = min(len(x) for x in lv)
        lv = np.array([x[:n] for x in lv])
        rank = np.sort(lv, axis=0)
        talk = np.where((rank[-1] - rank[-2] >= CLEAR_DB) & (rank[-1] > np.percentile(rank[-1], 90) - 15), lv.argmax(axis=0), -1)
        first = p["start"] + t / f
        for cam in cams:
            clip = next((c for c in pictures.get(cam, []) if c["in_f"] <= first and c["in_f"] + c["frames"] >= first + n / f), None)
            if clip is None:
                continue
            phase(f"Checking who is on {cam} ({k + 1}/{WINDOWS})")
            m = picture_check.motion(ffmpeg, clip["path"], fd, int(round(first - clip["in_f"])), int(n / f) + 1)
            j = min(n, int(len(m) * f))
            if j < MIN_TALK:
                continue
            diffs[cam].append(np.log(np.array([np.median(m[int(i / f): max(int(i / f) + 1, int((i + 1) / f))]) for i in range(j)]) + 1e-3))
            who[cam].append(talk[:j])
    score = np.zeros((len(cams), len(chans)))
    for a, cam in enumerate(cams):
        if not diffs[cam]:
            return None
        # each stretch against itself: a reframed or refocused shot changes its own level
        d = np.concatenate([x - x.mean() for x in diffs[cam]])
        w = np.concatenate(who[cam])
        for b in range(len(chans)):
            if (w == b).sum() < MIN_TALK or ((w >= 0) & (w != b)).sum() < MIN_TALK:
                return None
            score[a, b] = (d[w == b].mean() - d[(w >= 0) & (w != b)].mean()) / (d.std() + 1e-9)
    ranked = sorted(((sum(score[a, b] for a, b in enumerate(order)), order) for order in permutations(range(len(chans)), len(cams))),
                    reverse=True)
    margin = float(ranked[0][0] - ranked[1][0])
    best = {chans[b]: cams[a] for a, b in enumerate(ranked[0][1])}
    # fewer close-ups than people = that much less to go on, so the same evidence reads as a smaller margin
    return {"roles": {c: best.get(c, wide) for c in chans}, "margin": round(margin, 2), "sure": margin >= SURE * len(cams) / len(chans)}
