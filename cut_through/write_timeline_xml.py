#!/usr/bin/env python3
"""
Cut-through: write cut plans as one FCPXML timeline that picks multicam angles itself.

Instead of forcing each clip's angle in Resolve (SmartSwitch, ~5 frames/s), the plans are
written as FCPXML 1.14 the way Resolve exports a multicam edit:
  - picture: <mc-clip> pieces on the main spine with <mc-source srcEnable="video" angleID=…>
  - sound, as connected storylines hanging off the first picture piece:
      A1 lane: the multicam's own audio on the audio angle (the ATEM mix on Camera 1, or the
               angle Prep picked as the camera audio) — <mc-clip> pieces with
               <mc-source srcEnable="audio">, cut with the picture. Using the multicam's audio is
               what makes the imported copy link that angle's sound (plain clips came in red).
               Enabled only on a camera-audio day (plan audio.source = "camera").
      one lane per speaker for a mic recorded into the camera file: an audio <mc-clip>.
               A closed mic = a disabled clip; a quieter backchannel gets adjust-volume.
  - mic WAVs placed under an angle in the multicam are NOT in the file: they go to
    <out>_mics.json and import_into_resolve.py puts them on with AppendToTimeline after the import
    (Resolve places clips inside an imported multicam by timecode and the recorder's WAVs start at
    00:00:00:00, so they can't ride along in the copy's angles; and as ~3,800 plain clips in the
    import file they froze Resolve three times — ELEVATE_MC_4, 2026-11-16/17).
The <resources> (formats, assets, the multicam and its angle IDs) are copied from an FCPXML
that Resolve exported from the same project, so the multicam definition matches exactly.

Usage (any machine with Python 3; build_rough_cut.py calls main() directly):
    python3 write_timeline_xml.py <resolve_export.fcpxml> <out.fcpxml> [role="Camera N" ...] joined=NAME <plan.json[:name]> ...
Resolve's ImportTimelineFromFile only takes the FIRST timeline in a file, and every import
makes a new copy of the multicam. So every video is written back to back in ONE timeline named
NAME (one import, one copy) plus <out>_ranges.json; split_into_videos.py then cuts it into one
timeline per video inside Resolve.
The output names the client's media, so keep it out of git.
"""
import json
import math
import os
import re
import sys
import uuid
import xml.etree.ElementTree as ET
from fractions import Fraction
from urllib.parse import unquote
from xml.sax.saxutils import quoteattr


