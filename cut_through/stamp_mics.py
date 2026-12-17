#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through Sync only: copies of the mixer's mic files that carry the real timecode.

The mixer records the TC-1's timecode as sound on its own track, so every mic WAV still says it starts at
00:00:00:00 and Resolve can't place it. prepare_folder.py reads that track; write() makes one copy per mic
per take with the time in its header (BWF TimeReference), which Resolve reads as the clip's Start TC:
  - starts and ends on a whole camera frame, inside the cameras' time (the multicam ends with them)
  - a mixer skip is silence of the length that was lost, so everything after it stays in sync
  - the mixer's clock drift is taken up where ltc.pieces cut it: a sliver is repeated or left out
  - the samples are the originals, byte for byte; the mixer's own files are only read
A copy that's already there from the same take and placing is kept.
"""
import hashlib
import math
import os
import struct
from typing import Callable, Dict, List, Optional

import ltc

BLOCK = 8 * 1024 * 1024
MAX_BYTES = 3_900_000_000        # a plain WAV holds 4 GB; a longer take goes on in a second file
HEADER = 1024                    # more than the header needs
STRETCH = 2                      # frames: a smaller hole between two pieces is drift, not a skip


def plan(res: Dict, spf: float, shift: int, lo: int, hi: int) -> Optional[Dict]:
    """Where a take's pieces go on the cameras' clock: {start, end (whole frames), parts: [(out sample,
    file sample, count)]}, or None when none of it is between frames lo and hi. Between parts is silence."""
    placed = [(p["tc_from"] + shift, int(round(p["file_from"])), int(round(p["file_to"]))) for p in res["pieces"]]
    if not placed:
        return None
    start = max(lo, math.ceil(min(t for t, _, _ in placed) - 1e-6))
    end = min(hi, math.floor(max(t + (b - a) / spf for t, a, b in placed) + 1e-6))
    if end <= start:
        return None
    total = int(round((end - start) * spf))
    parts, cur = [], 0
    for k, (t, a, b) in enumerate(placed):
        at = int(round((t - start) * spf))
        stop = at + (b - a)
        if k + 1 < len(placed):
            nxt = int(round((placed[k + 1][0] - start) * spf))
            if stop < nxt <= stop + STRETCH * spf:
                stop = min(nxt, at + res["samples"] - a)         # drift: the file simply goes on
        begin = max(at, cur, 0)
        stop = min(stop, total)
        if stop > begin:
            parts.append((begin, a + begin - at, stop - begin))
            cur = stop
    return {"start": start, "end": end, "parts": parts} if parts else None


def header(w: ltc.Wav, samples: int, time_ref: int, note: str) -> bytes:
    data = samples * w.align
    bext = (note.encode("ascii", "replace")[:255].ljust(256, b"\0") + b"EditPanel".ljust(32, b"\0") + b"\0" * 32
            + b"2000-01-01" + b"00:00:00" + struct.pack("<IIH", time_ref & 0xFFFFFFFF, time_ref >> 32, 1) + b"\0" * 254)
    tag = 3 if w.float else 1
    fmt = struct.pack("<HHIIHH", tag, w.channels, w.rate, w.rate * w.align, w.align, w.bits)
    chunks = b"bext" + struct.pack("<I", len(bext)) + bext + b"fmt " + struct.pack("<I", len(fmt)) + fmt
    return b"RIFF" + struct.pack("<I", 4 + len(chunks) + 8 + data + (data & 1)) + b"WAVE" + chunks + b"data" + struct.pack("<I", data)


def _copy(src, w: ltc.Wav, out, parts: List[tuple], a: int, b: int) -> None:
    """Output samples a..b: the parts' own bytes, silence between them."""
    quiet = (b"\x80" if w.bits == 8 else b"\0") * BLOCK

    def silence(n):
        while n > 0:
            out.write(quiet[:min(n, BLOCK)])
            n -= BLOCK

    cur = a
    for at, frm, count in parts:
        x, y = max(a, at), min(b, at + count)
        if y <= x:
            continue
        silence((x - cur) * w.align)
        src.seek(w.data_at + (frm + x - at) * w.align)
        left = (y - x) * w.align
        while left > 0:
            raw = src.read(min(BLOCK, left))
            if not raw:
                raise RuntimeError(f"{w.path} ended early")
            out.write(raw)
            left -= len(raw)
        cur = y
    silence((b - cur) * w.align)
    if ((b - a) * w.align) & 1:
        out.write(b"\0")


def size(path: str, res: Dict, fd, shift: int, lo: int, hi: int) -> int:
    """Bytes the copy of this mic file will take."""
    w = ltc.Wav(path)
    p = plan(res, float(fd) * w.rate, shift, lo, hi)
    return int((p["end"] - p["start"]) * float(fd) * w.rate) * w.align + HEADER if p else 0


def write(path: str, res: Dict, fd, shift: int, lo: int, hi: int, out_dir: str, name: str,
          phase: Callable[[str], None] = lambda _t: None) -> List[Dict]:
    """The stamped copy of one mic file → [{path, start, end}] (camera frames; more than one only past 4 GB)."""
    w = ltc.Wav(path)
    spf = float(fd) * w.rate
    p = plan(res, spf, shift, lo, hi)
    if not p:
        return []
    os.makedirs(out_dir, exist_ok=True)
    st = os.stat(path)
    key = hashlib.sha1(repr((os.path.basename(path), st.st_size, int(st.st_mtime), p)).encode()).hexdigest()[:20]
    per = int(MAX_BYTES / w.align / spf)                      # whole frames in one file
    out, at, n = [], p["start"], 1
    while at < p["end"]:
        to = min(p["end"], at + per)
        a, b = int(round((at - p["start"]) * spf)), int(round((to - p["start"]) * spf))
        target = os.path.join(out_dir, f"{name}{f' part {n}' if n > 1 else ''}.wav")
        head = header(w, b - a, int(round(at * spf)), f"{key} {name}")
        want = len(head) + (b - a) * w.align + (((b - a) * w.align) & 1)
        same = os.path.isfile(target) and os.path.getsize(target) == want
        if same:
            with open(target, "rb") as f:
                same = f.read(len(head)) == head
        if not same:
            phase(os.path.basename(target))
            tmp = target + ".part"
            try:
                with open(path, "rb") as src, open(tmp, "wb") as dst:
                    dst.write(head)
                    _copy(src, w, dst, p["parts"], a, b)
                os.replace(tmp, target)
            except PermissionError:
                raise RuntimeError(f"Couldn't replace {target}: it's open in Resolve")
            finally:
                if os.path.exists(tmp):
                    os.remove(tmp)
        out.append({"path": target, "start": at, "end": to})
        at, n = to, n + 1
    return out
