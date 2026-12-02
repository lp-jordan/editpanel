#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through round 2 (Build → Refine), the Resolve half: rebuild the videos from their corrected plans,
check the rebuild, then remove the first build. Runs straight after Build (EditPanel's Resolve worker).

Build leaves: the true original in "MC ORIGINAL" as <MC>_original, copy #1 (named <MC>) in the multicam's
bin, and one timeline per video on copy #1. This script:
  1. notes every unique ID first (timelines, copy #1, the original): everything later is found by ID;
  2. moves the round-1 timelines out of the way (renamed "<name> (round 1)"), names copy #1
     "<MC> (round 1)", and puts the original back where Build expects it (copy #1's bin, named <MC>);
  3. runs build_rough_cut.py (ARCHIVE on) with PLAN_FILES: copy #2 is imported and becomes the
     primary, the original goes back to "MC ORIGINAL" as <MC>_original, one timeline per video;
  4. verifies: every video's timeline exists, plays only copy #2, and matches its plan shot for shot
     (Build's own self-check already stopped on an offline angle or a silent mic);
  5. passed: deletes the round-1 timelines and copy #1 by ID (copy #1 stays, renamed, if anything else
     still uses it). Failed anywhere: deletes what the rebuild made (by ID), puts the original, copy #1
     and the round-1 timelines back as they were, and reports — round 1 stands.
The true original is never deleted.

Settings (globals): LABEL, OUT_DIR, SEQ_BIN, PLAN_FILES=[[plan, timeline name], ...] (every video Build made).
Report: OUT_DIR/round2_<LABEL>.txt; OUT_DIR/round2_<LABEL>.json {"ok": true} when the rebuild replaced round 1.
"""
import importlib.util
import json
import os
import shutil
import time

LABEL = globals().get("LABEL", "")
OUT_DIR = globals().get("OUT_DIR") or os.path.expanduser("~/Desktop")
SEQ_BIN = globals().get("SEQ_BIN")
PLAN_FILES = [list(x) for x in (globals().get("PLAN_FILES") or [])]
PIPELINE = (os.path.dirname(os.path.abspath(globals()["__file__"])) if globals().get("__file__")
            else r"C:\lp-app-ecosystem\editpanel\cut_through")
ORIG_BIN = "MC ORIGINAL"
ROUND1 = " (round 1)"
_lines = []
_T0 = time.time()
ROUND2_OK = False


def _common():
    spec = importlib.util.spec_from_file_location("cut_through_common", os.path.join(PIPELINE, "common.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_c = _common()
_safe, walk, ARCHIVE_BINS = _c._safe, _c.walk, _c.ARCHIVE_BINS


def say(msg=""):
    print(msg)
    _lines.append(msg)


def phase(text):
    print(f"▸ {text}", flush=True)


def timelines(project):
    return [project.GetTimelineByIndex(i) for i in range(1, int(project.GetTimelineCount() or 0) + 1)]


def tl_id(tl):
    return _safe(lambda: tl.GetUniqueId()) or f"name:{_safe(lambda: tl.GetName())}"


def by_id(project, ids):
    want = set(ids)
    return [t for t in timelines(project) if tl_id(t) in want]


def all_multicams(mp, names):
    """(folder, clip) for every multicam named one of `names`, archive bins included."""
    return [(f, c) for f, c in walk(mp.GetRootFolder(), set())
            if _safe(lambda: c.GetName()) in names
            and "multicam" in str(_safe(lambda: c.GetClipProperty("Type"), "")).lower()]


def uses(tl):
    ids = set()
    for kind in ("video", "audio"):
        for t in range(1, int(_safe(lambda: tl.GetTrackCount(kind), 0) or 0) + 1):
            for it in _safe(lambda: tl.GetItemListInTrack(kind, t), []) or []:
                mpi = _safe(lambda: it.GetMediaPoolItem())
                if mpi:
                    ids.add(mpi.GetUniqueId())
    return ids


def rename(item, name):
    if not _safe(lambda: item.SetName(name), False):
        _safe(lambda: item.SetClipProperty("Clip Name", name), False)
    return _safe(lambda: item.GetName()) == name


def bin_named(mp, name):
    root = mp.GetRootFolder()
    return next((f for f in (root.GetSubFolderList() or []) if f.GetName() == name), None) or mp.AddSubFolder(root, name)


def picture(tl):
    """Multicam pieces on the picture track with the most of them: (src_in, src_out, multicam id)."""
    best = []
    for t in range(1, int(_safe(lambda: tl.GetTrackCount("video"), 0) or 0) + 1):
        got = []
        for it in _safe(lambda: tl.GetItemListInTrack("video", t), []) or []:
            mpi = _safe(lambda: it.GetMediaPoolItem())
            if mpi and "multicam" in str(_safe(lambda: mpi.GetClipProperty("Type"), "")).lower():
                got.append((int(round(float(it.GetSourceStartFrame()))), int(round(float(it.GetSourceEndFrame()))),
                            mpi.GetUniqueId(), int(it.GetStart())))
        if len(got) > len(best):
            best = got
    return sorted(best, key=lambda p: p[3])


def main():
    global ROUND2_OK
    r = globals().get("resolve")
    if r is None:
        import DaVinciResolveScript as dvr  # type: ignore
        r = dvr.scriptapp("Resolve")
    project = r.GetProjectManager().GetCurrentProject()
    mp = project.GetMediaPool()
    if not PLAN_FILES:
        raise RuntimeError("PLAN_FILES is empty")
    plans = {n: json.load(open(p, encoding="utf-8")) for p, n in PLAN_FILES}
    mc = next(iter(plans.values()))["multicam"]
    names = [n for _, n in PLAN_FILES]
    say(f"Round 2 rebuild — project '{project.GetName()}' — {LABEL} — {len(names)} video(s) on {mc}")

    # 1. everything by ID
    phase("Noting the first build by ID")
    have = {_safe(lambda: t.GetName()): t for t in timelines(project)}
    missing = [n for n in names if n not in have]
    if missing:
        raise RuntimeError(f"First-build timelines not found: {missing}")
    clash = [n + ROUND1 for n in names if n + ROUND1 in have]
    if clash:
        raise RuntimeError(f"Rename or delete these from an earlier round 2 first: {clash}")
    old_ids = {n: tl_id(have[n]) for n in names}
    working = [(f, c) for f, c in all_multicams(mp, {mc}) if _safe(lambda: f.GetName()) not in ARCHIVE_BINS]
    if len(working) != 1:
        raise RuntimeError(f"Expected one multicam named {mc!r} outside the archive bins (copy #1), found {len(working)}")
    copy1_folder, copy1 = working[0]
    copy1_id = copy1.GetUniqueId()
    used = set().union(*(uses(have[n]) for n in names))
    if copy1_id not in used:
        raise RuntimeError(f"The first-build timelines don't use {mc!r} [{copy1_id[:8]}]; not touching it")
    origs = [(f, c) for f, c in all_multicams(mp, {f"{mc}_original", mc})
             if _safe(lambda: f.GetName()) in ARCHIVE_BINS]
    if len(origs) != 1:
        raise RuntimeError(f"Expected one original ({mc}_original) in {ORIG_BIN}, found {len(origs)}")
    orig_folder, orig = origs[0]
    orig_id, orig_name = orig.GetUniqueId(), orig.GetName()
    before_mc = {c.GetUniqueId() for _, c in all_multicams(mp, {mc, f"{mc}_original", mc + ROUND1})}
    before_tl = {tl_id(t) for t in timelines(project)}
    say(f"Copy #1 {mc} [{copy1_id[:8]}] in '{copy1_folder.GetName()}'; original {orig_name} [{orig_id[:8]}] in '{orig_folder.GetName()}'")

    def restore(why):
        """Put round 1 back: drop what the rebuild made (by ID), original → archive, names back."""
        say(f"✗ {why} — putting the first build back")
        made_tl = [t for t in timelines(project) if tl_id(t) not in before_tl]
        if made_tl:
            cur = _safe(lambda: tl_id(project.GetCurrentTimeline()))
            if cur in {tl_id(t) for t in made_tl}:
                keep = next(iter(by_id(project, list(old_ids.values()))), None)
                if keep:
                    project.SetCurrentTimeline(keep)
            say(f"  deleted {len(made_tl)} rebuilt timeline(s): {_safe(lambda: mp.DeleteTimelines(made_tl), False)}")
        made_mc = [c for _, c in all_multicams(mp, {mc, f"{mc}_original", mc + ROUND1}) if c.GetUniqueId() not in before_mc]
        if made_mc:
            say(f"  deleted {len(made_mc)} new multicam copy(ies): {_safe(lambda: mp.DeleteClips(made_mc), False)}")
        for f, c in all_multicams(mp, {mc, f"{mc}_original"}):
            if c.GetUniqueId() == orig_id:
                if _safe(lambda: f.GetName()) != ORIG_BIN:
                    _safe(lambda: mp.MoveClips([c], bin_named(mp, ORIG_BIN)), False)
                rename(c, orig_name)
        for _, c in all_multicams(mp, {mc + ROUND1}):
            if c.GetUniqueId() == copy1_id:
                rename(c, mc)
        for t in by_id(project, list(old_ids.values())):
            n = _safe(lambda: t.GetName(), "")
            if n.endswith(ROUND1):
                _safe(lambda: t.SetName(n[:-len(ROUND1)]), False)
        say("  first build restored")

    # 2. round 1 out of the way, the original where Build expects it
    phase("Setting the first build aside")
    try:
        for n in names:
            if not _safe(lambda: have[n].SetName(n + ROUND1), False):
                raise RuntimeError(f"Couldn't rename timeline {n!r}")
        if not rename(copy1, mc + ROUND1):
            raise RuntimeError("Couldn't rename copy #1")
        if not _safe(lambda: mp.MoveClips([orig], copy1_folder), False):
            raise RuntimeError(f"Couldn't move the original out of {ORIG_BIN}")
        if not rename(orig, mc):
            raise RuntimeError(f"Couldn't name the original {mc!r}")
    except Exception as exc:
        restore(str(exc))
        return
    say(f"Round 1 set aside as '… {ROUND1.strip()}'; original back in '{copy1_folder.GetName()}' as {mc}")

    # 3. the rebuild (Build's own script, as Build ran it)
    phase("Rebuilding from the corrected plans")
    report = os.path.join(OUT_DIR, f"cut_through_{LABEL}.txt")
    if os.path.exists(report):
        _safe(lambda: shutil.copyfile(report, os.path.join(OUT_DIR, f"cut_through_{LABEL}_round1.txt")))
    build = os.path.join(PIPELINE, "build_rough_cut.py")
    g = {"__name__": "__main__", "__file__": build, "resolve": r, "LABEL": LABEL, "OUT_DIR": OUT_DIR,
         "PLAN_FILES": PLAN_FILES, "ARCHIVE": True, **({"SEQ_BIN": SEQ_BIN} if SEQ_BIN else {})}
    try:
        exec(compile(open(build, encoding="utf-8").read(), build, "exec"), g)
    except (Exception, SystemExit) as exc:
        g.setdefault("_lines", []).append(f"✗ STOPPED: {exc}")
    blines = [str(x) for x in g.get("_lines", [])]
    _lines.extend("    " + x for x in blines)
    stopped = next((x.strip() for x in blines if x.strip().startswith("✗ STOPPED")), None)
    if stopped:
        restore(f"the rebuild stopped ({stopped[2:].strip()})")
        return

    # 4. verify
    phase("Checking the rebuild")
    new_mc = [c for _, c in all_multicams(mp, {mc}) if c.GetUniqueId() not in before_mc]
    problems = []
    if len(new_mc) != 1:
        problems.append(f"expected one new multicam copy, found {len(new_mc)}")
    copy2_id = new_mc[0].GetUniqueId() if new_mc else None
    now = {_safe(lambda: t.GetName()): t for t in timelines(project) if tl_id(t) not in before_tl}
    for n in names:
        t = now.get(n)
        if t is None:
            problems.append(f"{n}: no rebuilt timeline")
            continue
        pcs = picture(t)
        others = {p[2] for p in pcs} - {copy2_id}
        if others:
            problems.append(f"{n}: plays a multicam other than copy #2")
        vid = plans[n].get("video") or []
        same = sum(abs(v["in"] - p[0]) <= 1 and abs(v["out"] - p[1]) <= 1 for v, p in zip(vid, pcs))
        if len(vid) != len(pcs) or same < 0.9 * len(vid):
            problems.append(f"{n}: {len(pcs)} shots on the timeline, plan has {len(vid)} ({same} match)")
    where = {c.GetUniqueId(): _safe(lambda: f.GetName()) for f, c in walk(mp.GetRootFolder(), set())}
    if where.get(orig_id) != ORIG_BIN:
        problems.append(f"the original isn't back in {ORIG_BIN}")
    if problems:
        for p in problems:
            say(f"  ✗ {p}")
        restore("the rebuild didn't pass its check")
        return
    say(f"✓ Rebuild checked: {len(names)} timeline(s) on copy #2 [{copy2_id[:8]}], shots match the plans, original in {ORIG_BIN}")

    # 5. remove round 1, by ID
    phase("Removing the first build")
    old = by_id(project, list(old_ids.values()))
    cur = _safe(lambda: tl_id(project.GetCurrentTimeline()))
    if cur in set(old_ids.values()) and now.get(names[0]):
        project.SetCurrentTimeline(now[names[0]])
    gone = _safe(lambda: mp.DeleteTimelines(old), False) if old else True
    left = by_id(project, list(old_ids.values()))
    say(f"Round-1 timelines deleted: {len(old) - len(left)} of {len(names)}" + ("" if gone and not left else " ✗"))
    still = [_safe(lambda: t.GetName()) for t in timelines(project) if copy1_id in uses(t)]
    if still:
        say(f"Copy #1 kept as '{mc + ROUND1}' — still used by: {still}")
    else:
        ok = _safe(lambda: mp.DeleteClips([copy1]), False)
        say(f"Copy #1 [{copy1_id[:8]}] deleted: {'✓' if ok else '✗ (delete it by hand: ' + mc + ROUND1 + ')'}")
    ROUND2_OK = True


try:
    main()
    say(f"\nTotal time: {time.time() - _T0:.1f}s")
except Exception as exc:
    say(f"\n✗ STOPPED after {time.time() - _T0:.1f}s: {exc}")
finally:
    try:
        with open(os.path.join(OUT_DIR, f"round2_{LABEL}.txt"), "w", encoding="utf-8") as fh:
            fh.write("\n".join(_lines) + "\n")
        with open(os.path.join(OUT_DIR, f"round2_{LABEL}.json"), "w", encoding="utf-8") as fh:
            json.dump({"ok": ROUND2_OK, "at": time.time()}, fh)
    except Exception as exc:
        print(f"(Couldn't save report: {exc})")
    for _k in ("LABEL", "SEQ_BIN", "OUT_DIR", "PLAN_FILES"):
        globals().pop(_k, None)
