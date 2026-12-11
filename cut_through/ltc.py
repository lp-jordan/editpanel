#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Cut-through headless: read the LTC timecode a mixer recorded as AUDIO on one of its tracks
(the Allen & Heath CQ, track 7, fed by a Deity TC-1 — plan: docs/cut-through-headless-plan.md).

The mixer's files carry no timecode of their own, but the LTC track says the true time of every
frame of the file. Reading it all the way through gives:
  - where the file sits in true time (its pieces, below),
  - the mixer's clock drift (it counts samples on its own clock, not the TC-1's),
  - every SKIP: the CQ sometimes stops writing for 5–8 s on long takes with no gap in the file —
    every track jumps at the same sample, so the LTC jumps there too.

`pieces()` turns a file into runs of continuous time: [{file_from, file_to (samples), tc_from
(frames, true time at file_from), rate}], cut at every skip and wherever drift would pass a quarter
frame. Each piece is placed on its own, so audio after a skip lands where it belongs and the lost
seconds become a real gap.

Needs numpy (the transcription pack's Python has it). Nothing here writes to a source file.

By hand:  python ltc.py <file.wav> [fps=23.976] [channel=0]   → prints the pieces and skips.
"""
import math
import struct
import sys
from fractions import Fraction
from typing import Dict, List, Optional, Tuple

import numpy as np

SYNC = (0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 1)   # LTC bits 64–79, in the order they arrive
RATES = {                                                # nominal fps → frame duration (seconds)
    "23.976": Fraction(1001, 24000), "24": Fraction(1, 24), "25": Fraction(1, 25),
    "29.97": Fraction(1001, 30000), "30": Fraction(1, 30), "50": Fraction(1, 50),
    "59.94": Fraction(1001, 60000), "60": Fraction(1, 60)}


def frame_duration(fps) -> Fraction:
    """23.976 / "24000/1001" / 25 … → seconds per frame."""
    if isinstance(fps, Fraction):
        return fps
    t = str(fps).strip()
    if "/" in t:
        n, d = t.split("/", 1)
        return Fraction(int(d), int(n))
    for k, v in RATES.items():
        if abs(float(k) - float(t)) < 0.01:
            return v
    return Fraction(1) / Fraction(t)


def nominal_fps(fd: Fraction) -> int:
    """The timecode's frame count per second: 24 for 23.976, 30 for 29.97 (non-drop)."""
    return int(round(1 / float(fd)))


# ── WAV reading (stdlib `wave` can't read float or 24-bit extensible files) ──────────────────────

class Wav:
    """A WAV file's layout; samples are read a stretch at a time (an hour of one track is ~0.5 GB)."""

    def __init__(self, path: str):
        self.path = path
        with open(path, "rb") as f:
            head = f.read(12)
            if len(head) < 12 or head[8:12] != b"WAVE" or head[:4] not in (b"RIFF", b"RF64"):
                raise ValueError(f"{path}: not a WAV file")
            rf64 = head[:4] == b"RF64"
            ds64_data = None
            self.fmt = None
            self.data_at = self.data_len = None
            while True:
                ck = f.read(8)
                if len(ck) < 8:
                    break
                cid, size = ck[:4], struct.unpack("<I", ck[4:])[0]
                at = f.tell()
                if cid == b"ds64":
                    body = f.read(min(size, 28))
                    ds64_data = struct.unpack("<Q", body[8:16])[0]
                elif cid == b"fmt ":
                    body = f.read(size)
                    tag, ch, sr, _br, align, bits = struct.unpack("<HHIIHH", body[:16])
                    if tag == 0xFFFE and len(body) >= 26:
                        tag = struct.unpack("<H", body[24:26])[0]      # the sub-format's first two bytes
                    self.fmt = (tag, ch, sr, align, bits)
                elif cid == b"data":
                    self.data_at = at
                    self.data_len = ds64_data if (rf64 and size == 0xFFFFFFFF and ds64_data) else size
                    break
                f.seek(at + size + (size & 1))
        if not self.fmt or self.data_at is None:
            raise ValueError(f"{path}: no fmt/data chunk")
        tag, self.channels, self.rate, self.align, self.bits = self.fmt
        if tag not in (1, 3):
            raise ValueError(f"{path}: unsupported WAV format {tag}")
        self.float = tag == 3
        self.frames = self.data_len // self.align

    def read(self, start: int, count: int, channel: int = 0) -> np.ndarray:
        """Samples [start, start+count) of one channel as float32 in −1…1."""
        start = max(0, min(start, self.frames))
        count = max(0, min(count, self.frames - start))
        with open(self.path, "rb") as f:
            f.seek(self.data_at + start * self.align)
            raw = f.read(count * self.align)
        n = len(raw) // self.align
        width = self.bits // 8
        a = np.frombuffer(raw[:n * self.align], np.uint8).reshape(n, self.align)
        a = a[:, channel * width:(channel + 1) * width]
        if self.float:
            return np.frombuffer(a.tobytes(), np.float32 if width == 4 else np.float64).astype(np.float32)
        if width == 2:
            return np.frombuffer(a.tobytes(), "<i2").astype(np.float32) / 32768.0
        if width == 3:
            b = np.zeros((n, 4), np.uint8)
            b[:, 1:] = a
            return np.frombuffer(b.tobytes(), "<i4").astype(np.float32) / 2147483648.0
        if width == 4:
            return np.frombuffer(a.tobytes(), "<i4").astype(np.float32) / 2147483648.0
        if width == 1:
            return (a[:, 0].astype(np.float32) - 128.0) / 128.0
        raise ValueError(f"{self.path}: {self.bits}-bit samples not supported")


def write_wav(path: str, samples: np.ndarray, rate: int = 48000, bits: int = 24) -> None:
    """Mono or [n, ch] float −1…1 → PCM WAV (tests and fixtures)."""
    x = np.asarray(samples, np.float32)
    if x.ndim == 1:
        x = x[:, None]
    n, ch = x.shape
    q = np.clip(np.round(x * (2 ** (bits - 1) - 1)), -(2 ** (bits - 1)), 2 ** (bits - 1) - 1).astype("<i4")
    if bits == 16:
        body = q.astype("<i2").tobytes()
    elif bits == 24:
        body = np.frombuffer(q.tobytes(), np.uint8).reshape(n * ch, 4)[:, :3].tobytes()
    else:
        body = q.tobytes()
    width = bits // 8
    fmt = struct.pack("<HHIIHH", 1, ch, rate, rate * ch * width, ch * width, bits)
    with open(path, "wb") as f:
        f.write(b"RIFF" + struct.pack("<I", 4 + 8 + len(fmt) + 8 + len(body)) + b"WAVE")
        f.write(b"fmt " + struct.pack("<I", len(fmt)) + fmt)
        f.write(b"data" + struct.pack("<I", len(body)) + body)


# ── LTC encode (tests) ───────────────────────────────────────────────────────────────────────────

def tc_bits(frames: int, fps: int) -> List[int]:
    """80 LTC bits for a frame count (non-drop), bit 0 first."""
    f = frames % fps
    s = (frames // fps) % 60
    m = (frames // (fps * 60)) % 60
    h = (frames // (fps * 3600)) % 24
    bits = [0] * 80

    def put(at, value, n):
        for i in range(n):
            bits[at + i] = (value >> i) & 1
    put(0, f % 10, 4)
    put(8, f // 10, 2)
    put(16, s % 10, 4)
    put(24, s // 10, 3)
    put(32, m % 10, 4)
    put(40, m // 10, 3)
    put(48, h % 10, 4)
    put(56, h // 10, 2)
    bits[64:80] = SYNC
    if sum(bits[:64]) % 2:                 # polarity-correction bit (27 at 25 fps, 59 otherwise): even transitions
        bits[59] = 1
    return bits


def encode(start_frame: int, count: int, fd: Fraction, rate: int = 48000, speed: float = 1.0,
           level: float = 0.5, phase: float = 0.0) -> np.ndarray:
    """`count` LTC frames from `start_frame`, as biphase-mark audio. speed ≠ 1 = a recorder whose
    clock runs off (1.0001 = 100 ppm fast: more samples per true second)."""
    fps = nominal_fps(fd)
    T = float(fd) * rate * speed / 80                 # samples per bit
    edges, t = [], phase
    for k in range(count):
        for b in tc_bits(start_frame + k, fps):
            edges.append(t)                           # every bit starts with a transition
            if b:
                edges.append(t + T / 2)               # a 1 has another in the middle
            t += T
    n = int(math.ceil(t))
    level_idx = np.searchsorted(np.asarray(edges), np.arange(n) + 0.5)
    return np.where(level_idx % 2 == 0, -level, level).astype(np.float32)


# ── LTC decode ───────────────────────────────────────────────────────────────────────────────────

def _crossings(x: np.ndarray) -> np.ndarray:
    """Sample positions (fractional) where the square-ish LTC wave changes sign, with hysteresis
    so hiss around zero doesn't add crossings."""
    if not len(x):
        return np.zeros(0)
    lo, hi = np.percentile(x, [1, 99])
    x = x - float(lo + hi) / 2                      # the square wave's middle (a median sits on one level)
    peak = float(hi - lo) / 2
    if peak < 1e-4:
        return np.zeros(0)
    thr = 0.25 * peak
    big = np.flatnonzero(np.abs(x) > thr)
    if len(big) < 2:
        return np.zeros(0)
    sign = x[big] > 0
    flips = np.flatnonzero(sign[1:] != sign[:-1])
    # the crossing lies between the last sample past the threshold on one side and the first on the
    # other: a straight line between them (LTC edges are steep, so a sample or two at most)
    a, b = big[flips], big[flips + 1]
    ya, yb = x[a], x[b]
    return a + (ya / (ya - yb)) * (b - a)


def _bcd(bits, at, n) -> int:
    return sum(bits[at + i] << i for i in range(n))


def _frame(bits: List[int], fps: int) -> Optional[int]:
    """64 data bits → frame count since 00:00:00:00, or None when a field is out of range."""
    f = _bcd(bits, 0, 4) + 10 * _bcd(bits, 8, 2)
    s = _bcd(bits, 16, 4) + 10 * _bcd(bits, 24, 3)
    m = _bcd(bits, 32, 4) + 10 * _bcd(bits, 40, 3)
    h = _bcd(bits, 48, 4) + 10 * _bcd(bits, 56, 2)
    if f >= fps or s > 59 or m > 59 or h > 23:
        return None
    return ((h * 60 + m) * 60 + s) * fps + f


def decode(x: np.ndarray, fd: Fraction, rate: int, offset: int = 0) -> List[Tuple[float, int]]:
    """LTC audio → [(sample where the frame's bit 0 starts, frame count)], in file order.
    `offset` is added to the sample positions (the stretch's place in the file)."""
    fps = nominal_fps(fd)
    T = float(fd) * rate / 80
    xs = _crossings(x)
    if len(xs) < 160:
        return []
    gaps = np.diff(xs)
    out: List[Tuple[float, int]] = []
    bits: List[int] = []
    starts: List[float] = []
    half = None                                       # a first half-bit waiting for its second
    for k, g in enumerate(gaps):
        at = xs[k]
        if g < 0.3 * T or g > 1.6 * T:                # not LTC at this speed: start over
            bits, starts, half = [], [], None
            continue
        if g < 0.75 * T:                              # half a bit
            if half is None:
                half = at
                continue
            bits.append(1)
            starts.append(half)
            half = None
        else:
            if half is not None:                      # a lone half: lost step, start over
                bits, starts, half = [], [], None
                continue
            bits.append(0)
            starts.append(at)
        T = 0.98 * T + 0.02 * (g if bits[-1] == 0 else 2 * g)    # follow the recorder's speed
        if len(bits) >= 80 and tuple(bits[-16:]) == SYNC:
            data = bits[-80:-16]
            fr = _frame(data, fps)
            if fr is not None:
                out.append((starts[-80] + offset, fr))
            bits, starts = [], []
        elif len(bits) > 400:
            bits, starts = bits[-80:], starts[-80:]
    return out


def read_file(path: str, fd: Fraction, channel: int = 0, chunk_sec: float = 60.0) -> Tuple[List[Tuple[float, int]], Wav]:
    """Decode a whole file's LTC, a minute at a time (with an overlap so a frame split by the
    chunk edge is still read once)."""
    w = Wav(path)
    if channel >= w.channels:
        raise ValueError(f"{path}: has {w.channels} channel(s), LTC channel {channel + 1} asked for")
    step = int(chunk_sec * w.rate)
    over = int(2 * float(fd) * w.rate)               # two frames
    frames: List[Tuple[float, int]] = []
    at = 0
    while at < w.frames:
        x = w.read(at, step + over, channel)
        for pos, fr in decode(x, fd, w.rate, at):
            if not frames or pos > frames[-1][0] + 0.5 * float(fd) * w.rate:
                frames.append((pos, fr))
        at += step
    return frames, w


# ── frames → pieces ──────────────────────────────────────────────────────────────────────────────

def pieces(frames: List[Tuple[float, int]], fd: Fraction, rate: int, total_samples: int,
           max_err: float = 0.25, min_run: int = 3) -> Dict:
    """Decoded frames → the file's pieces of continuous true time, cut at every skip and wherever
    the mixer's clock has drifted `max_err` frames from the piece's start.
      pieces: [{file_from, file_to (samples), tc_from (frames at file_from, float), rate (true
              frames per file sample ÷ nominal)}]
      skips:  [{file_at (sample), tc_before, tc_after (frames), lost_sec}]  lost_sec < 0 = time went back
      drift_ppm, coverage (share of the file with readable LTC), outliers (bad frames dropped)."""
    spf = float(fd) * rate                            # samples per frame at the nominal rate
    if not frames:
        return {"pieces": [], "skips": [], "drift_ppm": None, "coverage": 0.0, "outliers": 0}
    pos = np.array([p for p, _ in frames])
    tc = np.array([f for _, f in frames], float)
    k = tc - pos / spf                                # constant within a run (± drift)
    # runs: neighbours whose k agree within half a frame
    runs, cur = [], [0]
    for i in range(1, len(frames)):
        if abs(k[i] - k[cur[-1]]) < 0.5 + abs(pos[i] - pos[cur[-1]]) / spf * 0.002:   # ≤ 2000 ppm drift allowed
            cur.append(i)
        else:
            runs.append(cur)
            cur = [i]
    runs.append(cur)
    good = [r for r in runs if len(r) >= min_run]
    outliers = sum(len(r) for r in runs if len(r) < min_run)
    # merge good runs that agree after dropping outliers between them
    merged: List[List[int]] = []
    for r in good:
        if merged and abs(k[r[0]] - k[merged[-1][-1]]) < 0.5 + (pos[r[0]] - pos[merged[-1][-1]]) / spf * 0.002:
            merged[-1].extend(r)
        else:
            merged.append(list(r))
    if not merged:
        return {"pieces": [], "skips": [], "drift_ppm": None, "coverage": 0.0, "outliers": outliers}
    fits = []
    for r in merged:
        p, t = pos[r], tc[r]
        if len(r) >= 2 and p[-1] > p[0]:
            slope, icept = np.polyfit(p, t, 1)        # frames per sample
        else:
            slope, icept = 1 / spf, t[0] - p[0] / spf
        fits.append((r, slope, icept))
    # weighted drift over everything long enough to measure
    long = [(slope, pos[r][-1] - pos[r][0]) for r, slope, _ in fits if pos[r][-1] - pos[r][0] > 30 * rate]
    drift = (sum((s * spf - 1) * w for s, w in long) / sum(w for _, w in long) * 1e6) if long else None
    out, skips = [], []
    for j, (r, slope, icept) in enumerate(fits):
        a = 0.0 if j == 0 else pos[r[0]]              # a skip is cut where the new time's first frame starts
        b = float(total_samples) if j == len(fits) - 1 else pos[fits[j + 1][0][0]]
        if j:
            pr, ps, pi = fits[j - 1]
            before = ps * a + pi                      # where the old time would have been here
            after = slope * a + icept
            skips.append({"file_at": a, "tc_before": float(before), "tc_after": float(after),
                          "lost_sec": float((after - before) * float(fd))})
        # cut further where drift passes max_err (each piece is placed at its own start)
        err_per_sample = abs(slope * spf - 1) / spf    # frames of error gained per sample
        span = (max_err / err_per_sample) if err_per_sample > 0 else float("inf")
        s0 = a
        while s0 < b:
            s1 = min(b, s0 + span)
            out.append({"file_from": float(s0), "file_to": float(s1), "tc_from": float(slope * s0 + icept),
                        "rate": float(slope * spf)})
            s0 = s1
    covered = sum(pos[r][-1] - pos[r][0] + spf for r, _, _ in fits)
    return {"pieces": out, "skips": skips, "drift_ppm": drift,
            "coverage": float(min(1.0, covered / max(1, total_samples))), "outliers": outliers}


def tc_text(frames: float, fd: Fraction) -> str:
    fps = nominal_fps(fd)
    f = int(round(frames))
    return f"{f // (fps * 3600) % 24:02d}:{f // (fps * 60) % 60:02d}:{f // fps % 60:02d}:{f % fps:02d}"


def main(argv: List[str]) -> int:
    if not argv:
        print(__doc__)
        return 2
    path = argv[0]
    opts = dict(a.split("=", 1) for a in argv[1:] if "=" in a)
    fd = frame_duration(opts.get("fps", "23.976"))
    frames, w = read_file(path, fd, int(opts.get("channel", "0")))
    res = pieces(frames, fd, w.rate, w.frames)
    print(f"{path}: {w.frames / w.rate / 60:.1f} min, {len(frames)} LTC frames, coverage {res['coverage']:.0%}, "
          f"drift {res['drift_ppm'] if res['drift_ppm'] is None else round(res['drift_ppm'], 1)} ppm")
    for p in res["pieces"]:
        print(f"  file {p['file_from'] / w.rate:8.2f}–{p['file_to'] / w.rate:8.2f}s  starts at {tc_text(p['tc_from'], fd)}")
    for s in res["skips"]:
        print(f"  SKIP at file {s['file_at'] / w.rate:.2f}s: {s['lost_sec']:+.2f}s of time lost")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
