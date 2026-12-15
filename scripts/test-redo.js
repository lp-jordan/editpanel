'use strict';
/** Redo: some videos of a built shoot again, as a small shoot of their own (the real engine, a stand-in Prep,
 *  Whisper and Resolve):  node scripts/test-redo.js */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCutThrough } = require('../electron/workers/cut_through');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-redo-'));
(async () => {
  const [pipe, runs, shoot] = ['pipe', 'runs', 'Jason'].map((n) => path.join(TMP, n));
  for (const d of [pipe, runs, shoot]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(pipe, 'prepare_multicam.py'), '');
  fs.mkdirSync(path.join(shoot, 'CAM 1'));
  fs.writeFileSync(path.join(shoot, 'CAM 1', 'a.mov'), 'x');
  fs.writeFileSync(path.join(pipe, 'prepare_folder.py'), `import json, sys, os
a = dict(x.split("=", 1) for x in sys.argv[1:])
r = json.load(open(a["REDO"]))
d = r["day"]
d.update(label=a["LABEL"], multicam=a["LABEL"], source="folder", punch=None, angles=["Camera 1", "Camera 2", "Camera 3"], fps=24, length_sec=100, tc_start_sec=0,
  mics=[{"angle": x, "path": "a.wav", "from_sec": 0, "to_sec": 100, "name": "a"} for x in ("Camera 2", "Camera 3")], audio_source="wav", notes=[],
  recordings=[{"from_sec": 0, "to_sec": 50}, {"from_sec": 50, "to_sec": 100}], same_layout=False,
  only=[{**v, "from": v["from"] - 2400, "to": v["to"] - 2400} for v in r["videos"]])
json.dump(d, open(os.path.join(a["OUT_DIR"], "day_%s.json" % a["LABEL"]), "w"))
`);
  fs.writeFileSync(path.join(pipe, 'transcribe.py'), `import json, sys, os
out = [x for x in sys.argv if x.startswith("dir=")][0][4:]
w = [{"mic": "Camera %d" % (2 + k // 10 % 2), "w": "word", "s": 24 * k + 2, "e": 24 * k + 12, "p": 1, "db": -20, "other_db": -40, "own": True, "clear": True} for k in range(99)]
json.dump({"label": sys.argv[1], "mics": ["Camera 2", "Camera 3"], "words": w, "aligned": True}, open(os.path.join(out, "words_%s.json" % sys.argv[1]), "w"))
`);
  const dir = path.join(runs, 'P', 'Jason');
  fs.mkdirSync(dir, { recursive: true });
  const first = { label: 'Jason', multicam: 'Jason', source: 'folder', folder: shoot, punch: { angle: 'Camera 2' }, angles: ['Camera 1', 'Camera 2', 'Camera 3'], fps: 24, frame_sec: [1, 24],
    start_tc: '10:00:00:00', tc_start_sec: 36000, length_sec: 300, recordings: [], picture_clips: [], mics: [] };
  fs.writeFileSync(path.join(dir, 'day_Jason.json'), JSON.stringify(first));
  fs.writeFileSync(path.join(dir, 'videos_Jason.json'), JSON.stringify({ label: 'Jason', videos: [
    { id: 'v01_A3', name: 'A3', code: 'A3', from: 0, to: 2000 }, { id: 'v02_A1', name: 'A1', code: 'A1', from: 2410, to: 3600 }, { id: 'v03_B1', name: 'B1', code: 'B1', from: 3610, to: 4790 }] }));
  const before = fs.readdirSync(dir).map((n) => fs.readFileSync(path.join(dir, n), 'utf8')).join();
  const item = { folder: shoot, label: 'Jason', project: 'P', roles: {}, ltcChannel: 7, shiftFrames: 0, delivery: 'scripted', direction: 'short', status: 'ready', phase: 'plan',
    done: { plan: true }, result: {}, addedAt: 1, built: { ok: true, names: [], at: 1 } };
  let prefs = { cutThrough: { pipelineDir: pipe, wxPython: 'python3', runFolders: { P: runs }, angleRolesByMc: { P: { [shoot]: { 'Camera 2': 'side', 'Camera 3': 'other' } } }, headless: { items: [item] } } };
  const c = createCutThrough({
    sendWorkerRequest: async () => ({ data: { multicams: [], audio_timelines: [], lines: [] } }),
    broadcast: () => {}, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; },
    getLpos: () => ({ listProjects: async () => { throw new Error('a redo never asks for the slate'); } }),
    pythonCmd: 'python3', desktopDir: path.join(TMP, 'desk'), filesDir: path.join(TMP, 'files'), packRoot: path.join(TMP, 'pack'), getPack: () => null
  });
  c.onProject('P');
  assert.throws(() => c.headlessRedo({ label: 'Jason', project: 'P', videos: ['Z9'] }), /Pick the videos/);
  const { made } = c.headlessRedo({ label: 'Jason', project: 'P', videos: ['A1', 'v03_B1'] });
  assert.strictEqual(made, 'Jason_A1_B1_redo');
  c.headlessRun({ label: made });
  await c.headlessWhenIdle();
  const it = c.snapshot().headless.items[1];
  assert.ok(['videos', 'plan'].includes(it.phase) && it.done.videos, `${it.status} ${it.error}`);      // no Claude key here: it stops at Plan
  assert.deepStrictEqual([it.delivery, it.direction, it.redo.names], ['scripted', 'short', ['A1 redo', 'B1 redo']]);
  const sub = path.join(runs, 'P', made);
  const vids = JSON.parse(fs.readFileSync(path.join(sub, `videos_${made}.json`), 'utf8')).videos;
  assert.deepStrictEqual(vids.map((v) => [v.name, v.code, v.from, v.to, v.kind, v.include]),
    [['A1 redo', 'A1', 10, 1200, 'convo', true], ['B1 redo', 'B1', 1210, 2390, 'convo', true]]);
  c.select({ mc: shoot, label: made, source: 'folder' });
  assert.deepStrictEqual(c.snapshot().angleRoles, { 'Camera 1': 'wide', 'Camera 2': 'closeup', 'Camera 3': c.snapshot().angleRoles['Camera 3'] });
  assert.notStrictEqual(c.snapshot().angleRoles['Camera 3'], 'other', "the first run's roles were for other cameras");
  assert.strictEqual(fs.readdirSync(dir).map((n) => fs.readFileSync(path.join(dir, n), 'utf8')).join(), before, 'the first run is untouched');
  // again, and a redo of the redo: new names each time
  const two = c.headlessRedo({ label: 'Jason', project: 'P', videos: ['A1'] });
  assert.deepStrictEqual([two.made, two.headless.items[2].redo.names], ['Jason_A1_redo', ['A1 redo 2']]);
  const three = c.headlessRedo({ label: made, project: 'P', videos: ['A1 redo'] });
  assert.deepStrictEqual([three.made, three.headless.items[3].redo.names], ['Jason_A1_redo_2', ['A1 redo 3']]);
  console.log('✓ redo: two videos run again as their own shoot, same moments and codes, no slate read; the first run untouched; names never clash');
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
