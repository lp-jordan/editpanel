'use strict';
/** Add new footage: a built shoot's videos found again with late clips, only the picked ones run (the real engine,
 *  a stand-in Prep, Whisper and Resolve):  node scripts/test-more-footage.js */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCutThrough } = require('../electron/workers/cut_through');
const { atemMissing } = require('../electron/workers/cut_through_headless');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-more-'));
(async () => {
  // lengths from real shoots, their clocks hours apart: Lee Jenkins 12-18 with and without "<Session> 2"; Frenzy's one long
  // recording, a camera that stopped part way; Jason Huggins, a card that stopped early
  const rows = (x) => Object.entries(x).flatMap(([cam, secs]) => secs.map((sec) => ({ cam: Number(cam), sec })));
  const lee = rows({ 1: [2422.6, 2242.4], 2: [2422.4, 2242.2], 3: [2422.9, 1741.7, 184.7] });
  assert.deepStrictEqual(atemMissing(lee, rows({ 1: [2422.5], 6: [2422.5] })), { n: 1, minutes: 37 });
  assert.strictEqual(atemMissing(lee, rows({ 1: [2422.5, 2242.2], 6: [2422.5, 2242.2] })), null);
  assert.strictEqual(atemMissing(rows({ 1: [5584.8], 4: [4378.9, 1193.2] }), rows({ 6: [5584.8] })), null);
  assert.strictEqual(atemMissing(rows({ 1: [1000, 200] }), rows({ 6: [1000] })), null, 'a short one is a test');
  assert.strictEqual(atemMissing(rows({ 1: [1000] }), rows({ 6: [3000] })), null, 'nothing matches: nothing to say');

  const [pipe, runs, shoot] = ['pipe', 'runs', 'Lee'].map((n) => path.join(TMP, n));
  for (const d of [pipe, runs, shoot]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(pipe, 'prepare_multicam.py'), '');
  fs.mkdirSync(path.join(shoot, 'CAM 1'));
  fs.writeFileSync(path.join(shoot, 'CAM 1', 'a.mov'), 'x');
  // the new ATEM folder starts 100 frames before the cameras did: every frame number moves by 100
  fs.writeFileSync(path.join(pipe, 'prepare_folder.py'), `import json, sys, os
a = dict(x.split("=", 1) for x in sys.argv[1:])
r = json.load(open(a["REDO"]))
d = r["day"]
assert d["atem"] == ["kept"]
d.update(label=a["LABEL"], multicam=a["LABEL"], source="folder", punch=None, angles=["Camera 1"], fps=24, audio_source="wav", notes=[], mics=[])
if r.get("scan"):
    d.update(scan=True, tc_start_sec=36000 - 100 / 24, length_sec=400, added=[{"name": "n", "from": 0, "to": 50}, {"name": "n2", "from": 4900, "to": 9600}],
      recordings=[{"from_sec": x / 24, "to_sec": y / 24} for x, y in ((100, 2100), (2500, 4500), (5000, 7000), (7200, 9000))])
else:
    d.update(tc_start_sec=36000, length_sec=400, recordings=[{"from_sec": 0, "to_sec": 400}], same_layout=True, only=r["videos"],
      mics=[{"angle": "Camera 1", "path": "a.wav", "from_sec": 0, "to_sec": 400, "name": "a"}])
json.dump(d, open(os.path.join(a["OUT_DIR"], "day_%s.json" % a["LABEL"]), "w"))
`);
  fs.writeFileSync(path.join(pipe, 'transcribe.py'), `import json, sys, os
out = [x for x in sys.argv if x.startswith("dir=")][0][4:]
open(os.path.join(out, "transcribed"), "w").write("1")
json.dump({"label": sys.argv[1], "mics": ["Camera 1"], "words": [{"mic": "Camera 1", "w": "x", "s": 24 * k, "e": 24 * k + 9, "own": True, "clear": True} for k in range(390)], "aligned": True}, open(os.path.join(out, "words_%s.json" % sys.argv[1]), "w"))
`);
  const dir = path.join(runs, 'P', 'Lee');
  fs.mkdirSync(dir, { recursive: true });
  const put = (n, x) => fs.writeFileSync(path.join(dir, `${n}_Lee.json`), JSON.stringify(x));
  put('day', { label: 'Lee', multicam: 'Lee', source: 'folder', folder: shoot, punch: null, angles: ['Camera 1'], fps: 24, frame_sec: [1, 24], atem: ['kept'],
    start_tc: '10:00:00:00', tc_start_sec: 36000, length_sec: 400, recordings: [], picture_clips: [], mics: [] });
  put('words', { label: 'Lee', mics: ['Camera 1'], words: Array.from({ length: 390 }, (_, k) => ({ mic: 'Camera 1', w: 'x', s: 24 * k, e: 24 * k + 9, own: true, clear: true })) });
  // the first run had no slate after A2, so everything later went into A2
  put('videos', { label: 'Lee', videos: [{ id: 'v01_A1', name: 'A1', code: 'A1', from: 0, to: 2000, include: true }, { id: 'v02_A2', name: 'A2', code: 'A2', from: 2400, to: 8900, include: true }] });
  const before = fs.readdirSync(dir).sort().map((n) => fs.readFileSync(path.join(dir, n), 'utf8')).join();
  const item = { folder: shoot, label: 'Lee', project: 'P', roles: {}, ltcChannel: 7, shiftFrames: 0, delivery: 'scripted', direction: '', status: 'ready', phase: 'plan',
    done: { wait: true, prep: true, plan: true }, result: {}, addedAt: 1, built: { ok: true, names: [], at: 1 } };
  let prefs = { cutThrough: { pipelineDir: pipe, wxPython: 'python3', runFolders: { P: runs }, headless: { items: [item, { ...item, label: 'Open', built: undefined }] } } };
  // LPOS's slate: a code right after each start
  const tc = (f) => { const s = Math.round(36000 + (f - 100) / 24); return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((x) => String(x).padStart(2, '0')).join(':'); };
  const notes = [['A1', 100], ['A2', 2500], ['A3', 5000], ['A4', 7200]].flatMap(([code, f]) => [
    { code: 'ATEM', note: 'Recording started', timestamp: tc(f), date: '2026-12-18' }, { code, timestamp: tc(f + 24), date: '2026-12-18' }]);
  const c = createCutThrough({
    sendWorkerRequest: async () => ({ data: { multicams: [], audio_timelines: [], lines: [] } }),
    broadcast: () => {}, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; },
    getLpos: () => ({ listProjects: async () => ({ projects: [{ projectId: 'x', name: 'Lee' }] }), getSlateNotes: async () => ({ notes }) }),
    pythonCmd: 'python3', desktopDir: path.join(TMP, 'desk'), filesDir: path.join(TMP, 'files'), packRoot: path.join(TMP, 'pack'), getPack: () => null
  });
  // the stand-in day has no date of its own
  const dayFile = path.join(pipe, 'prepare_folder.py');
  fs.writeFileSync(dayFile, fs.readFileSync(dayFile, 'utf8').replace('notes=[], mics', 'notes=[], shoot_date="2026-12-18", mics'));
  c.onProject('P');
  assert.throws(() => c.headlessMore({ label: 'Open', project: 'P' }), /isn't built yet/);
  const { made } = c.headlessMore({ label: 'Lee', project: 'P' });
  assert.strictEqual(made, 'Lee_new');
  assert.throws(() => c.headlessMore({ label: 'Lee', project: 'P' }), /already being looked at/);
  c.headlessRun({ label: made });
  await c.headlessWhenIdle();
  const get = () => c.snapshot().headless.items.find((x) => x.label === made);
  let it = get();
  assert.strictEqual(it.status, 'pick', `${it.status} ${it.phase} ${it.error}`);
  assert.deepStrictEqual(it.more.found.map((v) => [v.name, v.state, v.was || null, v.pick]),
    [['A1', 'built', null, false], ['A2', 'changed', 'A2', true], ['A3', 'changed', 'A2', true], ['A4', 'changed', 'A2', true]]);
  const sub = path.join(runs, 'P', made);
  assert.ok(!fs.existsSync(path.join(sub, 'transcribed')), 'finding the videos transcribes nothing');
  // Run leaves it alone until the editor picks
  c.headlessRun({});
  await c.headlessWhenIdle();
  assert.strictEqual(get().status, 'pick');
  assert.throws(() => c.headlessPick({ label: made, project: 'P', videos: [] }), /Pick the videos/);
  c.headlessPick({ label: made, project: 'P', videos: ['A2', 'A3'] });
  assert.deepStrictEqual(get().redo.names, ['A2 redo', 'A3']);
  c.headlessRun({ label: made });
  await c.headlessWhenIdle();
  it = get();
  assert.ok(it.phase === 'plan' && it.done.videos, `${it.status} ${it.phase} ${it.error}`);        // no Claude key here: it stops at Plan
  const vids = JSON.parse(fs.readFileSync(path.join(sub, `videos_${made}.json`), 'utf8')).videos;
  assert.deepStrictEqual(vids.map((v) => [v.name, v.code, v.from, v.to]), [['A2 redo', 'A2', 2400, 4400], ['A3', 'A3', 4900, 6900]], 'the first run\'s frames');
  assert.ok(fs.existsSync(path.join(sub, 'transcribed')));
  assert.strictEqual(fs.readdirSync(dir).sort().map((n) => fs.readFileSync(path.join(dir, n), 'utf8')).join(), before, 'the first run is untouched');
  console.log('✓ add new footage: videos found again free, built ones left alone, only the picked ones transcribed and planned; the first run untouched');
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
