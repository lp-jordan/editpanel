#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through headless, morning Build last step: delete the multicam headless_media.py made, so the
project keeps one multicam (Build's imported copy). Decided by Jordan 2026-12-11; the plans stay in
the run folder, so the worst case is a rebuild.

Every FCPXML import makes its own copy of the multicam (tested 2026-11-04); Build keeps the copy as
the primary and moves the original to "MC ORIGINAL" as <name>_original. Round 2 needs that original,
so this runs after Build AND round 2. It deletes only when all of these hold:
  - the multicam is the one this run made (by unique id, from OUT_DIR/headless_<LABEL>.json; never
    found by name) and its check against the plans passed,
  - Build's report has no "✗ STOPPED", and Build's copy (the plans' multicam name, outside the
    archive bins, another id) is in the project,
  - no timeline uses the original (video or audio).
Anything else: nothing is deleted, and the report says why.
Once the original is gone, "MC ORIGINAL" goes too if nothing is left in it (Jordan 2026-12-16).

Run in EditPanel's Resolve worker (or Resolve → Console → Py3, project open):
    LABEL="Session"; OUT_DIR=r"<run folder>"; exec(open(r"C:\\lp-app-ecosystem\\editpanel\\cut_through\\delete_original_mc.py", encoding="utf-8").read())
Report: OUT_DIR/delete_original_<LABEL>.txt; sets DELETED (True/False) for the caller.
"""
import importlib.util
import json
import os
from typing import Any, List

LABEL = globals().get("LABEL", "")
OUT_DIR = globals().get("OUT_DIR") or os.path.expanduser("~/Desktop")
PIPELINE = (os.path.dirname(os.path.abspath(globals()["__file__"])) if globals().get("__file__")
            else r"C:\lp-app-ecosystem\editpanel\cut_through")
ORIG_BIN = "MC ORIGINAL"                  # where Build put the original (import_into_resolve.py)
_lines: List[str] = []
DELETED = False


def _common():
    spec = importlib.util.spec_from_file_location("cut_through_common", os.path.join(PIPELINE, "common.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_c = _common()
_safe, walk = _c._safe, _c.walk


def say(msg: str = "") -> None:
    print(msg)
    _lines.append(msg)


def is_multicam(c: Any) -> bool:
    return "multicam" in str(_safe(lambda: c.GetClipProperty("Type"), "")).lower()


def users(project: Any, mc_id: str) -> List[str]:
    """Timelines with an item from the multicam `mc_id`."""
    out = []
    for i in range(1, int(project.GetTimelineCount() or 0) + 1):
        tl = project.GetTimelineByIndex(i)
        hit = False
        for kind in ("video", "audio"):
            for k in range(1, int(_safe(lambda: tl.GetTrackCount(kind), 0) or 0) + 1):
                for it in _safe(lambda: tl.GetItemListInTrack(kind, k), []) or []:
                    mpi = _safe(lambda: it.GetMediaPoolItem())
                    if mpi is not None and _safe(lambda: mpi.GetUniqueId()) == mc_id:
                        hit = True
                        break
                if hit:
                    break
            if hit:
                break
        if hit:
            out.append(_safe(lambda: tl.GetName(), "?"))
    return out


def remove_empty_bin(mp: Any) -> None:
    """The archive bin, only when Resolve says it holds no clip and no bin (no answer counts as not empty)."""
    root = mp.GetRootFolder()
    for f in _safe(lambda: root.GetSubFolderList(), []) or []:
        if _safe(lambda: f.GetName()) != ORIG_BIN:
            continue
        clips, subs = _safe(lambda: f.GetClipList()), _safe(lambda: f.GetSubFolderList())
        if clips is None or subs is None or len(clips) or len(subs):
            say(f"{ORIG_BIN} kept: it isn't empty")
            continue
        cur = _safe(lambda: mp.GetCurrentFolder())
        if cur is not None and _safe(lambda: cur.GetUniqueId()) == _safe(lambda: f.GetUniqueId(), ""):
            _safe(lambda: mp.SetCurrentFolder(root))
        ok = _safe(lambda: mp.DeleteFolders([f]), False)
        say(f"Removed the empty bin {ORIG_BIN}" if ok else f"{ORIG_BIN} is empty but Resolve didn't remove it")


def main() -> None:
    global DELETED
    r = globals().get("resolve")
    if r is None:
        import DaVinciResolveScript as dvr  # type: ignore
        r = dvr.scriptapp("Resolve")
    project = r.GetProjectManager().GetCurrentProject()
    mp = project.GetMediaPool()
    state_path = os.path.join(OUT_DIR, f"headless_{LABEL}.json")
    state = json.load(open(state_path, encoding="utf-8")) if os.path.isfile(state_path) else {}
    if not state.get("id") or not state.get("ok"):
        say(f"Not deleted: no checked multicam recorded for {LABEL} ({os.path.basename(state_path)})")
        return
    report = os.path.join(OUT_DIR, f"cut_through_{LABEL}.txt")
    text = open(report, encoding="utf-8").read() if os.path.isfile(report) else ""
    if not text or "✗ STOPPED" in text:
        say(f"Not deleted: Build didn't finish cleanly ({os.path.basename(report)})")
        return
    everything = [c for _, c in walk(mp.GetRootFolder(), set()) if is_multicam(c)]
    orig = [c for c in everything if _safe(lambda: c.GetUniqueId()) == state["id"]]
    if not orig:
        say("Not deleted: the multicam this run made isn't in the project any more")
        return
    copies = [c for _, c in walk(mp.GetRootFolder()) if is_multicam(c)
              and _safe(lambda: c.GetName()) == state["multicam"] and _safe(lambda: c.GetUniqueId()) != state["id"]]
    if not copies:
        say(f"Not deleted: Build's copy {state['multicam']!r} isn't in the project")
        return
    used = users(project, state["id"])
    if used:
        say(f"Not deleted: {len(used)} timeline(s) use it: {used[:5]}")
        return
    name = _safe(lambda: orig[0].GetName(), "?")
    if not _safe(lambda: mp.DeleteClips([orig[0]]), False):
        say(f"Not deleted: Resolve refused to delete {name}")
        return
    DELETED = True
    state["deleted"] = True
    json.dump(state, open(state_path, "w", encoding="utf-8"), indent=1)
    say(f"Deleted the original multicam {name}; Build's copy {state['multicam']} is the one left")
    remove_empty_bin(mp)


try:
    main()
except Exception as exc:
    say(f"Not deleted: {exc}")
finally:
    try:
        with open(os.path.join(OUT_DIR, f"delete_original_{LABEL}.txt"), "w", encoding="utf-8") as fh:
            fh.write("\n".join(_lines) + "\n")
    except Exception as exc:
        print(f"(Couldn't save report: {exc})")
    for _k in ("LABEL", "OUT_DIR"):
        globals().pop(_k, None)
