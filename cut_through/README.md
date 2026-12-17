# Cut-through

Turns a recorded multicam into a first-pass edit in Resolve. EditPanel's **Cut-through** page runs
these steps. The scripts ship inside EditPanel (`resources\cut_through`), so any machine with the
installer has them; the page's **Cut-through folder** setting can point at a git checkout instead
(LP1, for testing script changes without a rebuild) and is ignored if that folder doesn't hold them.

**Transcription pack.** Transcribe needs its own Python (faster-whisper + CUDA libraries, WhisperX)
and the Whisper large-v3 + alignment models — about 5 GB, too big for the installer. It is built on
LP1 and published to the NAS (`N:\LPOS\editpanel dist\transcription-pack\`: `pack.json` +
`transcription-pack-<version>.tar`); the page's **Setup** card installs it (copy, checksum, unpack
into `%LOCALAPPDATA%\EditPanel\transcription\<version>\`, then `pack/selftest.py` loads both models).
Models are read from the pack offline. A newer published pack shows as **Update**.
Build / republish on LP1: `node scripts/build-transcription-pack.mjs` — locks LP1's working
`C:\wxbench` versions into `pack/requirements.lock.txt` (commit it; `--lock` rebuilds from the
committed lock), fetches the same Python from NuGet, installs, downloads the models, self-tests
online and offline, writes the tar to the NAS, then `pack.json` last. Needs an NVIDIA GPU to run fast.

**Webinar in the background (1.2.272).** New cut-through → the folder → What to make → Webinar, then tick the recording's files: `prepare_recording.py` reads the files
themselves (a WAV as it is; a video or MP3/M4A gets a WAV in `<run folder>/SOUND`, which Resolve uses, so don't delete it) and
writes the narration day file with `"recording": true`. Then Transcribe, slides said out loud (or a script's chapters), and
Plan as one batch, all without Resolve. `build_narration.py` imports the files into `FOOTAGE/<name>` and moves the cuts to the
project's frame rate.

**Sync only (1.2.269).** New cut-through → What to make → Sync only: no transcript, no plans. `prepare_folder.py`
(`SYNC_ONLY=1`) keeps every mixer track with sound as "Mic <track>" and `stamp_mics.py` writes a copy of each into
`<run folder>/MICS` with the timecode from the mixer's timecode track in its header (skips = silence, drift taken up;
Resolve uses these copies, so don't delete them). Build is `headless_media.py` + `sync_build.py`: one multicam with the
mics inside, an angle per track, checked against its export; if Resolve won't take them, a multicam of the cameras. Either
way a timeline `<shoot>_SYNC` holds the multicam with every mic on its own track and the cameras' sound muted.

**Round 2 after Build (1.2.217).** Build runs straight on, unattended, unless the page's **Round 2
after Build** setting is off: every built video's audio is rendered (what review would play),
`refine_check.py` (pack Python) listens to it — forced alignment at every join (`join_check.py`) and
letter-by-letter decoding with no language model — and returns only the safe fixes: **false doubles**
(Whisper wrote one word twice and the edit cut a copy, clipping the real word: the copy is given back
with `keep=`) and **gaps** well over the delivery's pause rule at a join, head or tail (`trim=`). Each
video with a fix is placed again by `place_cuts.py` — first reproducing the first build's plan exactly
(a video that doesn't reproduce is left as built), then with the fixes; a removal given back whole
also loses the camera change Claude opened after it. The first plan stays as `<plan>__round1.json`.
`round2_rebuild.py` then sets the first build aside, rebuilds every video from the true original
(copy #2), checks it (Build's self-check, every timeline on copy #2, shots match the plans) and deletes
the first-build timelines and copy #1 **by unique ID**; if anything fails it deletes what it made and
puts the first build (and the plans) back. Check markers go on afterwards. Reports:
`refine_<LABEL>.txt`, `round2_<LABEL>.txt`. Narration is skipped.

**Narration (audiobook, 1.2.159).** The source can also be an audio-only timeline (no clips on any
video track). The page's **Choose** dialog lists multicams and audio timelines; picking a timeline
runs `prepare_audio.py` (same `day_` shape, one speaker "Narrator", `source: audio_timeline`).
Transcribe is unchanged. **Chapters** replaces Videos: the manuscript (.docx / .txt / .md, read on
this machine, `cut_through_narration.js`) is split at its headings and each chapter is found in the
transcript; each chapter gets its own Claude edit with the `narration.md` brief and only its own
manuscript text (no shots). `place_cuts.py` keeps sound only. Build runs `build_narration.py`: one
`<chapter> (cut-through)` audio timeline per chapter, made through Resolve's API (no FCPXML), with
2-frame crossfades at joins, 8-frame head/tail fades and the review markers. Check and Compare
aren't built for narration yet. Untested on a real book.

**Narration in parts (1.2.185).** Chapters only decide the output timelines. Planning is split
separately: a chapter (or a read with no manuscript) longer than 15 min goes to Claude in parts of
~12 min (`partRanges` in `cut_through_claude.js`), split at a long pause or a spoken cue ("Slide 12…",
"End of slide", "Chapter…"). Each part keeps the whole read's token numbers, sees ~60 words of
read-only context either side and its own stretch of the manuscript; the answers merge into one
edit, so `place_cuts.py` and Build are unchanged. Live: 3 parts at a time; batch: one request per
part (`c01__p1`…), and a failed part fails the chapter. Tests: `node scripts/test-narration-parts.js`.

**Long camera videos in parts (1.2.264).** A talk or conversation goes to Claude in one pass up to
15,000 words. Over that (a podcast with no slate codes is one 94-min video) it is planned in ~35-min
parts (`LONG_PART`), split at pauses and joined the same way as narration, shots included.

**Slide reads with no manuscript (1.2.190).** "No manuscript (split at slides)" makes one chapter,
so one timeline, per spoken slide cue ("Slide 12, titled Humidity Effects…"), named `Slide 12
Humidity Effects…` (`findSlides` in `cut_through_narration.js`). The longest rising run of slide
numbers is used, so a stray "slide two" in the pre-roll chat or a wrong slide read and cancelled drops
out; a cue said twice is cut at its first time and named by its last. No cues = one part. The
narration brief tells Claude to remove every spoken cue ("Slide N…", "End of slide", "Jumping
ahead…"). Transcribe also keeps aligned words in spoken order (`keep_spoken_order`): a word pinned
before the word Whisper heard before it goes straight after that word. Before, chunk edges scrambled
the transcript ("what your End of slide. products are experiencing"). `place_cuts.py` no longer
drops a pause trim whose start lands inside a removal: it starts after the removal instead (before,
silence right after a Claude cut was never trimmed).

| Step | File | What it does |
|---|---|---|
| Prep | `prepare_multicam.py` | Reads the multicam from Resolve: its angles, its length, where each mic or camera's audio sits, and the recordings (where the cameras rolled). Writes `day_<LABEL>.json`. |
| Transcribe | `transcribe.py` | Runs with the transcription pack's Python on the GPU: transcribes every mic (Whisper large-v3), then pins every word to the audio with WhisperX alignment (wav2vec2) so word starts and ends are within a frame or two. Also measures the loudness of every frame. Writes `words_`, `levels_`, `align_`, `transcript_` and `transcribe_<LABEL>` files in the run folder. A transcript made before alignment existed is aligned automatically the next time Plan runs (`align_only=1`, no Whisper). If alignment can't run, Transcribe says "Words NOT aligned" and Plan stops with an error. |
| Plan | `editor_briefs/solo.md`, `editor_briefs/conversation.md` | Claude's brief: how Jordan edits. Claude reads the transcript and decides what to remove and which angle is on screen. Each angle's role (Wide / Close-up / Slider / Side / Other / Don't use, set on the page and saved per Resolve project) tells Claude what the camera is and how Jordan uses that kind of angle. On a conversation a Slider also says who it shows (Everyone or one person's mic angle). |
| Plan | `place_cuts.py` | Places Claude's decisions on exact frames: each removal starts a few frames after the kept word's sound ends (scripted: 10, others: 3) and ends 3 frames before the next kept word starts, and drops any unwritten "uh" or mumble in between. Tightens pauses by delivery (`PAUSES` in `cut_through_claude.js`): scripted, gaps over 20 frames go to 12; stage, over 36 go to 18 when that saves at least 36; conversation, over 48 go to 18 when that saves at least 24; free talk, over 30 go to 11. Gates the mics (`mic_gate.py`, since 1.2.224: a conversation opens each person's mic around their words, 8 frames before to 12 after, and wherever that mic is louder than the other person's spill explains (laughs, overlaps, word edges, with a 12-frame hold); a short backchannel that steps on the talker opens at −2.5 dB). `regate_plans.py <run folder>` re-gates built plans with today's rule and leaves every cut as it is (originals kept as `__gate1.json`; `out=<folder>` for a dry run). With no usable shot list from Claude, picture falls back to a wide ↔ close-up rhythm. After a word Claude marks as the end of a thought (`beats`), the cut or trimmed pause keeps 6 more frames of air. Review markers: red "Word cut off" names the word, yellow "Volume jump" and "Retake replaced", red "Check" from Claude. Words Whisper wrote twice but the aligner can't find ("show show") are ignored. Writes `<LABEL>_plan.json`. |
| Plan | `electron/workers/cut_through_claude.js` | Sends the numbered transcript and the brief to Claude (live, or one Message Batch at half price) and turns its answer (removals, shots, beats, notes) into the `removals_<LABEL>.json` that `place_cuts.py` reads. Holds each delivery's pause rule (`PAUSES`). Logs every call's cost to `cut_through_costs.csv`. |
| Plan | `electron/workers/cut_through_energy.js` | On trial: how fast and loud someone talks against their own usual, from the words file. Adds hints to Claude's transcript where it changes; Compare checks whether the cuts follow it. |
| Plan | `electron/workers/cut_through_motion.js` | On trial: when the slider angle is actually moving (ffmpeg + arithmetic, no Claude). `place_cuts.py motion=` keeps slider shots inside those stretches. |
| Plan | `electron/workers/cut_through_estimate.js` | Cost and time estimates shown before a run: Claude's cost per video / minute learned from `cut_through_costs.csv`, Transcribe time from earlier reports. |
| Plan | `electron/workers/cut_through_slate.js`, `cut_through_ocr.js` | "Read slate": reads the J-code off the slate angle where the notes have none. Free local OCR (tesseract.js) first; Claude only for a read OCR isn't sure of. |
| Plan | `electron/workers/cut_through_videos.js` | "Plan by: Videos": finds the videos in the multicam from Prep's recordings and the LPOS slate's J-codes (clock offset worked out from the notes), flags odd ones, guesses solo / conversation per video. Writes `videos_<LABEL>.json`; each video then gets its own Claude edit and `<LABEL>__<id>_plan.json`, live or as one Message Batch (half price; priced before sending, can be canceled). |
| Build | `build_rough_cut.py` | Builds the edit in Resolve and runs the next two files. `PLAN_FILES` = one plan per video, each timeline named by its J-code. |
| Build | `write_timeline_xml.py` | Writes the plan as one timeline file that Resolve can import. |
| Build | `import_into_resolve.py` | Imports that timeline and checks picture and sound. The original multicam goes to `MC ORIGINAL`, renamed `<name>_original`. |
| Build | `split_into_videos.py` | Cuts the result into one timeline per video in the chosen bin: `<LABEL> rough cut` for a section plan, the video's J-code in Videos mode. Last, the linked clips on each finished timeline are unlinked (`common.unlink_timeline`: only the linked clips + their partners go to `SetClipsLinked`; Resolve refuses a list with unlinked clips in it), so a trim on one clip doesn't drag the rest of A1; the report says ✗ if any stay linked. Timelines built before 1.2.187: run `unlink_timelines.py` in Resolve's console. |
| (fix-up, by hand) | `shift_plan.py` | Audio slipped in the multicam after Plan: `python shift_plan.py <run folder> frames=4` moves every plan's picture, mic spans, removals and review markers, plus the run's `words_`/`levels_` files (read by the Check after Build), by the slip (positive = audio moved later); backs each file up as `*.preshift.json` and refuses a file already shifted. Then Build as normal; the day and removals files stay on the old clock, so to re-plan, re-run from Prep. The slip belongs before Prep. |
| (shared) | `common.py` | Helpers the scripts share: media-pool walk, FCPXML times and frame rate, the throwaway-timeline export, angle names, recordings from clip ranges, timecode. Not a step. Each script loads it from its own folder; EditPanel's Resolve worker loads it through `helper/commands/ct_common.py`. |
| Plan | `electron/workers/cut_through_check.js` (second pass) | After the cuts are placed, Check runs on the plan and `place_cuts.py` runs once more with `trim=` (silences: gaps at joins, long pauses, head/tail air, wordless slivers) and `keep=` (the rest of a word a cut went through). Before any build, no Claude. |
| Check | `electron/workers/cut_through_check.js` | Reads each `<LABEL> rough cut` back from Resolve as it is now and marks what's left to fix, against the aligned words: red = word cut off, ends mid-sentence, redo cue kept; yellow = joins mid-sentence, gaps and pauses, repeats, sound with no words, flash shots. Free (no Claude). A re-run replaces only its own markers. Runs automatically after Build. Writes `check_<LABEL>.txt` / `.json`. |
| Compare | `electron/workers/cut_through_compare.js` | Read-only, free: what the editor changed in a rough cut against the plan it was built from (restored, cut, words finished, camera changes), in multicam source frames, measuring what's heard on A1. |

Every file a run writes goes in one folder: `<Run folder>\<Resolve project>\<label>\`. The Run folder is chosen per Resolve project at the top of the page (no default; nothing runs until it's set). Run by hand without `OUT_DIR` (`dir=` for `transcribe.py`), the scripts write to the Desktop.

Temporary timelines are named `Cut-through temp …` and are deleted when the build finishes.

Rules applied by the code, and the editorial style Claude follows: see `editor_briefs/` and
`/Users/lpos/lp-app-ecosystem/docs/ai-rough-cut-multicam-notes.md`.

Experiments and diagnostics that came before this pipeline stay in `../spikes/`.