def _common():
    """common.py from this script's own folder, loaded fresh (see its docstring)."""
    import importlib.util
    spec = importlib.util.spec_from_file_location(
        "cut_through_common", os.path.join(os.path.dirname(os.path.abspath(__file__)), "common.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_c = _common()
attrs, secs, cam_no, frame_duration = _c.attrs, _c.secs, _c.cam_no, _c.frame_duration

FD = _c.DEFAULT_FD                     # frame duration; main() resets it from the multicam's own format


def t(frames) -> str:
    v = Fraction(frames) * FD
    return f"{v.numerator}/{v.denominator}s" if v else "0/1s"


def fmt_s(v: Fraction) -> str:
    return f"{v.numerator}/{v.denominator}s" if v else "0/1s"


def atem_out(media_xml: str, atem_angle: str = "Camera 1"):
    """The copy is rebuilt from this description on every import (2026-11-05):
      * angles are written in camera order (Camera 1, 2, 3, 4) so the copy's stack matches the
        original's (Resolve exports them in its own order, e.g. 3, 2, 4, 1);
      * the audio angle (the ATEM mix on Camera 1) is left as exported: the copy only links an
        angle's audio when the importing timeline USES the multicam's audio (mc-source
        srcEnable="audio"/"all"), so A1 is cut from the multicam's audio.
    Returns (media xml, [(angle offset s, duration s, media start s, asset ref, file name)]) —
    the audio angle's clips, so A1 is also cut where that angle's recordings start and end."""
    root = ET.fromstring(media_xml)
    mc = root.find("multicam")
    angs = sorted(mc.findall("mc-angle"), key=lambda a: cam_no(a.get("name")))
    for a in mc.findall("mc-angle"):
        mc.remove(a)
    for a in angs:
        mc.append(a)
    runs = []
    for ang in mc.findall("mc-angle"):
        if ang.get("name") != atem_angle:
            continue
        for el in list(ang):
            if el.tag != "asset-clip" or "offset" not in el.attrib:
                continue
            o, d, st = secs(el.get("offset")), secs(el.get("duration", "0s")), secs(el.get("start", "0s"))
            runs.append((o, d, st, el.get("ref"), el.get("name")))
    return ET.tostring(root, encoding="unicode"), runs


AUDIO_FILE_EXTS = {".wav", ".aif", ".aiff", ".mp3", ".m4a", ".flac", ".bwf"}


def angles_with_camera_sound(resources: str) -> dict:
    """Angle name → whether any of its clips plays a camera/ATEM file's own sound (mic WAVs don't
    count). Same rule as Prep: an <audio> piece, or an asset-clip that keeps its sound."""
    snd = {}
    for m in re.finditer(r"<asset ([^>]*)>\s*<media-rep [^>]*src=\"([^\"]+)\"", resources):
        a = dict(re.findall(r'(\w+)="([^"]*)"', m.group(1)))
        if a.get("hasAudio") == "1" and os.path.splitext(unquote(m.group(2)))[1].lower() not in AUDIO_FILE_EXTS:
            snd[a.get("id")] = True
    out = {}
    for block in re.findall(r"<media [^>]*>\s*<multicam .*?</media>", resources, re.S):
        for ang in ET.fromstring(block).iter("mc-angle"):
            out[ang.get("name")] = out.get(ang.get("name"), False) or any(
                el.get("ref") in snd and (el.tag == "audio" or
                                          (el.tag == "asset-clip" and el.get("srcEnable", "all") in ("all", "audio")))
                for el in ang.iter())
    return out


def check_audio_angle_linked(resources: str, audio_angle: str) -> None:
    """Another camera's audio moved onto the audio angle's track but still LINKED to its picture
    exports inside that camera's angle, so the copy puts it back on that camera's track and the
    audio angle comes out silent (Jordan, 2026-12-11: Camera 3's audio on A1, linked to V3).
    Stop with what to do instead of building a cut with the wrong sound."""
    sound = angles_with_camera_sound(resources)
    others = sorted((a for a, s in sound.items() if s and a != audio_angle), key=cam_no)
    if audio_angle in sound and not sound[audio_angle] and others:
        raise SystemExit(f"{audio_angle} has no audio of its own in the multicam ({', '.join(others)} {'does' if len(others) == 1 else 'do'}). "
                         f"Audio linked to another camera's picture goes back to that camera in the copy. "
                         f"Unlink audio and video in the multicam, then Build again.")


LAST_ATEM = None                       # the angle whose multicam audio is on A1 in the last build (for the import)
LAST_MIC_CLIPS = {}                    # mic WAV file name → how many clips of it the last build wrote (the import checks them all arrive)
LAST_MIC_UNCOVERED = 0                 # mic frames in the last build that no WAV take covers (left as gaps)
LAST_MIC_PIECES = []                   # mic WAV pieces for the import to append (also written to <out>_mics.json)
# headless (prepare_folder.py): the mixer's mic pieces from the day file, for a multicam the morning
# Build made from the cameras alone (no WAVs inside it). Build sets it; [] / None = read the multicam.
DAY_MICS = None
DAY_PUNCH = None                       # headless: {angle, of, zoom} — the solo close-up, Camera 1 punched in
DAY_A1 = None                          # headless: the angle carrying the stereo mix (the ATEM's sound on the slate angle)


VIDEO_EXTS = {".mp4", ".mov", ".mxf", ".m4v", ".avi", ".mts", ".m2ts", ".braw", ".crm", ".r3d", ".mkv"}


def promote_camera_sound(resources: str):
    """An audio-only asset of a camera/ATEM VIDEO file that no picture asset shares: the ATEM mix
    placed under ANOTHER file's picture (RB_MC_2, 2026-11-20: CAM 1 01.mp4's sound under the 4K MXF).
    Make it a full asset of that file (picture + sound, the format of a picture asset beside it), so
    camera_audio_refs sees camera audio and fold_camera_audio carries it inside the picture clips —
    left as a lone audio-only clip, Resolve imports an empty compound (silent A1), and taken as a
    mic WAV it would be stripped from the angle. Returns (resources, {asset id: {asset id}}) — the
    promoted ones in camera_audio_refs' shape (the file's own picture asset is itself)."""
    rows, promoted = [], {}
    for m in re.finditer(r"<asset ([^>]*)>\s*<media-rep [^>]*src=\"([^\"]+)\"", resources):
        rows.append((m.group(1), dict(re.findall(r'(\w+)="([^"]*)"', m.group(1))), m.group(2)))
    pic_src = {src: a for _, a, src in rows if a.get("hasVideo") == "1" and a.get("format")}
    for head, a, src in rows:
        ext = os.path.splitext(unquote(src))[1].lower()
        if a.get("hasVideo") == "1" or a.get("hasAudio") != "1" or ext not in VIDEO_EXTS or src in pic_src:
            continue
        folder = os.path.dirname(src)
        twin = next((p for s, p in pic_src.items() if os.path.dirname(s) == folder and
                     os.path.splitext(s)[1].lower() == ext), None) or \
            next((p for s, p in pic_src.items() if os.path.splitext(s)[1].lower() == ext), None)
        if not twin:
            continue
        resources = resources.replace(f"<asset {head}>", f'<asset {head} hasVideo="1" format="{twin["format"]}" videoSources="1">', 1)
        promoted[a.get("id")] = {a.get("id")}
        print(f"  camera sound without its picture: {a.get('name')} made a full asset (format of {twin.get('name')})")
    return resources, promoted


PUNCH_ZOOM, PUNCH_Y = 1.85, -400       # for a day file from before Prep saved "y" (its zoom was the old 1.9 default)
PUNCH_BEFORE = ("note", "conform-rate", "timeMap", "adjust-crop", "adjust-corners", "adjust-conform")


def add_punch_angle(resources: str, mc_name: str, punch: dict) -> str:
    """The solo close-up as its own multicam angle: Camera 1's clips again, zoomed in and moved down (Jordan
    reframes it per person), so the imported copy of the multicam carries it (Jordan 2026-12-14: angle 2 = the
    A cam's 4K punched in). Nothing changes when the multicam already has the angle (Round 2's export)."""
    if not punch:
        return resources
    m = re.search(r'(<media [^>]*name=%s[^>]*>\s*<multicam [^>]*>)(.*?)(</multicam>)' % re.escape(quoteattr(mc_name)), resources, re.S)
    if not m:
        return resources
    body = m.group(2)
    names = re.findall(r'<mc-angle [^>]*name="([^"]+)"', body)
    if punch["angle"] in names:
        return resources
    src = re.search(r'<mc-angle [^>]*name=%s[^>]*>.*?</mc-angle>' % re.escape(quoteattr(punch["of"])), body, re.S)
    if not src:
        raise SystemExit(f"the multicam has no {punch['of']} angle to punch into")
    angle = ET.fromstring(src.group(0))
    angle.set("name", punch["angle"])
    angle.set("angleID", uuid.uuid4().hex)
    zoom, y = (punch.get("zoom") or PUNCH_ZOOM, punch["y"]) if punch.get("y") is not None else (PUNCH_ZOOM, PUNCH_Y)
    z = f"{float(zoom):g}"
    # FCPXML position is a percentage of the frame height: Resolve writes Y -362 as -33.5185
    pos = f"0 {float(y) / 1080 * 100:.4f}"
    for el in list(angle):
        if el.tag not in ("asset-clip", "clip", "ref-clip", "video") or el.get("srcEnable") == "audio":
            continue
        tr = el.find("adjust-transform")
        if tr is None:
            tr = ET.Element("adjust-transform")
            at = 0
            for k, ch in enumerate(list(el)):
                if ch.tag in PUNCH_BEFORE:
                    at = k + 1
            el.insert(at, tr)
        tr.set("scale", f"{z} {z}")
        tr.set("position", pos)
    new = ET.tostring(angle, encoding="unicode")
    num = lambda n: int(re.sub(r"\D", "", n) or 0)
    after = next((a for a in re.finditer(r'<mc-angle [^>]*name="([^"]+)"', body) if num(a.group(1)) > num(punch["angle"])), None)
    body = body[:after.start()] + new + body[after.start():] if after else body + new
    print(f"  {punch['angle']}: {punch['of']} punched in {z}×, Y {float(y):g} (the solo close-up; reframe it in the multicam)")
    return resources[:m.start(2)] + body + resources[m.end(2):]


def camera_audio_refs(resources: str) -> dict:
    """Audio-only assets that are a CAMERA file's own sound (same file as a picture asset) →
    the ids of every picture asset of that file. Resolve exports an angle that way when the
    camera's audio sits on its own track under the picture (Bill Smith mc_1, 2026-11-05) — camera
    audio, not a mic WAV. One file can be the picture of two angles (the punch-in cut from the 4K
    wide: Elevate CAM 1 = Camera 1 and Camera 2, 2026-11-06), so it's a set, matched per angle."""
    pics, auds = {}, {}
    for m in re.finditer(r"<asset ([^>]*)>\s*<media-rep [^>]*src=\"([^\"]+)\"", resources):
        a = dict(re.findall(r'(\w+)="([^"]*)"', m.group(1)))
        if a.get("hasVideo") == "1":
            pics.setdefault(m.group(2), set()).add(a.get("id"))
        elif a.get("hasAudio") == "1":
            auds[a.get("id")] = m.group(2)
    return {ref: pics[src] for ref, src in auds.items() if src in pics}


def fold_camera_audio(media_xml: str, cam_refs: dict):
    """Put a camera's own audio back INSIDE the picture clips (<video><audio lane="-1" …/></video>,
    the layout Resolve exports when the audio isn't on its own track). Imported as a separate clip
    of an audio-only asset, Resolve made an EMPTY compound clip of it and the copy's A1 was silent
    (Bill Smith mc_1, 2026-11-05, twice; Elevate ELEVATE_MC_3, 2026-11-10).
    The sound doesn't have to line up with its picture: Elevate's sat 4 frames later than the
    picture (a sync nudge), and the 4K MXF covered most of CAM 1 01's picture. So each sound piece
    is cut at the picture clips it overlaps and each part rides inside that picture clip at the
    same place and source time (still pointing at the sound's own file). Sound over a gap in the
    picture (the slide's last few frames past a recording's end) is dropped. Returns (media xml,
    set of audio asset ids no longer used)."""
    if not cam_refs:
        return media_xml, set()
    root = ET.fromstring(media_xml)
    used_by_unfolded, touched = set(), set()
    for ang in root.iter("mc-angle"):
        run, end, items = 0, Fraction(0), []           # (run no., element), like split_off_angle_tracks
        for el in list(ang):
            if "offset" not in el.attrib:
                continue
            o = secs(el.get("offset"))
            if o < end:
                run += 1
            end = o + secs(el.get("duration", "0s"))
            items.append((run, el))
        pics = [el for _, el in items if el.find("video") is not None]
        angle_pic_refs = {p.find("video").get("ref") for p in pics}
        for k, (rn, el) in enumerate(items):
            aud = next((x for x in el.iter("audio") if x.get("ref") in cam_refs), None)
            if aud is None or el.find("video") is not None:
                continue
            refs = cam_refs[aud.get("ref")]
            file_ref = next(iter(sorted(refs & angle_pic_refs) or sorted(refs)))   # picture asset of the SAME file
            a0 = secs(el.get("offset"))
            a1 = a0 + secs(el.get("duration"))
            src0 = secs(aud.get("start")) + (secs(el.get("start", "0s")) - secs(aud.get("offset", aud.get("start"))))
            parts = 0
            for p in pics:
                p0 = secs(p.get("offset"))
                p1 = p0 + secs(p.get("duration"))
                lo, hi = max(a0, p0), min(a1, p1)
                if hi - lo < FD:                        # under a frame of overlap: nothing to carry
                    continue
                lo = p0 if abs(lo - p0) < FD else lo    # within a frame of the picture's edges = the edges
                hi = p1 if abs(hi - p1) < FD else hi
                vid = p.find("video")
                local = secs(vid.get("offset")) + (lo - p0)   # the picture clip's own time at `lo`
                src = src0 + (lo - a0)
                if vid.get("ref") in refs:              # same file as this picture: within a frame of the
                    pic_src = secs(vid.get("start")) + (lo - p0)   # picture's own time = that time (sample-
                    src = pic_src if abs(src - pic_src) < FD else src  # rounded audio times otherwise)
                ET.SubElement(vid, "audio", {"lane": "-1", "srcCh": aud.get("srcCh") or "1",
                                             "offset": fmt_s(local), "start": fmt_s(src),
                                             "duration": fmt_s(hi - lo), "ref": file_ref})
                parts += 1
            if not parts:
                used_by_unfolded.add(aud.get("ref"))
                continue
            # the sound's own run (a gap up to it, then the clip) goes; the picture's run stays
            if rn and k > 0 and items[k - 1][0] == rn and items[k - 1][1].tag == "gap":
                ang.remove(items[k - 1][1])
            ang.remove(el)
            if aud.get("ref") not in refs:            # a promoted asset (promote_camera_sound) is its own picture: keep it
                touched.add(aud.get("ref"))
    return ET.tostring(root, encoding="unicode"), touched - used_by_unfolded


def split_off_angle_tracks(media_xml: str, keep_refs: set = frozenset()):
    """Resolve exports an angle's extra tracks (the mic WAV Jordan placed under a camera) as a
    second run in the same list, restarting at offset 0. On import Resolve places those clips by
    TIMECODE, and the recorder's WAVs start at 00:00:00:00, so they land hours before the video
    (stamping timecode instead knocks them offline in the original multicam — 2026-11-05).
    So: take them out of the copy's angles and return where each sat, to cut the mics as plain
    WAV clips. A recorder that makes a new file per take puts SEVERAL WAVs (often all with the same
    name, e.g. 28 × 05MIC5.WAV in CQ-MT030…057) under one angle, so keep every one of them, not just
    the first (ELEVATE_MC_4, 2026-11-13: every mic clip pointed at the first take's file and Resolve
    dropped all but B1's). Returns (media xml,
    {angle: [(asset ref, file name, angle offset s, in-point s, duration s), …] by offset})."""
    root = ET.fromstring(media_xml)
    wavs = {}
    for ang in root.iter("mc-angle"):
        run, end = 0, Fraction(0)
        for el in list(ang):
            if "offset" not in el.attrib:
                continue
            o = secs(el.get("offset"))
            if o < end:
                run += 1
            end = o + secs(el.get("duration", "0s"))
            if run:
                refs = {x.get("ref") for x in el.iter() if x.get("ref")}
                if refs & set(keep_refs):
                    continue                           # the camera's own audio: keep it in the angle
                ang.remove(el)
                if el.tag == "asset-clip":
                    wavs.setdefault(ang.get("name"), []).append(
                        (el.get("ref"), el.get("name"), o, secs(el.get("start", "0s")), secs(el.get("duration", "0s"))))
    for takes in wavs.values():
        takes.sort(key=lambda w: w[2])
    return ET.tostring(root, encoding="unicode"), wavs


def wav_pieces(takes: list, s: int, e: int, fd: Fraction) -> list:
    """Multicam frames [s, e) → [(s, e, take)] for the parts some take covers (a frame counts when
    the take covers all of it). Frames no take covers (the recorder wasn't rolling) are left out:
    they become a gap on the mic lane."""
    out = []
    for w in takes:
        a = max(s, math.ceil(w[2] / fd))
        b = min(e, math.floor((w[2] + w[4]) / fd))
        if a < b:
            out.append((a, b, w))
    out.sort(key=lambda x: x[0])
    clean, end = [], s
    for a, b, w in out:                                     # overlapping takes: the earlier one wins
        a = max(a, end)
        if a < b:
            clean.append((a, b, w))
            end = b
    return clean


def load_review(plan: dict) -> list:
    """The review markers place_cuts.py left beside the transcript (they quote client words, so
    they never sit in the plan). Missing file = no markers."""
    p = plan.get("review_file")
    if not p:
        return []
    for cand in (p, os.path.join(os.path.expanduser("~/Desktop"), os.path.basename(p.replace("\\", "/")))):
        if os.path.isfile(cand):
            return json.load(open(cand, encoding="utf-8")).get("markers") or []
    return []


def main(argv=None) -> list:
    """Returns the video ranges (also written to <out>_ranges.json)."""
    global FD
    args = sys.argv[1:] if argv is None else list(argv)
    src, out_path = args[0], args[1]
    opts = dict(a.split("=", 1) for a in args[2:] if "=" in a and not a.endswith(".json") and ".json:" not in a)
    plan_args = [a for a in args[2:] if a.endswith(".json") or ".json:" in a]
    joined = opts.pop("joined", "")                         # every video goes into one timeline, named this
    if not joined:
        raise SystemExit("joined=NAME is required (every video goes into one timeline)")
    mic_angle = opts                                        # role → the angle carrying that person's mic
    xml = open(src, encoding="utf-8").read()
    jobs = []                                               # (timeline name, plan)
    for a in plan_args:
        path, _, name = a.partition(".json:")
        path = path if path.endswith(".json") else path + ".json"
        plan = json.load(open(path, encoding="utf-8"))
        plan["markers"] = load_review(plan)
        jobs.append((name or f"{plan.get('label', 'cut')} rough cut", plan))
    FD = frame_duration(xml, {p["multicam"] for _, p in jobs})
    resources = re.search(r"<resources>.*?</resources>", xml, re.S).group(0)
    angle_wavs = {}
    resources, promoted = promote_camera_sound(resources)
    cam_refs = {**camera_audio_refs(resources), **promoted}
    if cam_refs:
        for block in re.findall(r"<media [^>]*>\s*<multicam .*?</media>", resources, re.S):
            fixed, folded = fold_camera_audio(block, cam_refs)
            resources = resources.replace(block, fixed)
            for ref in folded:                             # the audio-only asset isn't used any more
                resources = re.sub(r'\s*<asset [^>]*id="%s"[^>]*>.*?</asset>' % re.escape(ref), "", resources, flags=re.S)
            if folded:
                print(f"  camera audio on its own track under the picture: folded back into the picture clip "
                      f"({len(folded)} file(s))")
    for block in re.findall(r"<media [^>]*>\s*<multicam .*?</media>", resources, re.S):
        fixed, found = split_off_angle_tracks(block, keep_refs=set(cam_refs))
        if found:
            resources = resources.replace(block, fixed)
            angle_wavs.update(found)
            print("  audio files placed in the multicam (cut as plain clips): " +
                  ", ".join(f"{ws[0][1]} under {a} at +{float(ws[0][2]):.3f}s"
                            + (f" (+{len(ws) - 1} more take(s))" if len(ws) > 1 else "")
                            for a, ws in sorted(angle_wavs.items())))
    atem_runs = []
    global LAST_ATEM, LAST_MIC_CLIPS, LAST_MIC_UNCOVERED, LAST_MIC_PIECES
    LAST_ATEM = None
    LAST_MIC_CLIPS, LAST_MIC_UNCOVERED, LAST_MIC_PIECES = {}, 0, []
    # the mic WAV assets: their file paths (for the import to find the media pool clip) and own
    # start (an asset-clip's start counts from it). They leave the file's resources (below).
    from urllib.parse import unquote
    wav_assets = {}
    take_refs = {w[0] for ws in angle_wavs.values() for w in ws}
    for m in re.finditer(r"<asset ([^>]*)>\s*<media-rep [^>]*src=\"([^\"]+)\"", resources):
        a = attrs(m.group(1))
        if a.get("id") in take_refs:
            wav_assets[a["id"]] = (unquote(m.group(2)).replace("file://localhost/", "").replace("file://", ""),
                                   secs(a.get("start", "0s")))
    if not angle_wavs and DAY_MICS:
        # headless: each mic piece is a "take" at its place in the multicam (o) and in its file (in-point);
        # a mixer file cut at a skip is several pieces of one file. Snapped to the sample (48 kHz).
        def q(v):
            return Fraction(round(float(v) * 48000), 48000)
        for i, m in enumerate(DAY_MICS):
            ref = f"ctday{i}"
            o = q(m["from_sec"])
            angle_wavs.setdefault(m["angle"], []).append((ref, m["name"], o, o - q(m["file_zero_sec"]),
                                                          q(m["to_sec"]) - o))
            wav_assets[ref] = (m["path"], Fraction(0))
        for takes in angle_wavs.values():
            takes.sort(key=lambda w: w[2])
        print(f"  mic pieces from the day file (headless): {len(DAY_MICS)} under {sorted(angle_wavs)}")
    # which angle's own audio goes on A1: the ATEM mix on Camera 1, or — on a day with no mic WAVs —
    # the angle Prep picked as the audio (plan audio.angle; angles may be named "Angle 1", not "Camera 1")
    angle_names = re.findall(r'<mc-angle [^>]*name="([^"]+)"', resources)
    cam_audio = [(p.get("audio") or {}) for _, p in jobs if (p.get("audio") or {}).get("source") == "camera"]
    atem_angle = (cam_audio[0].get("angle") if cam_audio else None) or DAY_A1 or "Camera 1"
    if cam_audio and atem_angle not in angle_names:
        raise SystemExit(f"the plan's audio is {atem_angle!r}'s camera audio, but the multicam's angles are "
                         f"{angle_names} — the cut would be silent (rerun Prep, then Plan)")
    if atem_angle in angle_names:
        check_audio_angle_linked(resources, atem_angle)
    for block in re.findall(r"<media [^>]*>\s*<multicam .*?</media>", resources, re.S):
        fixed, runs = atem_out(block, atem_angle=atem_angle)
        resources = resources.replace(block, fixed)
        atem_runs += runs
    # A1 reads the audio from the multicam itself, so it doesn't need the angle's clips to be
    # plain asset-clips (an export can wrap them in <clip>) — only the angle has to exist
    if atem_angle in angle_names:
        LAST_ATEM = atem_angle
        print(f"  {atem_angle} audio on A1 from the multicam (keeps it linked in the copy); angles in camera order")
    elif cam_audio:
        raise SystemExit(f"no audio found on {atem_angle!r} — the cut would be silent")
    # the solo close-up (headless): Camera 1 punched in, added to the multicam before its angle IDs are read
    for mc in {p["multicam"] for _, p in jobs}:
        resources = add_punch_angle(resources, mc, DAY_PUNCH)
    # the multicam: its resource id, start timecode and angle IDs by name
    want = {p["multicam"] for _, p in jobs}
    media = next(((attrs(m.group(1)), attrs(m.group(2)))
                  for m in re.finditer(r"<media ([^>]*)>\s*<multicam ([^>]*)>", resources)
                  if attrs(m.group(1)).get("name") in want), None)
    if not media or len(want) != 1:
        raise SystemExit(f"multicam {sorted(want)} not found in {src}")
    mc_name, mc_id = media[0]["name"], media[0]["id"]
    num, den = media[1]["tcStart"].rstrip("s").split("/")
    mc_tc = Fraction(int(num), int(den)) / FD               # multicam start, in frames
    angles = {a["name"]: a["angleID"] for a in map(attrs, re.findall(r"<mc-angle ([^>]*)>", resources))}
    fmt = re.search(r'<sequence [^>]*format="(r\d+)"', xml).group(1)
    seq_tc = 3600 * round(1 / FD)                           # 01:00:00:00 in the multicam's timebase (NDF)
    src_t = lambda f: t(mc_tc + f)                          # multicam-relative frame → source time

    def spine(plan: dict, base: int):
        """Picture clips (record offset `base`) with the mics hanging off the first one."""
        global LAST_MIC_UNCOVERED
        first_track = 2 if LAST_ATEM else 1                 # import: A1 = the multicam's audio, then one track per person
        pieces = plan["video"]
        offs, rec = [], 0
        for p in pieces:
            offs.append(rec)
            rec += p["out"] - p["in"]
        # each speaker's mic runs under the whole cut, split where the source jumps (a removal)
        # and where the mic opens/closes; closed = a disabled clip (Jordan's enable/disable gating)
        lanes = []
        for role in plan["mics"]:
            # an open is [from, to] or [from, to, gain dB] (a backchannel opened quieter)
            opens = sorted((o[0], o[1], o[2] if len(o) > 2 else None) for o in plan["mics"][role])
            clips = []                                      # [src in, src out, record offset, enabled, gain dB]
            for p, off in zip(pieces, offs):
                marks = sorted({p["in"], p["out"], *(x for a, b, _ in opens for x in (a, b) if p["in"] < x < p["out"])})
                for lo, hi in zip(marks, marks[1:]):
                    hit = next((o for o in opens if o[0] <= lo and hi <= o[1]), None)
                    on, gain = hit is not None, hit[2] if hit else None
                    r0 = off + (lo - p["in"])
                    last = clips[-1] if clips else None
                    if last and last[1] == lo and last[2] + (last[1] - last[0]) == r0 and last[3] == on and last[4] == gain:
                        last[1] = hi                        # angle-only switch: no audio cut
                    else:
                        clips.append([lo, hi, r0, on, gain])
            lanes.append((role, clips))
        if LAST_ATEM:                                       # A1: the multicam's audio angle, cut with the picture
            clips = []
            for p, off in zip(pieces, offs):
                marks = sorted({p["in"], p["out"], *(x for o, d, *_ in atem_runs
                                                     for x in (round(o / FD), round((o + d) / FD))
                                                     if p["in"] < x < p["out"])})
                for lo, hi in zip(marks, marks[1:]):
                    r0 = off + (lo - p["in"])
                    last = clips[-1] if clips else None
                    if last and last[1] == lo and last[2] + (last[1] - last[0]) == r0:
                        last[1] = hi
                    else:
                        # a day with no mic WAVs (plan audio = camera): the mix IS the audio → on
                        clips.append([lo, hi, r0, (plan.get("audio") or {}).get("source") == "camera", None])
            lanes.insert(0, ("ATEM", clips))
        first, lines = pieces[0], []
        for k, (p, off) in enumerate(zip(pieces, offs)):
            lines.append(f'                        <mc-clip ref="{mc_id}" name={quoteattr(mc_name)} '
                         f'duration="{t(p["out"] - p["in"])}" offset="{t(seq_tc + base + off)}" start="{src_t(p["in"])}">')
            lines.append(f'                            <mc-source srcEnable="video" angleID="{angles[p["angle"]]}"/>')
            if k == 0:                                      # every mic hangs off the first clip
                lane = 0
                for role, clips in lanes:
                    angle = mic_angle.get(role)
                    takes = angle_wavs.get(angle) if role != "ATEM" else None
                    if takes:                                # Jordan's mic WAV(s) under that angle, one per take:
                        track = first_track + list(plan["mics"]).index(role)     # appended after the import
                        for s, e, r0, on, gain in clips:     # multicam frames → the take that covers them
                            got = wav_pieces(takes, s, e, FD)
                            LAST_MIC_UNCOVERED += (e - s) - sum(b - a for a, b, _ in got)
                            for a, b, (ref, fname, o, inp, _d) in got:
                                path, a_start = wav_assets[ref]
                                LAST_MIC_PIECES.append({
                                    "role": role, "track": track, "file": fname, "path": path,
                                    "rec": base + r0 + (a - s),            # record frame from the timeline start
                                    "in": round((inp + Fraction(a) * FD - o - a_start) / FD),   # frames into the WAV
                                    "len": b - a, "on": bool(on), "gain": gain})
                                LAST_MIC_CLIPS[fname] = LAST_MIC_CLIPS.get(fname, 0) + 1
                        continue
                    lane += 1
                    if role == "ATEM":
                        lines.append(f'                            <spine lane="{-lane}" offset="{src_t(first["in"])}">')
                        pos = 0
                        for s_, e_, r0, on, _g in clips:
                            if r0 > pos:
                                lines.append(f'                                <gap name="Gap" duration="{t(r0 - pos)}" '
                                             f'offset="{t(pos)}" start="3600/1s"/>')
                            lines.append(f'                                <mc-clip ref="{mc_id}" name={quoteattr(mc_name)} '
                                         f'duration="{t(e_ - s_)}" offset="{t(r0)}" start="{src_t(s_)}" enabled="{int(on)}">')
                            lines.append(f'                                    <mc-source srcEnable="audio" angleID="{angles[atem_angle]}"/>')
                            lines.append("                                </mc-clip>")
                            pos = r0 + (e_ - s_)
                        lines.append("                            </spine>")
                        continue
                    if not angle:
                        raise SystemExit(f"no audio angle given for {role!r} (add {role}=\"Camera N\")")
                    lines.append(f'                            <spine lane="{-lane}" offset="{src_t(first["in"])}">')
                    pos = 0
                    for s, e, r0, on, gain in clips:
                        vol = (f'                                    <adjust-volume amount="{gain:+.1f}dB"/>'
                               if gain is not None else None)
                        if r0 > pos:
                            lines.append(f'                                <gap name="Gap" duration="{t(r0 - pos)}" '
                                         f'offset="{t(pos)}" start="3600/1s"/>')
                        # mic recorded into the camera file
                        lines.append(f'                                <mc-clip ref="{mc_id}" name={quoteattr(mc_name)} '
                                     f'duration="{t(e - s)}" offset="{t(r0)}" start="{src_t(s)}" enabled="{int(on)}">')
                        if vol:
                            lines.append(vol)
                        lines.append(f'                                    <mc-source srcEnable="audio" angleID="{angles[angle]}"/>')
                        lines.append("                                </mc-clip>")
                        pos = r0 + (e - s)
                    lines.append("                            </spine>")
            lines.append("                        </mc-clip>")
        summary = ", ".join(f"{role} {len(c)} audio clip(s) ({sum(1 for x in c if x[3])} open)" for role, c in lanes)

        def rec_of(f):                                      # multicam frame → record frame in this video
            for p, off in zip(pieces, offs):
                if p["in"] <= f < p["out"]:
                    return off + f - p["in"]
                if p["in"] > f:
                    return off                               # inside a removal: the splice
            return max(0, rec - 1)
        extras = {
            "markers": [{**m, "frame": rec_of(m["frame"])} for m in plan.get("markers") or []],
            # quieter backchannels: the split step crossfades both ends (2 fr) of these record ranges
            "ducks": [[x[2], x[2] + x[1] - x[0], x[4]] for _, c in lanes for x in c if x[3] and x[4] is not None]
        }
        return lines, rec, f"{len(pieces)} picture clip(s), {summary}", extras

    def project(name: str, body: list, total: int) -> list:
        return [f"            <project name={quoteattr(name)}>",
                f'                <sequence tcFormat="NDF" tcStart="{t(seq_tc)}" duration="{t(total)}" format="{fmt}">',
                "                    <spine>", *body, "                    </spine>",
                "                </sequence>", "            </project>"]

    # Always 1.14: Resolve 21's scripted export is 1.10, and importing a 1.10 file rebuilt the
    # multicam wrong (original nested on angle 1, other angles offline, no mic WAVs — 2026-11-05),
    # while the same description labelled 1.14 imports correctly.
    out = ['<?xml version="1.0" encoding="UTF-8"?>', "<!DOCTYPE fcpxml>", '<fcpxml version="1.14">',
           "    " + resources, "    <library>", '        <event name="Cut-through">']
    # every video back to back in ONE timeline (one import = one multicam copy); the
    # ranges file tells split_into_videos.py where each video starts and ends
    body, ranges, base = [], [], 0
    for name, plan in jobs:
        lines, total, summary, extras = spine(plan, base)
        body += lines
        ranges.append({"name": name, "start": base, "end": base + total, **extras})
        print(f"  {name}: frames {base}-{base + total}, {summary}, {float(total * FD) / 60:.1f} min")
        base += total
    if LAST_MIC_CLIPS or LAST_MIC_UNCOVERED:
        print("  audio clips written: " + ", ".join(f"{n} {c}" for n, c in sorted(LAST_MIC_CLIPS.items()))
              + (f"; ⚠ {LAST_MIC_UNCOVERED} mic frame(s) no WAV take covers (left silent)" if LAST_MIC_UNCOVERED else ""))
    # the mic WAVs aren't in the file any more: drop their assets so the import doesn't look for them
    for ref in wav_assets:
        if re.search(r'\bref="%s"' % re.escape(ref), "\n".join(body) + resources):
            continue
        resources = re.sub(r'\s*<asset [^>]*id="%s"[^>]*>.*?</asset>' % re.escape(ref), "", resources, flags=re.S)
    out[3] = "    " + resources
    mpath = out_path.rsplit(".", 1)[0] + "_mics.json"
    json.dump({"timeline": joined, "pieces": LAST_MIC_PIECES}, open(mpath, "w", encoding="utf-8"), indent=0)
    if LAST_MIC_PIECES:
        print(f"{mpath}: {len(LAST_MIC_PIECES)} audio piece(s) for the import to append")
    out += project(joined, body, base)
    rpath = out_path.rsplit(".", 1)[0] + "_ranges.json"
    json.dump({"timeline": joined, "videos": ranges}, open(rpath, "w", encoding="utf-8"), indent=1)
    print(f"{rpath}: {len(ranges)} range(s)")
    out += ["        </event>", "    </library>", "</fcpxml>", ""]
    open(out_path, "w", encoding="utf-8").write("\n".join(out))
    print(f"{out_path}: 1 timeline(s)")
    return ranges


if __name__ == "__main__":
    main()
