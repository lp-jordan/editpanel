#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through Sync only, Build's part (headless_media.py calls it; nothing here runs by itself):
  mics_in_multicam()  did Resolve put every timecoded mic copy (stamp_mics.py) inside the multicam, each track
                      on an angle of its own, at its own time? Read from the multicam's export.
  starter_timeline()  <multicam>_SYNC in SEQUENCES: the whole multicam, with every mixer track on an audio
                      track of its own under it, named. The multicam's own sound is muted when there are mics
                      (the same voices twice echo). An existing timeline is never touched: the next is _SYNC_2.
"""
import os
import re
import xml.etree.ElementTree as ET
from fractions import Fraction
from typing import Any, Dict, List
from urllib.parse import unquote


def _safe(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


def _s(v) -> Fraction:
    return Fraction(str(v or "0s").rstrip("s"))


def _file(url: str) -> str:
    return re.split(r"[\\/]", unquote(url or ""))[-1].lower()


def by_track(day: dict) -> Dict[int, List[dict]]:
    out: Dict[int, List[dict]] = {}
    for m in sorted(day["mics"], key=lambda m: (m["mixer_channel"], m["from_sec"])):
        out.setdefault(m["mixer_channel"], []).append(m)
    return out


def mics_in_multicam(xml: str, mc_name: str, day: dict) -> dict:
    """{problems: [] when every mic is in and in place, angles: {track: the angle it's on}}"""
    root = ET.fromstring(re.search(r"<resources>.*?</resources>", xml, re.S).group(0))
    files = {}
    for a in root.iter("asset"):
        rep = a.find("media-rep")
        files[a.get("id")] = _file((rep.get("src") if rep is not None else None) or a.get("src") or a.get("name"))
    media = next((m for m in root.iter("media") if m.get("name") == mc_name and m.find("multicam") is not None), None)
    if media is None:
        return {"problems": [f"no multicam {mc_name!r} in the export"], "angles": {}}
    found: Dict[str, List[tuple]] = {}                       # file → [(angle, where it starts, seconds)]
    holds: Dict[str, set] = {}                               # angle → the files on it

    def visit(el, angle, pos0, start0):
        for ch in el:
            if "offset" not in ch.attrib:
                continue
            pos = pos0 + _s(ch.get("offset")) - start0
            f = files.get(ch.get("ref"))
            if f:
                holds.setdefault(angle, set()).add(f)
                if (angle, pos) not in found.setdefault(f, []):
                    found[f].append((angle, pos))
            visit(ch, angle, pos, _s(ch.get("start")))

    for ang in media.find("multicam").findall("mc-angle"):
        visit(ang, ang.get("name"), Fraction(0), Fraction(0))

    frame = day["frame_sec"][0] / day["frame_sec"][1]
    problems, angles = [], {}
    for ch, clips in by_track(day).items():
        on = set()
        for m in clips:
            at = found.get(_file(m["path"]))
            if not at:
                problems.append(f"{m['name']} isn't in it")
                continue
            off = min(abs(float(p) - m["from_sec"]) for _, p in at) / frame
            if off > 0.6:
                problems.append(f"{m['name']} is {off:.0f} frame(s) off")
            on |= {a for a, _ in at}
        if len(on) > 1:
            problems.append(f"Mic {ch} is spread over {len(on)} angles")
        elif on:
            angle = on.pop()
            if holds[angle] - {_file(m["path"]) for m in clips}:
                problems.append(f"Mic {ch} shares {angle} with something else")
            angles[ch] = angle
    return {"problems": problems, "angles": angles}


def starter_timeline(project: Any, mp: Any, mc: Any, day: dict, seq_bin: Any, mic_items: Dict[str, Any], say) -> str:
    """mic_items: a mic copy's path (as in the day file) → its media pool clip. → the timeline's name"""
    taken = {_safe(lambda: project.GetTimelineByIndex(i).GetName())
             for i in range(1, int(_safe(lambda: project.GetTimelineCount(), 0) or 0) + 1)}
    base = name = f"{day['multicam']}_SYNC"
    k = 2
    while name in taken:
        name, k = f"{base}_{k}", k + 1
    mp.SetCurrentFolder(seq_bin)
    tl = mp.CreateTimelineFromClips(name, [mc])
    if not tl:
        raise RuntimeError(f"Resolve didn't make the timeline {name}")
    project.SetCurrentTimeline(tl)
    fps = 1 / (day["frame_sec"][0] / day["frame_sec"][1])
    rate = _safe(lambda: float(str(tl.GetSetting("timelineFrameRate")).split()[0]))
    if rate and abs(rate - fps) > 0.01:
        _safe(lambda: mp.DeleteTimelines([tl]))
        raise RuntimeError(f"The project makes {rate:g} fps timelines and the footage is {fps:.3f}: set the project's timeline "
                           "frame rate (Project Settings), then Build again")
    _safe(lambda: tl.SetStartTimecode(day["start_tc"]))
    tracks = by_track(day)
    if tracks:
        own = int(_safe(lambda: tl.GetTrackCount("audio"), 0) or 0)
        for t in range(1, own + 1):
            _safe(lambda: tl.SetTrackName("audio", t, "Camera sound"))
            _safe(lambda: tl.SetTrackEnable("audio", t, False))
        t0 = int(tl.GetStartFrame())
        missing = []
        for n, (ch, clips) in enumerate(tracks.items(), own + 1):
            if not _safe(lambda: tl.AddTrack("audio", "mono"), False):
                raise RuntimeError(f"Couldn't add an audio track for Mic {ch}")
            _safe(lambda: tl.SetTrackName("audio", n, f"Mic {ch}"))
            for m in clips:
                at = t0 + int(round(m["from_sec"] * fps))
                length = int(round((m["to_sec"] - m["from_sec"]) * fps))
                got = _safe(lambda: mp.AppendToTimeline([{"mediaPoolItem": mic_items[m["path"]], "startFrame": 0, "endFrame": length,
                                                         "mediaType": 2, "trackIndex": n, "recordFrame": at}]), []) or []
                item = got[0] if isinstance(got, list) and got else None
                if not item:
                    missing.append(m["name"])
                elif abs(int(_safe(lambda: item.GetStart(), at)) - at) > 0:
                    missing.append(f"{m['name']} (landed {int(item.GetStart()) - at:+d} frames off)")
                elif abs(int(_safe(lambda: item.GetDuration(), length)) - length) > 1 or int(_safe(lambda: item.GetLeftOffset(), 0) or 0):
                    missing.append(f"{m['name']} (not its whole length)")
        if missing:
            raise RuntimeError(f"{name}: {len(missing)} mic clip(s) not placed: {', '.join(missing[:3])}")
    say(f"4. Timeline {name}: the whole multicam" + (f", {', '.join(f'Mic {c}' for c in tracks)} on their own tracks; camera sound muted" if tracks else ""))
    return name
