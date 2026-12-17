"""Hide / show cut-through's review markers so LPOS comment markers stand out (2026-12-17).

Resolve's own View > Show Markers works by colour, one click per colour, and the scripting API
can't reach it. So hiding takes the markers off and saves them; showing puts them back.

  ct_marker_visibility  {action, dir, ...}
    state                        → {project_uid, count, current, markers, timelines}
                                   markers / timelines = how much is saved as hidden for this project
    hide   {project_uid, index}  → {hidden, failed}              one timeline (1-based index)
    show   {project_uid, index}  → {shown, dropped, failed}      one timeline
    finish {project_uid}         → {gone}    after a full show: forget timelines no longer in the project

One timeline per call: a Resolve call takes ~30 ms, so a whole project in one command would hold up
everything else (electron/main.js loops, starting with the open timeline).

The save is one file per project, <dir>/<project uid>.json, on this machine. It is written BEFORE
any marker is deleted, so a crash part-way never loses one; a marker that is both saved and still on
the timeline is recognised and not doubled.

Each marker is saved with the footage under it (media id + source frame). On show it goes back on
that footage, so cuts made while the markers were hidden don't leave them in the wrong place. Footage
trimmed by up to EDGE_SECONDS → the nearest edge; cut out altogether → dropped and counted, as
Resolve itself does with markers inside a ripple delete.
"""

from __future__ import annotations

import json
import os
import re
from typing import Any, Dict, List, Optional, Tuple

TAGS = {"cut-through", "cut-through-check"}
# Build's review markers had no tag before 1.2.271: known by name (place_cuts.py), colour and a note.
OLD_NAMES = ("Retake replaced", "Repeat removed", "Word cut off", "Volume jump", "Clipped word", "Check")
COLORS = {"Red", "Yellow", "Purple"}
EDGE_SECONDS = 2.0
NUDGE = 12


