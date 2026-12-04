#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Conversation mic gating (Jordan, 2026-12-04): which person's mic is open, from the words AND the
mics' own levels. Used by place_cuts.py (Plan) and regate_plans.py (built plans, cuts untouched).

Before this, a mic opened only around the words it owned (5 fr before, 8 after). Anything Whisper
didn't write down kept the mic shut: laughs, "mm"s, the second voice when two people talk at once,
and word edges whose times ran a little off. On ELEVATE_MC_4 that was ~5 misses a minute.

Now a mic is also open wherever its person is making sound, read from the levels:
  * spill: each mic hears the other person faintly. From the clear one-speaker words we learn how
    far under the talker's own mic that spill sits (per pair of mics, typically 10–20 dB).
  * a mic is "talking" on a frame when it is louder than the others' spill explains (OPEN_DB over
    it; STAY_DB to stay open) and clear of its own silence floor. Two people talking at once both
    pass, so overlaps open both mics. No voice-level test: a soft word still opens its mic.
  * runs shorter than MIN_RUN are blips; an open holds HOLD frames after the sound stops.
  * words still lead: every owned word stretch opens its mic (WORD_PRE before, WORD_POST after).
  * Jordan's backchannel rule stays: a short "yeah" (words, or a short wordless burst) that steps
    on the other talker opens at DUCK dB with 2-fr crossfades rather than at full level.
Output: {mic: [[from, to], [from, to, -2.5], ...]} sorted, the plan's "mics" shape.
"""
import json
import re
import statistics

WORD_PRE, WORD_POST = 8, 12        # frames around an owned word stretch (was 5 / 8)
OPEN_DB, STAY_DB = 6.0, 3.0        # dB over the others' spill to open / to stay open
FLOOR_OPEN, FLOOR_STAY = 10.0, 6.0  # dB over the mic's own silence floor to open / to stay open
MIN_RUN = 4                        # frames: a shorter level run is a blip
LEVEL_PRE, HOLD = 3, 12            # frames: a level run opens this early, holds this long after
MERGE = 12                         # frames: opens closer than this join
SHORT_BURST = 15                   # frames: a wordless run this short over the other talker = backchannel
SPILL_DEFAULT = 12.0               # dB, when a mic has too few clear words to measure
DUCK = -2.5                        # Jordan, 2026-11-05
BACK = {"right", "yeah", "yes", "mm-hmm", "-hmm", "hmm", "mm", "uh-huh", "okay", "sure", "correct",
        "absolutely", "exactly", "um", "uh", "so", "and", "yep", "wow", "gosh", "agree", "i"}


def load_levels(path):
    return json.load(open(path, encoding="utf-8"))["mics"]


def _stretches(ws):
    out = []
    for w in ws:
        if out and w["s"] - out[-1]["e"] <= 24:
            out[-1]["e"] = max(out[-1]["e"], w["e"])
            out[-1]["w"].append(w["w"])
        else:
            out.append({"s": w["s"], "e": w["e"], "w": [w["w"]]})
    return out


def _backchannel(st):
    toks = [re.sub(r"[^a-z\-']", "", x.lower()) for x in st["w"]]
    return len(toks) <= 3 and all(t in BACK or not t for t in toks)


def _merge(spans):
    out = []
    for a, b in sorted(spans):
        if out and a <= out[-1][1] + MERGE:
            out[-1][1] = max(out[-1][1], b)
        else:
            out.append([a, b])
    return out


def gate(words, people, levels, lo, hi, use_levels=True):
    """words: owned words (mic, s, e, w, clear), any range; people: the plan's mics; levels: the
    levels file's "mics" (or None: words only); [lo, hi): the frames that matter."""
    W = sorted((w for w in words if w["mic"] in people), key=lambda w: w["s"])
    by = {p: _stretches([w for w in W if w["mic"] == p]) for p in people}
    talk = {p: [x for x in by[p] if not _backchannel(x)] for p in people}

    def overlaps_other(p, a, b):
        return any(x["s"] < b and a < x["e"] for q in people if q != p for x in talk[q])

    level_runs = {p: [] for p in people}
    LV = {p: levels[p] for p in people if levels and p in levels} if use_levels else {}
    if len(LV) == len(people) > 1:
        def lv(p, f):
            t = LV[p]
            i = int(f) - int(t["start"])
            return t["db"][i] if 0 <= i < len(t["db"]) else -120.0

        spill = {}
        for p in people:
            clear = [w for w in W if w["mic"] == p and w.get("clear")]
            for q in people:
                if q == p:
                    continue
                d = [lv(p, (w["s"] + w["e"]) / 2) - lv(q, (w["s"] + w["e"]) / 2) for w in clear[::2]]
                spill[(p, q)] = statistics.median(d) if len(d) >= 20 else SPILL_DEFAULT
        floor = {}
        for p in people:
            seg = sorted(LV[p]["db"][max(0, lo - int(LV[p]["start"])):max(0, hi - int(LV[p]["start"]))]) or sorted(LV[p]["db"])
            floor[p] = seg[len(seg) // 10]
        for p in people:
            others = [q for q in people if q != p]
            on, run = False, None
            for f in range(lo, hi):
                x = lv(p, f)
                over = min(x - (lv(q, f) - spill[(q, p)]) for q in others)
                above = x - floor[p]
                hot = over >= (STAY_DB if on else OPEN_DB) and above >= (FLOOR_STAY if on else FLOOR_OPEN)
                if hot:
                    run = [f, f + 1] if not on else [run[0], f + 1]
                    on = True
                elif on:
                    on = False
                    if run[1] - run[0] >= MIN_RUN:
                        level_runs[p].append(run)
            if on and run[1] - run[0] >= MIN_RUN:
                level_runs[p].append(run)

    mics = {}
    for p in people:
        opens, ducks = [], []
        for st in by[p]:
            if _backchannel(st) and overlaps_other(p, st["s"], st["e"]):
                ducks.append([int(st["s"]) - 3, int(st["e"]) + 4])
                continue
            opens.append([int(st["s"]) - WORD_PRE, int(st["e"]) + WORD_POST])
        for a, b in level_runs[p]:
            if b - a <= SHORT_BURST and overlaps_other(p, a, b) and not any(
                    w["mic"] == p and w["s"] < b and a < w["e"] for w in W):
                ducks.append([a - 3, b + 4])
            else:
                opens.append([a - LEVEL_PRE, b + HOLD])
        opens = _merge(opens)
        # a duck inside (or touching) a full open plays at full level: the open grows to cover all of
        # it (dropping the duck alone left the part outside the open shut)
        ducks = _merge(ducks)
        while True:
            touch = [d for d in ducks if any(a - 2 <= d[1] and d[0] <= b + 2 for a, b in opens)]
            if not touch:
                break
            opens = _merge(opens + touch)
            ducks = [d for d in ducks if d not in touch]
        mics[p] = sorted(opens + [[a, b, DUCK] for a, b in ducks])
    return mics
