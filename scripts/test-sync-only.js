'use strict';
/** Cut-through Sync only through the real engine (a stand-in Prep script and Resolve): node scripts/test-sync-only.js */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCutThrough } = require('../electron/workers/cut_through');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-sync-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const pipe = path.join(TMP, 'pipe');
  const runs = path.join(TMP, 'runs');
  const shoot = path.join(TMP, 'Simlive');
  for (const d of [pipe, runs, path.join(shoot, 'A CAM')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(shoot, 'A CAM', 'A001.MXF'), 'x');
  fs.writeFileSync(path.join(pipe, 'prepare_multicam.py'), '');
  fs.writeFileSync(path.join(pipe, 'prepare_folder.py'), `import json, os, sys, time
a = dict(x.split("=", 1) for x in sys.argv[1:] if "=" in x)
print("▸ Writing synced mics 1/2", flush=True)
time.sleep(0.3)
sync = a.get("SYNC_ONLY") == "1"
os.makedirs(a["OUT_DIR"], exist_ok=True)
json.dump({"label": a["LABEL"], "multicam": a["MC"], "source": "folder", "sync_only": sync, "punch": None, "angles": ["Camera 1", "Camera 6"],
  "fps": 24, "frame_sec": [1, 24], "tc_start_sec": 0, "start_tc": "00:00:00:00", "length_sec": 600, "recordings": [], "picture_clips": [],
  "audio_source": "wav", "wav_mics": 2, "mics": [{"name": f"Mic {n} T.wav", "angle": f"Mic {n}", "path": "x", "from_sec": 0, "to_sec": 9, "mixer_channel": n} for n in (10, 2, 2)],
  "mixer": {"takes": [{"skips": [{}]}]}, "notes": ["Take T: no sound on track 6: left out"]}, open(os.path.join(a["OUT_DIR"], f"day_{a['LABEL']}.json"), "w"))
`);
  let prefs = { cutThrough: { pipelineDir: pipe, wxPython: 'python3', runFolders: { P: runs } } };
  const sent = [];
  let fail = null;
  const c = createCutThrough({
    sendWorkerRequest: async (p) => {
      if (p.cmd === 'ct_list_multicams') return { data: { multicams: [], audio_timelines: [] } };
      if (p.cmd !== 'ct_run_step') return { data: {} };
      sent.push([p.script, p.settings]);
      if (fail) return { data: { lines: [fail], error: fail } };
      fs.writeFileSync(path.join(p.settings.OUT_DIR, `headless_${p.settings.LABEL}.json`),
        JSON.stringify({ multicam: 'Simlive', id: '1', ok: true, mic_angles: { 2: 'Mic 2', 10: 'Mic 10' }, timeline: 'Simlive_SYNC' }));
      return { data: { lines: ['ok'], error: null } };
    },
    broadcast: () => {}, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; },
    pythonCmd: 'python3', desktopDir: path.join(TMP, 'desk'), filesDir: path.join(TMP, 'files'), packRoot: path.join(TMP, 'pack'), getPack: () => null
  });
  const it = () => c.snapshot().headless.items[0];
  c.onProject('P');
  await sleep(30);
  c.headlessAdd({ folder: shoot, label: 'Simlive', project: 'P', syncOnly: true, waitForIngest: false });
  c.headlessRun();
  let saw = null;
  const idle = c.headlessWhenIdle().then(() => { saw = saw || 'never'; });
  while (!saw) {
    const bg = c.snapshot().bg;
    if (bg && bg.steps.prep.progress && /synced mics/.test(bg.steps.prep.progress.phase || '')) saw = 'mics';
    await sleep(20);
  }
  await idle;
  assert.strictEqual(saw, 'mics', 'the page can tell the mics are being synced');
  assert.strictEqual(it().status, 'ready', it().error);
  assert.deepStrictEqual(it().done, { wait: true, prep: true }, 'nothing transcribed or planned');
  assert.deepStrictEqual([it().result.mics, it().result.cameras, it().result.lengthMin, it().result.skips], [['Mic 2', 'Mic 10'], ['Camera 1', 'Camera 6'], 10, 1]);
  assert.throws(() => c.headlessRedo({ label: 'Simlive', project: 'P', videos: ['x'] }), /synced only/);
  console.log('✓ run: Ingest and Prep, then ready to build');

  fail = 'Resolve says no';
  c.headlessBuildAll({ labels: ['Simlive'], project: 'P' });
  while (c.snapshot().buildAll) await sleep(20);
  assert.ok(!it().built.ok && /Resolve says no/.test(it().built.error), JSON.stringify(it().built));
  fail = null;
  sent.length = 0;
  c.headlessBuildAll({ project: 'P' });
  while (c.snapshot().buildAll) await sleep(20);
  assert.ok(it().built.ok, it().built.error);
  assert.deepStrictEqual(sent.map((x) => x[0]), ['headless_media.py'], 'no rough cut, no round 2, the multicam is not deleted');
  assert.deepStrictEqual([it().built.multicam, it().built.timeline, it().built.micAngles], ['Simlive', 'Simlive_SYNC', { 2: 'Mic 2', 10: 'Mic 10' }]);
  console.log('✓ build: the multicam and its timeline only; a failed one can be built again');

  // a saved list read by the next session keeps the choice, and a full cut isn't affected
  assert.strictEqual(prefs.cutThrough.headlessRuns.Simlive.syncOnly, true);
  c.headlessAdd({ folder: shoot, label: 'Full', project: 'P', waitForIngest: false });
  assert.ok(!('syncOnly' in c.snapshot().headless.items[1]) && !prefs.cutThrough.headlessRuns.Full.syncOnly);
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('all passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
