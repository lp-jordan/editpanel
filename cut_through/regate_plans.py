#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Re-gate built conversation plans with today's mic gating (mic_gate.py): only the plan's "mics"
spans change. Picture, removals and every kept frame stay exactly as built, so no Claude call and
no re-place. Build (or round2_rebuild.py with PLAN_FILES) then lays the mic tracks from them.

Usage (any Python 3, stdlib only):
    python regate_plans.py <run folder | plan.json ...> [out=<folder>] [words_only=1]
  run folder: every <LABEL>__v*_plan.json in it (words_ / levels_ files found beside them).
  out=: write the re-gated plans there instead (a dry run); without it each plan is rewritten in
  place and the first time its original is kept as <plan>__gate1.json.
  words_only=1: gate from words alone with today's margins (for comparison).
Prints, per plan, how many mic openings changed and how much more time the mics are open.
"""
import glob
import importlib.util
import json
import os
import re
import shutil
import sys


def _gate():
    spec = importlib.util.spec_from_file_location(
        "cut_through_mic_gate", os.path.join(os.path.dirname(os.path.abspath(__file__)), "mic_gate.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def plans_in(args):
    out = []
    for a in args:
        if os.path.isdir(a):
            out += sorted(p for p in glob.glob(os.path.join(glob.escape(a), "*__v*_plan.json"))
                          if not re.search(r"__(gate1|round1)\.json$", p))
        else:
            out.append(a)
    return out


def open_frames(spans, kept):
    return sum(max(0, min(b, kb) - max(a, ka)) for s in spans for a, b in [s[:2]] for ka, kb in kept)


def main(argv):
    opts = dict(a.split("=", 1) for a in argv if "=" in a and not os.path.exists(a))
    files = plans_in([a for a in argv if a not in [f"{k}={v}" for k, v in opts.items()]])
    if not files:
        raise SystemExit(__doc__)
    g = _gate()
    cache = {}
    for pf in files:
        plan = json.load(open(pf, encoding="utf-8"))
        people = list(plan.get("mics") or {})
        if (plan.get("audio") or {}).get("source") == "camera" or len(people) < 2:
            print(f"{os.path.basename(pf)}: not a multi-mic conversation, left as is")
            continue
        d = os.path.dirname(os.path.abspath(pf))
        label = plan.get("label") or os.path.basename(pf).split("__")[0]
        wf, lf = os.path.join(d, f"words_{label}.json"), os.path.join(d, f"levels_{label}.json")
        if wf not in cache:
            data = json.load(open(wf, encoding="utf-8"))
            cache[wf] = [w for w in data["words"] if w.get("own", True) and not w.get("ghost")]
        if lf not in cache:
            cache[lf] = g.load_levels(lf) if os.path.exists(lf) else None
        kept = [(v["in"], v["out"]) for v in plan["video"]]
        lo, hi = min(a for a, _ in kept) - 30, max(b for _, b in kept) + 30
        words = [w for w in cache[wf] if lo <= w["s"] < hi]
        new = g.gate(words, people, cache[lf], lo, hi, use_levels=opts.get("words_only") != "1")
        before = sum(open_frames(plan["mics"][p], kept) for p in people)
        after = sum(open_frames(new[p], kept) for p in people)
        n0 = sum(len(plan["mics"][p]) for p in people)
        n1 = sum(len(new[p]) for p in people)
        plan["mics"] = new
        if opts.get("out"):
            os.makedirs(opts["out"], exist_ok=True)
            dest = os.path.join(opts["out"], os.path.basename(pf))
        else:
            backup = pf[:-5] + "__gate1.json"
            if not os.path.exists(backup):
                shutil.copyfile(pf, backup)
            dest = pf
        with open(dest, "w", encoding="utf-8") as fh:
            json.dump(plan, fh, indent=1)
        print(f"{os.path.basename(pf)}: mic openings {n0} → {n1}; open {before / 23.976:.0f} s → {after / 23.976:.0f} s")


if __name__ == "__main__":
    main(sys.argv[1:])
