#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through round 2 (Build → Refine), the listening half: what the BUILT timelines really play.

EditPanel renders each rough cut's audio right after Build (what Jordan would hear in review:
crossfades, mic gating, import offsets included) and runs this in the transcription pack's Python.
For every timeline it listens with two tools that can't fill words in from context:
  * join_check.py: forced alignment + edge loudness at every join (Score's join check);
  * greedy CTC decoding with the pack's wav2vec2 model (letters only, no language model).
and returns, in multicam source frames, what place_cuts.py's second pass should do (Jordan's "safe"
fixes, 2026-12-02):
  * keep=  a false double: Whisper wrote one spoken word twice ("job job", "milestones. stones.") and the
           edit cut a copy as a flub, taking the real word with it (Chad Volkert: 22 of 22 checked by ear).
           Where the plan cut one copy and the kept copy isn't heard whole at that join, the copy goes back.
           The placer re-fits the angles afterwards, so a camera change that cut forced goes with it.
  * trim=  a gap: silence across a join (or at the head / tail) well over the delivery's pause rule.
Everything else it hears (clipped edges, repeats left in) is reported, never fixed.

Usage (the pack's Python):
    python refine_check.py <job.json>
job.json: {"words": <words_LABEL.json>, "levels": <levels_LABEL.json>, "out": <refine_LABEL.json>,
           "timelines": [{"name", "audio", "fps", "start_frame", "pieces": [...], "plan": <plan.json>,
                          "pause_max", "pause_left", "head", "tail"}]}  (the delivery's pause rule)
pieces: ct_read_timeline's picture pieces (record start/end, multicam src_in/src_out).
"""
import difflib
import importlib.util
import json
import math
import os
import re
import sys
import time

PAD = 3                     # frames of air kept before / after a word given back (place_cuts' non-scripted pad)
MAX_MOVE = 12               # a copy that doesn't touch its twin comes back at most this far
GIVE_BACK = 36              # frames: a false double gives back at most this (a whole word)
DOUBLE_GAP_FR = 24          # frames: two same words this close in the transcript count as a doubled word
REPEAT_GAP_SEC = 1.2        # a heard repeat: copies at most this far apart
LEGIT_DOUBLES = {"that", "had", "very", "no", "yeah", "really", "bye", "is"}
SILENT_REL_DB = -24         # a 10 ms step this far under the speaker's median speech is silence
GAP_OVER = 12               # frames over the pause rule before a gap at a join is trimmed
HEAD, TAIL = 18, 24         # place_cuts: frames kept before the first / after the last word
EDGE_OVER = 24              # frames of extra dead air at the head / tail before it's trimmed
MIN_TRIM = 3                # a trim shorter than this isn't worth a re-place


def _load(name, file):
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location(name, os.path.join(here, file))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def norm(w):
    return re.sub(r"[^a-z']", "", str(w).lower()).strip("'")


def same_word(a, b):
    """Copy 1 (a) against copy 2 (b): equal, copy 1 a 3+ letter start of copy 2, or close spelling on 5+
    letters (CTC spelling is rough: "becaus", "importent")."""
    if not a or not b:
        return False
    if a == b:
        return True
    if len(a) >= 3 and len(b) > len(a) and b.startswith(a):
        return True
    return min(len(a), len(b)) >= 5 and abs(len(a) - len(b)) <= 1 and difflib.SequenceMatcher(None, a, b).ratio() >= 0.8


def whole_word(h, want):
    return h == want or (len(want) >= 5 and abs(len(h) - len(want)) <= 1
                         and difflib.SequenceMatcher(None, h, want).ratio() >= 0.8)


def greedy_words(x, model, meta, device, sr=16000, chunk_sec=20.0, overlap_sec=1.0):
    """Letters the acoustic model hears, no language model: [{w, s, e, p}] in seconds from the render start."""
    import numpy as np
    import torch

    d = meta["dictionary"]
    inv = {i: c for c, i in d.items()}
    blank = d.get("[pad]", d.get("<pad>", 0))
    sep = "|" if "|" in d else " "
    out = []
    step = int((chunk_sec - 2 * overlap_sec) * sr)
    n = len(x)
    pos = 0
    while pos < n:
        a = max(0, pos - int(overlap_sec * sr))
        b = min(n, pos + step + int(overlap_sec * sr))
        wav = torch.from_numpy(np.ascontiguousarray(x[a:b], dtype=np.float32)).unsqueeze(0).to(device)
        with torch.inference_mode():
            if meta.get("type") == "huggingface":
                em = model(wav).logits
            else:
                em, _ = model(wav)
            em = torch.log_softmax(em, dim=-1)[0].cpu()
        prob, ids = em.max(dim=-1)
        prob, ids = prob.exp().numpy(), ids.numpy()
        T = len(ids)
        sec = (b - a) / sr / max(1, T)
        got, cur, prev = [], None, None
        for t in range(T):
            i = int(ids[t])
            if i == blank:
                prev = i
                continue
            ch = inv.get(i, "")
            if ch == sep or ch == " ":
                if cur:
                    got.append(cur)
                    cur = None
                prev = i
                continue
            if i == prev and cur is not None:          # CTC: a held letter, not a new one
                cur["e"] = a / sr + (t + 1) * sec
                cur["ps"].append(float(prob[t]))
                continue
            if cur is None:
                cur = {"w": "", "s": a / sr + t * sec, "e": a / sr + (t + 1) * sec, "ps": []}
            cur["w"] += ch
            cur["e"] = a / sr + (t + 1) * sec
            cur["ps"].append(float(prob[t]))
            prev = i
        if cur:
            got.append(cur)
        lo = pos / sr if pos else 0.0                  # the overlaps are decoded twice: keep this chunk's own stretch
        hi = (pos + step) / sr if pos + step < n else 1e9
        out += [w for w in got if lo <= w["s"] < hi]
        pos += step
    words = []
    for w in out:
        t = norm(w["w"])
        if t:
            words.append({"w": t, "s": w["s"], "e": w["e"], "p": round(sum(w["ps"]) / max(1, len(w["ps"])), 2)})
    words.sort(key=lambda w: w["s"])
    return words


def source_levels(plan, lvj):
    """lvl(frame) on the plan's mics (loudest per frame), as place_cuts.py reads them, and the sound threshold."""
    if not lvj:
        return (lambda f: -100.0), -100.0
    roles = list(plan.get("mics") or {}) or [(plan.get("audio") or {}).get("angle")]
    tracks = [lvj["mics"][r] for r in roles if r in lvj["mics"]] or list(lvj["mics"].values())[:1]
    f0 = min(int(t["start"]) for t in tracks)
    f1 = max(int(t["start"]) + len(t["db"]) for t in tracks)
    comb = [-100.0] * (f1 - f0)
    for t in tracks:
        for i, v in enumerate(t["db"]):
            j = int(t["start"]) + i - f0
            comb[j] = max(comb[j], v)

    def lvl(f):
        i = int(f) - f0
        return comb[i] if 0 <= i < len(comb) else -100.0
    return lvl, comb


def analyze(t, words, ghosts, lvj, model, meta, device, tr, jc):
    import numpy as np

    fps = float(t["fps"])
    t0 = int(t["start_frame"])
    pieces = sorted(t["pieces"], key=lambda p: p["start"])
    plan = json.load(open(t["plan"], encoding="utf-8"))
    pause_max = int(t.get("pause_max") or 30)
    pause_left = int(t.get("pause_left") or 11)
    head_keep = int(t.get("head") or HEAD)
    tail_keep = int(t.get("tail") or TAIL)

    lvl, comb = source_levels(plan, lvj)
    thr = -100.0
    if comb:
        inside = [lvl(f) for w in words[::3] for f in range(int(w["s"]) + 1, int(w["e"]))]
        speech = sorted(inside)[len(inside) // 2] if inside else -30.0
        floor = sorted(comb)[len(comb) // 10]
        thr = max(floor + 6, speech - 24)

    def sound(f):
        return lvl(f) > thr

    def first_sound_end(f_end, reach):
        last = None
        for f in range(int(f_end) - 2, int(f_end) + reach + 1):
            if sound(f):
                last = f
            elif last is not None and f - last > 2:
                break
        return (last + 1) if last is not None else int(round(f_end))

    def first_sound_start(f_start, reach):
        first = None
        for f in range(int(f_start) + 2, int(f_start) - reach - 1, -1):
            if sound(f):
                first = f
            elif first is not None and first - f > 2:
                break
        return first if first is not None else int(round(f_start))

    def piece_at(rec):
        for k, p in enumerate(pieces):
            if p["start"] <= rec < p["end"]:
                return k
        return len(pieces) - 1 if rec >= pieces[-1]["end"] else 0

    def src_of(rec):
        k = piece_at(rec)
        return k, pieces[k]["src_in"] + (rec - pieces[k]["start"])

    joins = [k for k in range(len(pieces) - 1) if abs(pieces[k + 1]["src_in"] - pieces[k]["src_out"]) > 1]

    # 1. Score's join check (forced alignment + edge loudness), for the report
    jt = jc.check_timeline({"name": t["name"], "audio": t["audio"], "fps": fps, "start_frame": t0, "pieces": pieces},
                           words, model, meta, device, tr)
    by_cut = {t0 + int(j["rec"]): j for j in jt.get("joins", []) if j.get("rec") is not None}
    speech_db = float(jt.get("speech_db") or -30.0)

    # 2. what is heard, no context
    x = tr.read_audio(t["audio"])
    env = jc.envelope(x)                             # 10 ms steps, dB
    heard = greedy_words(x, model, meta, device)
    for h in heard:
        h["rs"] = t0 + h["s"] * fps
        h["re"] = t0 + h["e"] * fps
    expected = jc.kept_words(words, pieces)

    findings, keeps, trims = [], [], []

    # 3. false doubles: the plan cut one copy of a doubled word; listen where the kept copy plays
    def is_kept(w):
        mid = (w["s"] + w["e"]) / 2
        return any(p["src_in"] <= mid < p["src_out"] for p in pieces)

    seen = set()
    for a, b in zip(words, words[1:]):
        if norm(a["w"]) != norm(b["w"]) or len(norm(a["w"])) < 2 or b["s"] - a["e"] > DOUBLE_GAP_FR:
            continue
        ka, kb = is_kept(a), is_kept(b)
        if ka == kb:
            continue
        gone, kept_w = (a, b) if kb else (b, a)
        gm = (gone["s"] + gone["e"]) / 2
        k = next((k for k in joins if pieces[k]["src_out"] <= gm < pieces[k + 1]["src_in"]), None)
        if k is None or k in seen:
            continue
        side = "after" if kb else "before"           # where the kept copy sits against the join
        kp = pieces[k + 1] if side == "after" else pieces[k]
        if not kp["src_in"] <= (kept_w["s"] + kept_w["e"]) / 2 < kp["src_out"]:
            continue
        seen.add(k)
        want = norm(kept_w["w"])
        ks = kp["start"] + (kept_w["s"] - kp["src_in"])
        ke = kp["start"] + (kept_w["e"] - kp["src_in"])
        near = [h for h in heard if h["re"] > ks - 6 and h["rs"] < ke + 6]
        whole = any(whole_word(h["w"], want) for h in near)
        if whole:
            continue                                   # the kept copy plays whole: the cut was fine
        part = next((h["w"] for h in near if len(h["w"]) < len(want) and (want.startswith(h["w"]) or want.endswith(h["w"]))), None)
        m = (by_cut.get(pieces[k]["end"]) or {}).get(side) or {}
        signs = jc.side_flags(m, False)[0] if m else []
        weak = min(a.get("p", 1), b.get("p", 1)) < 0.8
        close = b["s"] - a["e"] <= 6
        fix = bool(part or signs or weak or close)
        gap = b["s"] - a["e"]
        if side == "after":                           # copy 1 was cut: the shot after the join starts earlier
            old = pieces[k + 1]["src_in"]
            lim = gone["s"] if gap <= 6 else kept_w["s"] - MAX_MOVE
            target = max(first_sound_start(kept_w["s"], GIVE_BACK) - PAD, int(lim) - PAD, old - GIVE_BACK)
            if target <= pieces[k]["src_out"] <= old:
                target = pieces[k]["src_out"]
            span = [int(target), int(old)]
        else:                                          # copy 2 was cut: the shot before the join ends later
            old = pieces[k]["src_out"]
            lim = gone["e"] if gap <= 6 else kept_w["e"] + MAX_MOVE
            target = min(first_sound_end(kept_w["e"], GIVE_BACK) + PAD, int(math.ceil(lim)) + PAD, old + GIVE_BACK)
            if old <= pieces[k + 1]["src_in"] <= target:
                target = pieces[k + 1]["src_in"]
            span = [int(old), int(target)]
        f = {"kind": "false_double", "rec": pieces[k]["end"] - t0, "word": kept_w["w"].strip(), "side": side,
             "heard": " ".join(h["w"] for h in near), "signs": ([f"heard \"{part}\"" if part else "not heard whole"] + signs
                                                                  + (["a copy Whisper doubted"] if weak else [])
                                                                  + (["copies touch"] if close else []))}
        if fix and span[1] - span[0] >= 1:
            keeps.append(span + [f"false double \"{f['word']}\""])
            f["fix"] = f"keep {span[0]}-{span[1]}"
        findings.append(f)

    # 4. gaps: silence across a join well over the pause rule → trim back to the rule
    quiet = speech_db + SILENT_REL_DB

    def step_of(rec):
        return int(round((rec - t0) / fps * 100))

    def rec_of(step):
        return t0 + step / 100 * fps

    for k in joins:
        a, b = pieces[k], pieces[k + 1]
        i = step_of(a["end"])
        if not (0 < i < len(env)) or env[max(0, i - 2):i + 2].max() > quiet:
            continue
        lo = i
        while lo > 0 and env[lo - 1] <= quiet and rec_of(lo - 1) > a["start"]:
            lo -= 1
        hi = i
        while hi < len(env) and env[hi] <= quiet and rec_of(hi + 1) < b["end"]:
            hi += 1
        g0, g1 = rec_of(lo), rec_of(hi)
        gap = g1 - g0
        if gap <= pause_max + GAP_OVER:
            continue
        l1 = int(math.ceil(pause_left / 2))
        l2 = pause_left - l1
        left = [int(math.ceil(a["src_in"] + (g0 + l1 - a["start"]))), int(a["src_out"])]
        right = [int(b["src_in"]), int(b["src_in"] + (g1 - l2 - b["start"]))]
        done = []
        for span in (left, right):
            if span[1] - span[0] >= MIN_TRIM:
                trims.append(span + [f"gap {gap:.0f} fr at a join"])
                done.append(f"trim {span[0]}-{span[1]}")
        findings.append({"kind": "gap", "rec": a["end"] - t0, "frames": round(gap), "fix": ", ".join(done) or None})

    # head / tail dead air (the orphan opening word's cousin, after the build)
    if len(env):
        loud = np.nonzero(env > quiet)[0]
        if len(loud):
            first, last = rec_of(int(loud[0])), rec_of(int(loud[-1]) + 1)
            head = first - pieces[0]["start"]
            if head > head_keep + EDGE_OVER and piece_at(first) == 0:
                span = [int(pieces[0]["src_in"]), int(pieces[0]["src_in"] + (first - head_keep - pieces[0]["start"]))]
                if span[1] - span[0] >= MIN_TRIM:
                    trims.append(span + [f"{head:.0f} fr of dead air at the head"])
                findings.append({"kind": "head_air", "rec": 0, "frames": round(head), "fix": f"trim {span[0]}-{span[1]}"})
            tail = pieces[-1]["end"] - last
            if tail > tail_keep + EDGE_OVER and piece_at(last) == len(pieces) - 1:
                p = pieces[-1]
                span = [int(math.ceil(p["src_in"] + (last + tail_keep - p["start"]))), int(p["src_out"])]
                if span[1] - span[0] >= MIN_TRIM:
                    trims.append(span + [f"{tail:.0f} fr of dead air at the tail"])
                findings.append({"kind": "tail_air", "rec": p["end"] - t0, "frames": round(tail), "fix": f"trim {span[0]}-{span[1]}"})

    # 5. reported only: repeats still heard, clipped edges the join check flagged
    i = 0
    while i < len(heard):
        hit = None
        for n in (3, 2, 1):
            A, B = heard[i:i + n], heard[i + n:i + 2 * n]
            if len(B) < n or (n == 1 and len(A[0]["w"]) < 2 and A[0]["w"] not in ("i", "a")):
                continue
            if all(same_word(p["w"], q["w"]) for p, q in zip(A, B)) and B[0]["s"] - A[-1]["e"] <= REPEAT_GAP_SEC:
                hit = (n, A, B)
                break
        if not hit:
            i += 1
            continue
        n, A, B = hit
        if not (n == 1 and A[0]["w"] in LEGIT_DOUBLES):
            findings.append({"kind": "repeat_heard", "rec": int(A[0]["rs"]) - t0,
                             "text": " ".join(h["w"] for h in A + B), "conf": round(min(h["p"] for h in A + B), 2)})
        i += 2 * n
    for fl in jt.get("flags", []):
        findings.append({"kind": fl["kind"], "rec": fl["rec"], "why": fl["why"]})

    findings.sort(key=lambda f: f["rec"])
    return {"name": t["name"], "plan": t["plan"], "joins": len(joins), "heard_words": len(heard), "speech_db": round(speech_db, 1),
            "findings": findings, "keeps": keeps, "trims": trims}


def main():
    job = json.load(open(sys.argv[1], encoding="utf-8"))
    jc = _load("ct_join_check", "join_check.py")
    tr = jc._transcribe()
    tr.cuda_dlls()
    import torch
    import whisperx
    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"▸ Loading the aligner ({device})", flush=True)
    model, meta = whisperx.load_align_model(language_code="en", device=device)
    wf = json.load(open(job["words"], encoding="utf-8"))
    every = [w for w in wf.get("words", []) if isinstance(w.get("s"), (int, float)) and isinstance(w.get("e"), (int, float))]
    words = sorted((w for w in every if w.get("own", True) and not w.get("ghost")), key=lambda w: w["s"])
    ghosts = [w for w in every if w.get("ghost")]
    lvj = json.load(open(job["levels"], encoding="utf-8")) if job.get("levels") and os.path.exists(job["levels"]) else None
    out = {"madeAt": time.time(), "device": device, "timelines": []}
    tls = job["timelines"]
    for i, t in enumerate(tls):
        print(f"▸ Listening {i + 1}/{len(tls)}: {t['name']}", flush=True)
        t_start = time.time()
        try:
            r = analyze(t, words, ghosts, lvj, model, meta, device, tr, jc)
        except Exception as exc:                       # noqa: BLE001 — report it, go on with the next
            r = {"name": t["name"], "plan": t.get("plan"), "findings": [], "keeps": [], "trims": [],
                 "error": f"{type(exc).__name__}: {exc}"}
        r["seconds"] = round(time.time() - t_start, 1)
        out["timelines"].append(r)
        print(f"  {t['name']}: {len(r['keeps'])} given back, {len(r['trims'])} trimmed, {len(r['findings'])} heard"
              + (f" — {r['error']}" if r.get("error") else "") + f" ({r['seconds']:.0f}s)", flush=True)
    with open(job["out"], "w", encoding="utf-8") as fh:
        json.dump(out, fh, indent=1)
    print(f"Wrote {job['out']}", flush=True)


if __name__ == "__main__":
    main()
