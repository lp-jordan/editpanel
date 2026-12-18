#!/usr/bin/env python3
"""Offline test for cut_through/prepare_folder.py (needs numpy + ffmpeg):  python scripts/test_prepare_folder.py
A fake shoot: two timecoded camera clips and one mixer take whose LTC skips 6 s."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from fractions import Fraction

import numpy as np

CT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "cut_through")
sys.path.insert(0, CT)
import ltc  # noqa: E402

FD = Fraction(1001, 24000)
SR = 48000
fails = 0


def check(name, ok, detail=""):
    global fails
    print(("ok   " if ok else "FAIL ") + name + (f" — {detail}" if detail and not ok else ""))
    fails += 0 if ok else 1


def clip(path, tc, seconds):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
                    "testsrc=size=160x90:rate=24000/1001", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
                    "-t", str(seconds), "-timecode", tc, "-c:v", "libx264", "-c:a", "aac", "-shortest", "-y", path], check=True)


with tempfile.TemporaryDirectory() as d:
    shoot = os.path.join(d, "Session")
    clip(os.path.join(shoot, "CAM 1", "A001.mov"), "10:00:00:00", 20)
    clip(os.path.join(shoot, "CAM 2", "B001.mov"), "10:00:02:00", 20)
    take = os.path.join(shoot, "AUDIO", "CQ-MT001")
    os.makedirs(take)
    a = ltc.encode(864000 + 24, 240, FD)                    # 10:00:01:00 for 240 frames
    b = ltc.encode(864000 + 24 + 240 + 144, 144, FD)         # then 6 s of time lost
    code = np.concatenate([a, b])
    ltc.write_wav(os.path.join(take, "07MIC7.WAV"), code)
    ltc.write_wav(os.path.join(take, "01MIC1.WAV"), 0.1 * np.sin(np.arange(len(code)) / 10.0))
    out = os.path.join(d, "run")
    r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), f"FOLDER={shoot}", "LABEL=T1",
                        f"OUT_DIR={out}", "PUNCH=0", "ROLES=1=Camera 2"], capture_output=True, text=True)
    print(r.stdout[-1500:])
    check("ran", r.returncode == 0, r.stderr[-800:])
    day = json.load(open(os.path.join(out, "day_T1.json")))
    check("angles", day["angles"] == ["Camera 1", "Camera 2"], day["angles"])
    check("start", day["start_tc"] == "10:00:00:00", day["start_tc"])
    check("tc_start_sec", abs(day["tc_start_sec"] - 864000 * float(FD)) < 1e-6)
    check("length ≈ 22 s", abs(day["length_sec"] - 22 * 1.001) < 0.1, day["length_sec"])
    check("camera 2 placed at 2 s", abs(day["picture_clips"][1]["from_sec"] - 48 * float(FD)) < 1e-6)
    check("audio from wav", day["audio_source"] == "wav")
    m = day["mics"]
    check("two mic pieces (cut at the skip)", len(m) == 2, len(m))
    if len(m) == 2:
        check("piece 1 starts at 10:00:01:00", abs(m[0]["from_sec"] - 24 * float(FD)) < 0.01, m[0]["from_sec"])
        check("piece 1 file 0:00 there too", abs(m[0]["file_zero_sec"] - 24 * float(FD)) < 0.01)
        check("piece 2 after the lost 6 s", abs(m[1]["from_sec"] - 408 * float(FD)) < 0.01, m[1]["from_sec"])
        check("piece 2's file position", abs((m[1]["from_sec"] - m[1]["file_zero_sec"]) - len(a) / SR) < 0.01)
        check("mics under Camera 2", {x["angle"] for x in m} == {"Camera 2"})
        check("cut at the multicam end", max(x["to_sec"] for x in m) <= day["length_sec"] + 1e-6)
    sk = day["mixer"]["takes"][0]["skips"]
    check("skip reported", len(sk) == 1 and abs(sk[0]["lost_sec"] - 144 * float(FD)) < 0.02, sk)

    # no ROLES and no live mic on the speaker tracks: Prep stops, unless camera sound was picked
    t2 = [sys.executable, os.path.join(CT, "prepare_folder.py"), f"FOLDER={shoot}", "LABEL=T2", f"OUT_DIR={out}", "PUNCH=0"]
    r = subprocess.run(t2, capture_output=True, text=True)
    check("no usable mic: stops", r.returncode != 0 and "Copy the mixer's audio" in r.stdout, r.stdout[-400:])
    r = subprocess.run(t2 + ["NO_MIXER=camera"], capture_output=True, text=True)
    day2 = json.load(open(os.path.join(out, "day_T2.json")))
    check("no roles → camera audio", day2["audio_source"] == "camera" and day2["mics"][0]["angle"] == "Camera 1")

with tempfile.TemporaryDirectory() as d:
    # the studio's real layout: cards in 4K/<letter> CAM, the ATEM's own recording beside them,
    # a copy still in progress, and old takes on the mixer's card
    shoot = os.path.join(d, "12-14-26")
    clip(os.path.join(shoot, "4K", "A CAM", "451_1659.mov"), "10:00:00:00", 20)
    clip(os.path.join(shoot, "4K", "B CAM", "A072R001.mov"), "10:00:01:00", 20)
    os.makedirs(os.path.join(shoot, "4K", "C CAM"))
    open(os.path.join(shoot, "4K", "C CAM", "C3159.MP4.ci-1797269166719.ingesting"), "wb").write(b"x" * 100)
    open(os.path.join(shoot, "4K", "C CAM", "._C3159.MP4"), "wb").write(b"x" * 100)
    atem = os.path.join(shoot, "Sess_12-14-26")
    clip(os.path.join(atem, "CAM 1", "Sess_12-14-26 CAM 1 01.mp4"), "09:59:59:00", 20)
    clip(os.path.join(atem, "CAM 6", "Sess_12-14-26 CAM 6 01.mp4"), "09:59:59:00", 20)
    old_take = os.path.join(shoot, "AUDIO", "CQ-MT001")             # no timecode track
    os.makedirs(old_take)
    ltc.write_wav(os.path.join(old_take, "01MIC1.WAV"), 0.1 * np.sin(np.arange(SR * 15) / 10.0))
    other_day = os.path.join(shoot, "AUDIO", "CQ-MT002")             # timecode, but 15:00
    os.makedirs(other_day)
    ltc.write_wav(os.path.join(other_day, "07IP7.WAV"), ltc.encode(15 * 3600 * 24, 360, FD))
    ltc.write_wav(os.path.join(other_day, "01MIC1.WAV"), 0.1 * np.sin(np.arange(SR * 15) / 10.0))
    good = os.path.join(shoot, "AUDIO", "CQ-MT003")                  # this shoot, LTC on a track named IP7
    os.makedirs(good)
    code = ltc.encode(864000 + 24, 360, FD)
    ltc.write_wav(os.path.join(good, "07IP7.WAV"), code)
    ltc.write_wav(os.path.join(good, "02MIC2.WAV"), 0.1 * np.sin(np.arange(len(code)) / 10.0))
    out = os.path.join(d, "run")
    r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), "NO_MIXER=camera", f"FOLDER={shoot}", "LABEL=L1",
                        f"OUT_DIR={out}", "PUNCH=0", "ROLES=2=Camera 1", "LTC_CHANNEL=5", "PICTURE_CHECK=0"], capture_output=True, text=True)
    print(r.stdout[-1500:])
    check("layout: ran", r.returncode == 0, r.stderr[-800:])
    day = json.load(open(os.path.join(out, "day_L1.json")))
    check("layout: letter folders + ATEM slate", day["angles"] == ["Camera 1", "Camera 2", "Camera 6"], day["angles"])
    check("layout: in-progress and ._ files skipped", not any("C3159" in c["path"] for c in day["picture_clips"]))
    check("layout: ATEM input 1 kept aside", [a["input"] for a in day["atem"]] == [1], day["atem"])
    nt = {t["take"]: t["why"] for t in day["mixer"]["not_this_shoot"]}
    check("layout: old takes left out", nt == {"CQ-MT001": "no timecode", "CQ-MT002": "not during the cameras"}, nt)
    tk = day["mixer"]["takes"]
    check("layout: LTC track found by decoding", len(tk) == 1 and tk[0]["ltc_channel"] == 7, tk)
    check("layout: mic placed", len(day["mics"]) == 1 and day["mics"][0]["angle"] == "Camera 1", day["mics"])

def scene(seed, n):
    """n frames of 128×72 grey blocks that change by random amounts — a picture with its own motion."""
    rng = np.random.default_rng(seed)
    g = rng.uniform(0, 255, (9, 16))
    out = []
    for _ in range(n):
        g = np.clip(g + rng.normal(0, rng.choice([2, 30]), g.shape), 0, 255)
        out.append(np.kron(g, np.ones((8, 8))).astype(np.uint8))
    return np.array(out)


def frames_clip(path, frames, tc, wav=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "gray",
                    "-s", "128x72", "-r", "24000/1001", "-i", "-",
                    *(["-i", wav] if wav else ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono"]),
                    "-timecode", tc, "-c:v", "libx264", "-qp", "5", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-y", path], input=frames.tobytes(), check=True)


with tempfile.TemporaryDirectory() as d:
    # picture check: the ATEM's clock is 10 frames ahead of the TC-1s; A CAM is really input 2;
    # C CAM's timecode is 5 s wrong. ATEM frame 0 = 10:00:00:00 by its clock = 09:59:59:14 TC-1 time.
    shoot = os.path.join(d, "pic")
    sc = {i: scene(i, 960) for i in (1, 2, 3, 6)}
    for i in (1, 2, 3, 6):
        frames_clip(os.path.join(shoot, "Sess", f"CAM {i}", f"Sess CAM {i} 01.mp4"), sc[i], "10:00:00:00")
    tone = os.path.join(d, "tone.wav")
    ltc.write_wav(tone, 0.1 * np.sin(np.arange(30 * SR) / 10.0))
    frames_clip(os.path.join(shoot, "4K", "A CAM", "a.mov"), sc[2][60:660], "10:00:02:02", tone)   # TC-1 time, right
    frames_clip(os.path.join(shoot, "4K", "B CAM", "b.mov"), sc[1][24:624], "10:00:00:14")   # right
    frames_clip(os.path.join(shoot, "4K", "C CAM", "c.mov"), sc[3][100:700], "10:00:08:18")  # true 10:00:03:18
    out = os.path.join(d, "run")
    r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), "NO_MIXER=camera", f"FOLDER={shoot}", "LABEL=P1",
                        f"OUT_DIR={out}", "PUNCH=0"], capture_output=True, text=True)
    print(r.stdout[-1500:])
    check("picture: ran", r.returncode == 0, r.stderr[-800:])
    day = json.load(open(os.path.join(out, "day_P1.json")))
    pics = {p["path"].split(os.sep)[-1]: p for p in day["picture_clips"]}
    check("picture: angles", day["angles"] == ["Camera 1", "Camera 2", "Camera 3", "Camera 6"], day["angles"])
    check("picture: A CAM is input 2", pics["a.mov"]["angle"] == "Camera 2", pics["a.mov"]["angle"])
    check("picture: B CAM is input 1", pics["b.mov"]["angle"] == "Camera 1", pics["b.mov"]["angle"])
    check("picture: good timecode kept", "file_tc" not in pics["a.mov"] and pics["a.mov"]["start_tc"] == "10:00:02:02")
    check("picture: bad timecode fixed", pics["c.mov"].get("file_tc") == "10:00:08:18" and pics["c.mov"]["start_tc"] == "10:00:03:18",
          pics["c.mov"])
    slate = pics["Sess CAM 6 01.mp4"]
    check("picture: ATEM clock corrected", slate["start_tc"] == "09:59:59:14" and slate["angle"] == "Camera 6", slate)
    check("picture: ATEM 1–3 not used as angles", sorted(a["input"] for a in day["atem"]) == [1, 2, 3], day["atem"])
    check("picture: notes", any("placed by picture" in n for n in day["notes"]) and any("ahead of" in n for n in day["notes"]), day["notes"])

def talk(seed, seconds):
    """Speech-like sound: bursts of noise of random length and level, with pauses."""
    rng = np.random.default_rng(seed)
    out = []
    while sum(map(len, out)) < seconds * SR:
        n = int(rng.uniform(0.2, 1.2) * SR)
        out.append(rng.normal(0, rng.uniform(0.05, 0.3), n) if rng.random() < 0.6 else np.zeros(n))
    return np.concatenate(out)[: int(seconds * SR)]


with tempfile.TemporaryDirectory() as d:
    # sound: the ATEM records the mixer's mix 5 frames early; take CQ-MT002 is another day at the same
    # time of day (same timecode, different talk); ch 1 is a steady hum (not live), ch 4 the speaker
    shoot = os.path.join(d, "snd")
    n = 960                                                       # ~40 s
    voice = talk(7, n * float(FD) + 1)
    lead = int(round(5 * float(FD) * SR))
    atem_wav = os.path.join(d, "atem.wav")
    ltc.write_wav(atem_wav, np.concatenate([voice[lead:], np.zeros(lead)]))
    frames_clip(os.path.join(shoot, "Sess", "CAM 1", "Sess CAM 1 01.mp4"), scene(1, n), "10:00:00:00")
    frames_clip(os.path.join(shoot, "Sess", "CAM 6", "Sess CAM 6 01.mp4"), scene(6, n), "10:00:00:00", atem_wav)
    code = ltc.encode(864000, n, FD)
    for take, v in (("CQ-MT001", voice), ("CQ-MT002", talk(99, n * float(FD) + 1))):
        dd = os.path.join(shoot, "AUDIO", take)
        os.makedirs(dd)
        ltc.write_wav(os.path.join(dd, "07IP7.WAV"), code)
        ltc.write_wav(os.path.join(dd, "04MIC4.WAV"), v[: len(code)])
        ltc.write_wav(os.path.join(dd, "01MIC1.WAV"), 0.05 * np.sin(np.arange(len(code)) / 7.0))
    out = os.path.join(d, "run")
    r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), "NO_MIXER=camera", f"FOLDER={shoot}", "LABEL=S1",
                        f"OUT_DIR={out}", "PUNCH=0", "SPEAKERS=4=Camera 1"], capture_output=True, text=True)
    print(r.stdout[-1500:])
    check("sound: ran", r.returncode == 0, r.stderr[-800:])
    day = json.load(open(os.path.join(out, "day_S1.json")))
    tk = day["mixer"]["takes"]
    check("sound: this shoot's take kept", [t["take"] for t in tk] == ["CQ-MT001"], tk)
    check("sound: other day's take dropped by sound",
          any(t["take"] == "CQ-MT002" and "ATEM" in t["why"] for t in day["mixer"]["not_this_shoot"]), day["mixer"]["not_this_shoot"])
    check("sound: live track found, hum ignored", tk and tk[0].get("live") == [4] and tk[0]["roles"] == {"4": "Camera 1"}, tk)
    check("sound: A1 on the slate angle", day.get("a1_angle") == "Camera 6", day.get("a1_angle"))
    slate = [p for p in day["picture_clips"] if p["angle"] == "Camera 6"][0]
    check("sound: ATEM sound moved 5 frames later", slate["start_tc"] == "10:00:00:05" and slate.get("file_tc") == "10:00:00:00", slate)

with tempfile.TemporaryDirectory() as d:
    # Jason Huggins 2026-12-15: no mixer files, Camera 1 silent, the ATEM carries the mix 5 frames early, B CAM
    # hears the room; A CAM is 5 s out and films the same person as B CAM, so it looks like both inputs
    shoot = os.path.join(d, "nomix")
    n = 1920                                                      # ~80 s
    voice = talk(11, n * float(FD) + 1)
    lead = int(round(5 * float(FD) * SR))
    mix, room = os.path.join(d, "mix.wav"), os.path.join(d, "room.wav")
    ltc.write_wav(mix, np.concatenate([voice[lead:], np.zeros(lead)]))
    ltc.write_wav(room, 0.05 * voice)
    one = scene(21, n)
    two = np.clip(one.astype(np.int16) + (scene(22, n).astype(np.int16) - 128) // 12, 0, 255).astype(np.uint8)
    for i, pic in ((1, one), (2, two), (6, scene(26, n))):
        frames_clip(os.path.join(shoot, "Sess", f"CAM {i}", f"Sess CAM {i} 01.mp4"), pic, "10:00:00:00", mix)
    frames_clip(os.path.join(shoot, "4K", "A CAM", "a.mov"), one[:1800], "09:59:55:00")           # true 10:00:00:00
    frames_clip(os.path.join(shoot, "4K", "B CAM", "b.mov"), two[:1800], "10:00:00:00", room)     # right
    out = os.path.join(d, "run")
    bare = [sys.executable, os.path.join(CT, "prepare_folder.py"), f"FOLDER={shoot}", "LABEL=N1", f"OUT_DIR={out}", "PUNCH=0"]
    # Shoemaker 2026-12-18: the mixer's files weren't copied in — Prep stops unless told what to use
    r = subprocess.run(bare, capture_output=True, text=True)
    check("no mixer, nothing picked: stops", r.returncode != 0 and "No mixer audio in the folder" in r.stdout
          and not os.path.exists(os.path.join(out, "day_N1.json")), r.stdout[-400:])
    r = subprocess.run(bare + ["NO_MIXER=atem"], capture_output=True, text=True)
    check("no mixer, ATEM mix picked: ran", r.returncode == 0, r.stdout[-400:])
    cmd = bare + ["NO_MIXER=camera"]
    r = subprocess.run(cmd, capture_output=True, text=True)
    print(r.stdout[-1800:])
    check("no mixer: ran", r.returncode == 0, r.stderr[-800:])
    day = json.load(open(os.path.join(out, "day_N1.json")))
    pics = {os.path.basename(p["path"]): p for p in day["picture_clips"]}
    check("no mixer: the ATEM's mix, not silent Camera 1", [m["angle"] for m in day["mics"]] == ["Camera 6"]
          and day["audio_source"] == "camera", day["mics"])
    check("no mixer: its sound moved 5 frames later", pics["Sess CAM 6 01.mp4"]["start_tc"] == "10:00:00:05", pics["Sess CAM 6 01.mp4"])
    check("two inputs alike: the clip is still placed", pics["a.mov"]["start_tc"] == "10:00:00:00", pics["a.mov"])
    # without the ATEM: the first camera that has sound; with none at all, Prep says so
    shutil.rmtree(os.path.join(shoot, "Sess"))
    r = subprocess.run(cmd, capture_output=True, text=True)
    day = json.load(open(os.path.join(out, "day_N1.json")))
    check("no ATEM: Camera 2, the first with sound", [m["angle"] for m in day["mics"]] == ["Camera 2"], day["mics"])
    check("no ATEM: says Camera 1 is silent", any("Camera 1: no sound" in x for x in day["notes"]), day["notes"])
    r = subprocess.run(bare + ["NO_MIXER=atem"], capture_output=True, text=True)
    check("no ATEM, ATEM mix picked: stops", r.returncode != 0 and "no ATEM recording with sound" in r.stdout, r.stdout[-400:])
    os.remove(os.path.join(shoot, "4K", "B CAM", "b.mov"))
    r = subprocess.run(cmd, capture_output=True, text=True)
    check("all silent: stops and says so", r.returncode != 0 or "No sound" in r.stdout, r.stdout[-300:])

with tempfile.TemporaryDirectory() as d:
    # before the TC-1s: no LTC anywhere. CQ-MT003 is this shoot's (two people on ch 1 and 2, started 4 s in,
    # the mixer lost 6 s at 50 s); CQ-MT001 is another day's. Its folders sit outside AUDIO (Lee Jenkins)
    shoot = os.path.join(d, "notc")
    n = 2880                                                      # ~120 s
    secs = n * float(FD) + 1
    turn = (np.arange(int(secs * SR)) // (7 * SR)) % 2             # they talk in turn, 7 s each
    v = talk(31, secs)[: len(turn)]
    m1, m2 = v * np.where(turn == 0, 1, 0.2), v * np.where(turn == 1, 1, 0.2)
    lead = int(round(5 * float(FD) * SR))
    mix = os.path.join(d, "mix3.wav")
    ltc.write_wav(mix, np.concatenate([(m1 + m2)[lead:], np.zeros(lead)]) * 0.5)
    for i in (1, 2, 3, 6):
        frames_clip(os.path.join(shoot, "Sess", f"CAM {i}", f"Sess CAM {i} 01.mp4"), scene(40 + i, n), "10:00:00:00", mix)
    for ch, x in ((1, m1), (2, m2)):
        os.makedirs(os.path.join(shoot, "CQ-MT003"), exist_ok=True)
        os.makedirs(os.path.join(shoot, "CQ-MT001"), exist_ok=True)
        ltc.write_wav(os.path.join(shoot, "CQ-MT003", f"0{ch}MIC{ch}.WAV"), np.concatenate([x[4 * SR: 54 * SR], x[60 * SR: 118 * SR]]))
        ltc.write_wav(os.path.join(shoot, "CQ-MT001", f"0{ch}MIC{ch}.WAV"), talk(70 + ch, 60)[: 60 * SR])
    out = os.path.join(d, "run")
    r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), "NO_MIXER=camera", f"FOLDER={shoot}", "LABEL=P1", f"OUT_DIR={out}"],
                       capture_output=True, text=True)
    print(r.stdout[-2200:])
    check("no LTC: ran", r.returncode == 0, r.stderr[-800:])
    day = json.load(open(os.path.join(out, "day_P1.json")))
    tk = day["mixer"]["takes"]
    check("no LTC: this shoot's take placed by sound", [(t["take"], t.get("placed_by")) for t in tk] == [("CQ-MT003", "sound")], tk)
    check("no LTC: other day's take left out", [t["take"] for t in day["mixer"]["not_this_shoot"]] == ["CQ-MT001"], day["mixer"]["not_this_shoot"])
    check("no LTC: ch 1 and 2 are two people", tk and tk[0]["roles"] == {"1": "Camera 2", "2": "Camera 3"}, tk)
    one = [m for m in day["mics"] if m["mixer_channel"] == 1]
    check("no LTC: cut where the mixer lost time", len(one) == 2 and abs(tk[0]["skips"][0]["lost_sec"] - 6) < 0.02
          and abs(one[0]["to_sec"] - 54) < 0.6, (one, tk and tk[0]["skips"]))
    check("no LTC: both pieces within a quarter frame", all(abs(m["file_zero_sec"] - z) < 0.011 for m, z in zip(one, (4, 10))), one)
    check("no LTC: the ATEM's mix on A1, in step", day["a1_angle"] == "Camera 6" and
          next(p for p in day["picture_clips"] if p["angle"] == "Camera 6")["start_tc"] == "10:00:00:05", day["a1_angle"])

    check("no LTC: random pictures don't decide who is who", any("who is on which mic" in x for x in day["notes"]), day["notes"])
    # now each close-up moves while its own person talks: ch 1's is Camera 3, not the usual Camera 2
    rng = np.random.default_rng(5)
    sec_turn = turn[np.minimum((np.arange(n) * float(FD) * SR).astype(int), len(turn) - 1)]
    for i, mine in ((2, 1), (3, 0)):
        pic = np.repeat(scene(50 + i, 1), n, axis=0).astype(np.int16)
        amp = np.where(sec_turn == mine, 30, 6)
        pic = np.clip(pic + (rng.normal(size=pic.shape) * amp.reshape(-1, *([1] * (pic.ndim - 1)))), 0, 255).astype(np.uint8)
        frames_clip(os.path.join(shoot, "Sess", f"CAM {i}", f"Sess CAM {i} 01.mp4"), pic, "10:00:00:00", mix)
    r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), "NO_MIXER=camera", f"FOLDER={shoot}", "LABEL=P1", f"OUT_DIR={out}"],
                       capture_output=True, text=True)
    check("who is who: ran", r.returncode == 0, r.stderr[-800:])
    day = json.load(open(os.path.join(out, "day_P1.json")))
    check("who is who: ch 1 is Camera 3's person", day["mixer"]["takes"][0]["roles"] == {"1": "Camera 3", "2": "Camera 2"}
          and {m["mixer_channel"]: m["angle"] for m in day["mics"]} == {1: "Camera 3", 2: "Camera 2"}, (day["mixer"]["takes"], r.stdout[-900:]))

with tempfile.TemporaryDirectory() as d:
    # Redo (Jason Huggins 2026-12-15): run once with no mixer files, then video 2 again with the mixer's take in the
    # folder. ATEM clock 10 frames ahead, A CAM 5 s out; the take runs through both recordings (solo, then two people)
    shoot = os.path.join(d, "redo")
    n = 1440                                                      # ~60 s a recording, the second starts at 10:02:00
    gap = int(round(120 * 24))
    secs = (gap + n) * float(FD) + 1
    v = talk(51, secs)
    t = np.arange(len(v)) / SR / float(FD)                        # frames since 10:00:00:00
    turn = (np.arange(len(v)) // (7 * SR)) % 2
    two_ = t >= gap
    mics = {1: v * ~two_, 4: v * (two_ & (turn == 0)), 5: v * (two_ & (turn == 1))}
    mics[2] = 0.1 * mics[5]                                       # the solo mic, left open in the conversation
    lead = int(round(5 * float(FD) * SR))
    full = np.concatenate([v[lead:], np.zeros(lead)])
    pics = {}
    for k, f0, tc, card in ((1, 0, "10:00:00:10", "09:59:55:00"), (2, gap, "10:02:00:10", "10:01:55:00")):
        x = int(round(f0 * float(FD) * SR))
        w = os.path.join(d, f"a{k}.wav")
        ltc.write_wav(w, full[x: x + int(n * float(FD) * SR)] * 0.5)
        for i in (1, 2, 3, 6):
            pics[k, i] = scene(100 * k + i, n)
            if i != 3:
                frames_clip(os.path.join(shoot, "Sess", f"CAM {i}", f"Sess CAM {i} 0{k}.mp4"), pics[k, i], tc, w)
        frames_clip(os.path.join(shoot, "4K", "A CAM", f"a{k}.mov"), pics[k, 1], card)
        frames_clip(os.path.join(shoot, "4K", "B CAM", f"b{k}.mov"), pics[k, 2], tc.replace(":10", ":00") if k == 1 else "10:02:00:00")
        frames_clip(os.path.join(shoot, "4K", "D CAM", f"d{k}.mov"), scene(100 * k + 9, n), tc.replace(":10", ":00"))
    out, out2 = os.path.join(d, "run"), os.path.join(d, "run2")
    subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), "NO_MIXER=camera", f"FOLDER={shoot}", "LABEL=R1", f"OUT_DIR={out}"], capture_output=True, text=True)
    first = json.load(open(os.path.join(out, "day_R1.json")))
    was = {os.path.basename(p["path"]): p for p in first["picture_clips"]}
    at = [int(round(was[f"b{k}.mov"]["from_sec"] / float(FD))) for k in (1, 2)]
    check("redo: the first run is a solo", first["audio_source"] == "camera" and first["punch"]["angle"] == "Camera 2"
          and was["b2.mov"]["angle"] == "Camera 3", (first["angles"], first["notes"]))
    take = os.path.join(shoot, "CQ-MT009")
    os.makedirs(take)
    ltc.write_wav(os.path.join(take, "07IP7.WAV"), ltc.encode(864000, gap + n, FD))
    for ch, x in mics.items():
        ltc.write_wav(os.path.join(take, f"0{ch}MIC{ch}.WAV"), x[: int((gap + n) * float(FD) * SR)])
    os.makedirs(out2)
    redo = os.path.join(out2, "redo_R2.json")
    json.dump({"day": first, "videos": [{"from": at[1] + 240, "to": at[1] + 1200, "name": "A1 redo", "code": "A1"}]}, open(redo, "w"))

    def again():
        r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), "NO_MIXER=camera", f"FOLDER={shoot}", "LABEL=R2", f"OUT_DIR={out2}", f"REDO={redo}"],
                           capture_output=True, text=True)
        check("redo: ran", r.returncode == 0, r.stdout[-900:] + r.stderr[-800:])
        day = json.load(open(os.path.join(out2, "day_R2.json")))
        return day, {os.path.basename(p["path"]): p for p in day["picture_clips"]}, r.stdout

    day, now, log = again()
    check("redo: only the second recording's clips", set(now) == {"a2.mov", "b2.mov", "d2.mov", "Sess CAM 6 02.mp4"}, sorted(now))
    check("redo: every clip where the first run had it", all(now[k]["start_tc"] == was[k]["start_tc"] for k in now),
          [(k, now[k]["start_tc"], was[k]["start_tc"]) for k in now])
    check("redo: a conversation now, no punch-in", day["punch"] is None and now["b2.mov"]["angle"] == "Camera 2", (day["punch"], day["angles"]))
    tk = day["mixer"]["takes"]
    check("redo: only the mics live in this video; no Camera 3, so ch 5 is on the wide",
          tk and tk[0]["roles"] == {"4": "Camera 2", "5": "Camera 1"}, (tk, log[-900:]))
    o = day["only"][0]
    tc_of = lambda dd, f: dd["tc_start_sec"] + f * float(FD)
    check("redo: the open solo mic is left out", any("only hears the others" in x for x in day["notes"]), day["notes"])
    check("redo: the same moment as before", o["name"] == "A1 redo" and abs(tc_of(day, o["from"]) - tc_of(first, at[1] + 240)) < 1e-6
          and o["to"] - o["from"] == 960, (o, day["tc_start_sec"]))
    check("redo: only the video's sound", all(m["from_sec"] >= o["from"] * float(FD) - 2.01 and m["to_sec"] <= o["to"] * float(FD) + 2.01 for m in day["mics"])
          and len(day["mics"]) == 2, day["mics"])
    # the third camera's card turns up too, its clock 9 s out: placed by picture, on the first run's clock
    subprocess.run(["ffmpeg", "-loglevel", "error", "-i", os.path.join(shoot, "Sess", "CAM 6", "Sess CAM 6 02.mp4"), "-vn", "-y", os.path.join(d, "w.wav")], check=True)
    frames_clip(os.path.join(shoot, "Sess", "CAM 3", "Sess CAM 3 02.mp4"), pics[2, 3], "10:02:00:10", os.path.join(d, "w.wav"))
    frames_clip(os.path.join(shoot, "4K", "C CAM", "c1.mov"), pics[1, 3], "10:00:09:00")
    frames_clip(os.path.join(shoot, "4K", "C CAM", "c2.mov"), pics[2, 3][48:1300], "10:02:11:00")
    day, now, log = again()
    check("redo: the late card is placed", now.get("c2.mov", {}).get("start_tc") == "10:02:02:00" and now["c2.mov"]["angle"] == "Camera 3", (now.get("c2.mov"), log[-1200:]))
    check("redo: the other recording's late clip is left out", "c1.mov" not in now, sorted(now))
    check("redo: the rest didn't move", all(now[k]["start_tc"] == was[k]["start_tc"] for k in now if k in was))
    check("redo: both people have their close-up", set(day["mixer"]["takes"][0]["roles"].values()) == {"Camera 2", "Camera 3"}, day["mixer"]["takes"])
    json.dump({"day": first, "videos": [{"from": 10 ** 6, "to": 10 ** 6 + 900, "name": "x"}]}, open(redo, "w"))
    r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), "NO_MIXER=camera", f"FOLDER={shoot}", "LABEL=R2", f"OUT_DIR={out2}", f"REDO={redo}"], capture_output=True, text=True)
    check("redo: no clips for it: says so", r.returncode != 0, r.stdout[-300:])

with tempfile.TemporaryDirectory() as d:
    # Jason Huggins 2026-12-16: no C CAM card. ATEM inputs 3 and 4 are off for the solo and live for the conversation;
    # the ATEM also has a test recording nobody's camera rolled for. ATEM clock 10 frames ahead.
    shoot, out = os.path.join(d, "fill"), os.path.join(d, "run")
    n = 960
    off = np.full((n, 72, 128), 16, np.uint8)
    for k, tc, card in ((1, "10:00:00:10", "10:00:00:00"), (2, "10:02:00:10", "10:02:00:00"), (3, "10:04:00:10", None)):
        for i in (1, 2, 3, 4, 6):
            pic = off if k == 1 and i in (3, 4) else scene(300 * k + i, n)
            frames_clip(os.path.join(shoot, "Sess", f"CAM {i}", f"Sess CAM {i} 0{k}.mp4"), pic, tc)
            if card and i in (1, 2, 4) and not (k == 1 and i == 4):
                frames_clip(os.path.join(shoot, "4K", f"{'ABCD'[i - 1]} CAM", f"{'abcd'[i - 1]}{k}.mov"), pic, card)

    def prep(label, *more):
        r = subprocess.run([sys.executable, os.path.join(CT, "prepare_folder.py"), "NO_MIXER=camera", f"FOLDER={shoot}", f"LABEL={label}", f"OUT_DIR={out}", "PUNCH=0",
                            "SOUND_CHECK=0", *more], capture_output=True, text=True)
        f = os.path.join(out, f"day_{label}.json")
        check(f"fill: {label} ran", os.path.isfile(f), r.stdout[-900:] + r.stderr[-800:])
        day = json.load(open(f))
        return day, {os.path.basename(p["path"]): p for p in day["picture_clips"]}, r.stdout

    w = os.path.join(d, "t.wav")
    ltc.write_wav(w, 0.1 * np.sin(np.arange(50 * SR) / 10.0))
    for k, tc in ((1, "10:00:00:00"), (2, "10:02:00:00")):            # one camera with sound, so Prep has audio
        frames_clip(os.path.join(shoot, "4K", "A CAM", f"a{k}.mov"), scene(300 * k + 1, n), tc, w)
    day, now, log = prep("F1")
    check("fill: Camera 3 from the ATEM, only where it has a picture and a camera rolled",
          [k for k, p in now.items() if p["angle"] == "Camera 3"] == ["Sess CAM 3 02.mp4"], (sorted(now), day["notes"]))
    check("fill: in step with the cards", now.get("Sess CAM 3 02.mp4", {}).get("start_tc") == "10:02:00:00", now.get("Sess CAM 3 02.mp4"))
    check("fill: D CAM is input 4, off in the other recording", now["d2.mov"]["angle"] == "Camera 4"
          and day["picture_check"]["cards"][os.path.join("4K", "D CAM", "d2.mov")]["input"] == 4, day["picture_check"])
    check("fill: cards still win over the ATEM", not {"Sess CAM 1 02.mp4", "Sess CAM 2 02.mp4", "Sess CAM 4 02.mp4"} & set(now), sorted(now))
    at = int(round(now["a2.mov"]["from_sec"] / float(FD)))
    os.makedirs(out, exist_ok=True)
    for name, pc, clips in (("a run from before 1.2.268", {k: v for k, v in day["picture_check"].items() if k != "still"},
                             [p for p in day["picture_clips"] if p["angle"] != "Camera 3"]),
                            ("a run since", day["picture_check"], day["picture_clips"])):
        redo = os.path.join(out, "redo_F2.json")
        json.dump({"day": {**day, "picture_check": pc, "picture_clips": clips}, "videos": [{"from": at + 100, "to": at + 800, "name": "A1 redo"}]}, open(redo, "w"))
        d2, n2, log = prep("F2", f"REDO={redo}")
        check(f"fill: Redo of {name} gets Camera 3", set(n2) == {"a2.mov", "b2.mov", "d2.mov", "Sess CAM 3 02.mp4", "Sess CAM 6 02.mp4"}
              and n2["Sess CAM 3 02.mp4"]["start_tc"] == "10:02:00:00", (sorted(n2), d2["notes"]))
        check(f"fill: Redo of {name}: pictures read again only when needed", ("Reading the ATEM's picture" in log) == ("before" in name), log[-600:])
    # the next day's shoot put inside this folder (Jason Huggins "DAY 2"): its B CAM isn't this shoot's Camera 3
    day2 = os.path.join(shoot, "DAY 2")
    for cam in ("A CAM", "B CAM", "C CAM"):
        frames_clip(os.path.join(day2, "4K", cam, "z1.mov"), scene(7, n), "10:02:00:00")
    for dd in (shoot, day2):
        os.makedirs(os.path.join(dd, "AUDIO", "CQ-MT001"))
        shutil.copy(w, os.path.join(dd, "AUDIO", "CQ-MT001", "01MIC1.WAV"))
    d2, n2, log = prep("F2", f"REDO={redo}")
    check("day 2 inside: Redo still gets Camera 3 from the ATEM", set(n2) == {"a2.mov", "b2.mov", "d2.mov", "Sess CAM 3 02.mp4", "Sess CAM 6 02.mp4"},
          (sorted(n2), d2["notes"]))
    check("day 2 inside: said in the notes", any(x.startswith("DAY 2: ") for x in d2["notes"]), d2["notes"])
    used = json.load(open(redo))
    used["day"]["picture_clips"].append({**used["day"]["picture_clips"][0], "path": "X:\\s\\DAY 2\\4K\\A CAM\\z1.mov"})
    json.dump(used, open(redo, "w"))
    d2, _, log = prep("F2", f"REDO={redo}")
    check("day 2 inside: kept when the first run used it", not any(x.startswith("DAY 2: ") for x in d2["notes"]), d2["notes"])
    shutil.rmtree(day2)
    shutil.rmtree(os.path.join(shoot, "AUDIO"))
    # a card that can't be told apart from the missing camera: the ATEM's isn't used, and Prep says so
    frames_clip(os.path.join(shoot, "4K", "D CAM", "d2.mov"), scene(999, n), "10:02:00:00")
    day, now, log = prep("F3")
    check("fill: an unknown card keeps the ATEM out, with a note", "Sess CAM 3 02.mp4" not in now
          and any("could be the same camera as" in x for x in day["notes"]), day["notes"])

print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