def _safe(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


def _tag(m: Dict[str, Any]) -> str:
    return str(m.get("customData") or m.get("custom_data") or "")


def is_cut_through(m: Dict[str, Any]) -> bool:
    tag = _tag(m)
    if tag:
        return tag in TAGS
    if str(m.get("color") or "") not in COLORS or not str(m.get("note") or "").strip():
        return False
    name = str(m.get("name") or "")
    parts = name.split(" + ")
    # names were cut at 60 characters, so the last of several may be only a beginning
    return bool(name) and all(p in OLD_NAMES or (len(name) >= 60 and k == len(parts) - 1 and any(n.startswith(p) for n in OLD_NAMES))
                              for k, p in enumerate(parts))


class _Piece:
    """A timeline clip, each property read once and only when asked for."""

    def __init__(self, item: Any):
        self.item, self._c = item, {}

    def _get(self, key, fn):
        if key not in self._c:
            self._c[key] = _safe(fn)
        return self._c[key]

    @property
    def start(self): return int(self._get("a", self.item.GetStart) or 0)

    @property
    def end(self): return int(self._get("b", self.item.GetEnd) or 0)

    @property
    def media(self) -> Optional[str]:
        def read():
            mpi = self.item.GetMediaPoolItem()
            return str(_safe(mpi.GetUniqueId) or mpi.GetName()) if mpi else None
        return self._get("m", read)

    def span(self) -> Optional[Tuple[float, float]]:
        a, b = self._get("s", self.item.GetSourceStartFrame), self._get("e", self.item.GetSourceEndFrame)
        return (float(a), float(b)) if a is not None and b is not None and float(b) > float(a) else None

    def source_at(self, frame: int) -> Optional[float]:
        s = self.span()
        if not s or self.end <= self.start:
            return None
        return s[0] + (frame - self.start) * (s[1] - s[0]) / (self.end - self.start)

    def frame_of(self, src: float) -> Optional[int]:
        s = self.span()
        if not s or self.end <= self.start:
            return None
        return self.start + int(round((src - s[0]) * (self.end - self.start) / (s[1] - s[0])))


def _track(tl: Any, kind: str, index: int) -> List[_Piece]:
    return [_Piece(it) for it in (_safe(lambda: tl.GetItemListInTrack(kind, index)) or [])]


def _under(pieces: List[_Piece], frame: int) -> Optional[_Piece]:
    return next((p for p in pieces if p.start <= frame < p.end), None)


def anchor(tl: Any, frames: List[int]) -> Dict[int, Dict[str, Any]]:
    """{absolute frame: {kind, track, media, src}}: the picture under each marker, else the first
    audio track (a narration has no picture)."""
    out: Dict[int, Dict[str, Any]] = {}
    for kind in ("video", "audio"):
        left = [f for f in frames if f not in out]
        if not left:
            break
        pieces = _track(tl, kind, 1)
        for f in left:
            p = _under(pieces, f)
            src = p.source_at(f) if p and p.media else None
            if src is not None:
                out[f] = {"kind": kind, "track": 1, "media": p.media, "src": src}
    return out


def locate(pieces: List[_Piece], frame: int, a: Dict[str, Any], edge: float) -> Optional[int]:
    """Where the marker's footage is now (absolute frame); None = that footage was cut out."""
    here = _under(pieces, frame)
    if here and here.media == a["media"]:
        src = here.source_at(frame)
        if src is not None and abs(src - a["src"]) <= 1.5:
            return frame                                     # nothing moved here
    same = [p for p in pieces if p.media == a["media"] and p.span()]
    if not same:
        return frame                                         # another multicam altogether: keep the spot
    hits, near = [], []
    for p in same:
        s = p.span()
        if s[0] - 0.5 <= a["src"] <= s[1] + 0.5:
            hits.append(min(max(p.frame_of(a["src"]), p.start), p.end - 1))
        elif a["src"] < s[0]:
            near.append((s[0] - a["src"], p.start))
        else:
            near.append((a["src"] - s[1], p.end - 1))
    if hits:
        return min(hits, key=lambda f: abs(f - frame))
    gap, at = min(near)
    return at if gap <= edge else None


def _path(folder: str, uid: str) -> str:
    return os.path.join(folder, re.sub(r"[^A-Za-z0-9_-]", "_", uid) + ".json")


def _load(folder: str, uid: str) -> Dict[str, Any]:
    p = _path(folder, uid)
    if not os.path.isfile(p):
        return {"timelines": {}}
    with open(p, encoding="utf-8") as fh:                     # unreadable → an error, never "nothing hidden"
        return json.load(fh)


def _save(folder: str, uid: str, data: Dict[str, Any]) -> None:
    p = _path(folder, uid)
    if not data["timelines"]:
        if os.path.isfile(p):
            os.remove(p)
        return
    os.makedirs(folder, exist_ok=True)
    with open(p + ".tmp", "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(p + ".tmp", p)


def _key(m: Dict[str, Any]) -> Tuple:
    return (int(m["frame"]), m["name"], m["tag"], m["note"])


def _ours(tl: Any) -> Tuple[Dict[int, Dict[str, Any]], List[Dict[str, Any]]]:
    marks = tl.GetMarkers() or {}                             # an error here must stop us, not read as "none"
    ours = [{"frame": int(f), "color": str(m.get("color") or ""), "name": str(m.get("name") or ""),
             "note": str(m.get("note") or ""), "duration": max(1, int(float(m.get("duration") or 1))), "tag": _tag(m)}
            for f, m in marks.items() if isinstance(m, dict) and is_cut_through(m)]
    return {int(f): m for f, m in marks.items()}, sorted(ours, key=lambda m: m["frame"])


def hide(tl: Any, folder: str, uid: str) -> Dict[str, int]:
    _all, ours = _ours(tl)
    if not ours:
        return {"hidden": 0, "failed": 0}
    start = int(tl.GetStartFrame() or 0)
    anchors = anchor(tl, [start + m["frame"] for m in ours])
    for m in ours:
        m["anchor"] = anchors.get(start + m["frame"])
    data = _load(folder, uid)
    entry = data["timelines"].setdefault(str(tl.GetUniqueId()), {"name": "", "markers": []})
    entry["name"] = str(_safe(tl.GetName, "") or "")
    fresh = {_key(m) for m in ours}
    entry["markers"] = [m for m in entry["markers"] if _key(m) not in fresh] + ours
    _save(folder, uid, data)                                  # saved first, deleted after
    hidden = sum(bool(_safe(lambda: tl.DeleteMarkerAtFrame(m["frame"]))) for m in ours)
    return {"hidden": hidden, "failed": len(ours) - hidden}


def show(tl: Any, folder: str, uid: str) -> Dict[str, int]:
    data = _load(folder, uid)
    tl_uid = str(tl.GetUniqueId())
    entry = data["timelines"].get(tl_uid)
    if not entry:
        return {"shown": 0, "dropped": 0, "failed": 0}
    every, ours = _ours(tl)
    there = {_key(m) for m in ours}
    # Check ran again while its markers were hidden: the new ones replace the saved ones
    rerun = "cut-through-check" in {m["tag"] for m in ours if _key(m) not in {_key(x) for x in entry["markers"]}}
    start = int(tl.GetStartFrame() or 0)
    fps = float(_safe(lambda: tl.GetSetting("timelineFrameRate"), 0) or 0) or 24.0
    tracks: Dict[Tuple[str, int], List[_Piece]] = {}
    taken = set(every)
    shown = dropped = 0
    failed: List[Dict[str, Any]] = []
    for m in entry["markers"]:
        if _key(m) in there or (rerun and m["tag"] == "cut-through-check"):
            continue
        at: Optional[int] = start + m["frame"]
        a = m.get("anchor")
        if a:
            k = (a["kind"], int(a["track"]))
            if k not in tracks:
                tracks[k] = _track(tl, *k)
            at = locate(tracks[k], at, a, EDGE_SECONDS * fps)
        if at is None:
            dropped += 1
            continue
        for f in range(at - start, at - start + NUDGE + 1):
            if f in taken:                                    # one marker per frame: a comment may sit there now
                continue
            if _safe(lambda: tl.AddMarker(f, m["color"], m["name"], m["note"], m["duration"], m["tag"])):
                taken.add(f)
                shown += 1
                break
        else:
            failed.append(m)
    if failed:
        entry["markers"] = failed                             # kept, so Show can be tried again
    else:
        del data["timelines"][tl_uid]
    _save(folder, uid, data)
    return {"shown": shown, "dropped": dropped, "failed": len(failed)}


def handle_ct_marker_visibility(payload: Dict[str, Any], log_func=None) -> Dict[str, Any]:
    from .. import resolve_helper as rh

    project = rh.project
    if not project:
        raise RuntimeError("No project open in Resolve")
    folder = str(payload.get("dir") or "")
    if not folder:
        raise RuntimeError("dir is required")
    uid = str(_safe(project.GetUniqueId) or project.GetName())
    action = str(payload.get("action") or "")
    if action == "state":
        saved = _load(folder, uid)["timelines"]
        count = int(project.GetTimelineCount() or 0)
        out = {"project_uid": uid, "count": count, "current": None,
               "markers": sum(len(t["markers"]) for t in saved.values()), "timelines": len(saved)}
        if payload.get("find_current"):
            cur = _safe(lambda: project.GetCurrentTimeline().GetUniqueId())
            for i in range(1, count + 1):
                if cur and _safe(lambda: project.GetTimelineByIndex(i).GetUniqueId()) == cur:
                    out["current"] = i
                    break
        return out
    if payload.get("project_uid") != uid:
        raise RuntimeError("Another project was opened in Resolve")
    if action == "finish":
        data = _load(folder, uid)
        live = {str(project.GetTimelineByIndex(i).GetUniqueId()) for i in range(1, int(project.GetTimelineCount() or 0) + 1)}
        gone = [k for k in data["timelines"] if k not in live]
        for k in gone:
            del data["timelines"][k]
        _save(folder, uid, data)
        return {"gone": len(gone)}
    tl = project.GetTimelineByIndex(int(payload.get("index") or 0))
    if not tl:
        return {"hidden": 0, "shown": 0, "dropped": 0, "failed": 0}
    if action == "hide":
        out = hide(tl, folder, uid)
    elif action == "show":
        out = show(tl, folder, uid)
    else:
        raise RuntimeError(f"Unknown action {action!r}")
    if log_func and any(out.values()):
        log_func(f"[cut-through markers] {_safe(tl.GetName, '')}: " + ", ".join(f"{v} {k}" for k, v in out.items() if v))
    return out
