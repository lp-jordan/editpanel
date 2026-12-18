'use strict';
/** A webinar in the background run, through the real engine, Prep (ffmpeg), place_cuts and Build script.
 *  Stand-ins: the transcript, Claude, Resolve. node scripts/test-webinar.js (python3 + ffmpeg) */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createCutThrough } = require('../electron/workers/cut_through');

const REPO = path.join(__dirname, '..');
const PY = process.env.CT_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const FF = require('ffmpeg-static');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-web-'));
const FPS = 24000 / 1001;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

// part 1: pre-roll + slides 1, 2 (said twice); part 2: slide 4. A flubbed first take on slide 1.
const SAID = [[2, 'Can you hear me?'], [10, 'Slide one, titled Curing.'], [14, 'Heat makes the the concrete strong.'], [20, 'Heat makes the concrete strong.'],
  [40, 'Slide two, titled Steam.'], [44, 'Steam keeps it wet.'], [66, 'Slide four, titled Questions.'], [70, 'Ask away now.']];
const words = SAID.flatMap(([sec, text]) => text.split(' ').map((w, k) => {
  const s = Math.round(sec * FPS) + k * 10;
  return { mic: 'Narrator', w, s, e: s + 8, own: true, a: 0.9 };
}));

const RESOLVE = `
import json, os, sys
class Clip:
    def __init__(s, path): s.path = path
    def GetClipProperty(s, k=None): return {"File Path": s.path}.get(k, "")
    def GetName(s): return os.path.basename(s.path)
class Folder:
    def __init__(s, name): s.name, s.subs, s.clips = name, [], []
    def GetName(s): return s.name
    def GetSubFolderList(s): return s.subs
    def GetClipList(s): return s.clips
class Item:
    def __init__(s, at, n, src): s.at, s.n, s.src = at, n, src
    def GetDuration(s): return s.n
    def GetStart(s): return s.at
    def GetEnd(s): return s.at + s.n
    def AddTransition(s, o): return True
class TL:
    def __init__(s, name): s.name, s.items, s.marks = name, [], []
    def GetName(s): return s.name
    def AddMarker(s, *a): s.marks.append(a[0]); return True
class Project:
    def __init__(s): s.tls, s.mp = [], MP(s)
    def GetName(s): return "P"
    def GetMediaPool(s): return s.mp
    def GetTimelineCount(s): return len(s.tls)
    def GetTimelineByIndex(s, i): return s.tls[i - 1]
    def SetCurrentTimeline(s, t): s.cur = t
    def GetSetting(s, k): return os.environ["RATE"]
class MP:
    def __init__(s, p): s.p, s.root = p, Folder("Master"); s.cur = s.root
    def GetRootFolder(s): return s.root
    def GetCurrentFolder(s): return s.cur
    def SetCurrentFolder(s, f): s.cur = f; return True
    def AddSubFolder(s, f, n): x = Folder(n); f.subs.append(x); return x
    def ImportMedia(s, ps):
        if os.environ.get("REFUSE"): return []
        c = [Clip(p) for p in ps]; s.cur.clips += c; return c
    def CreateEmptyTimeline(s, n): t = TL(n); s.p.tls.append(t); return t
    def DeleteTimelines(s, l): s.p.tls = [t for t in s.p.tls if t not in l]; return True
    def AppendToTimeline(s, infos):
        out = []
        for i in infos:
            n = i["endFrame"] - i["startFrame"]
            it = Item(sum(x.n for x in s.p.cur.items), n, [i["mediaPoolItem"].path, i["startFrame"], i["endFrame"]])
            s.p.cur.items.append(it); out.append(it)
        return out
class R:
    def __init__(s): s.p = Project()
    def GetVersionString(s): return "fake"
    def GetProjectManager(s): return s
    def GetCurrentProject(s): return s.p
r = R()
script, cfg = sys.argv[1], json.load(open(sys.argv[2]))
g = {"resolve": r, "__file__": script, **cfg}
import io, contextlib
buf = io.StringIO()
with contextlib.redirect_stdout(buf): exec(compile(open(script, encoding="utf-8").read(), script, "exec"), g)
def tree(f): return {"clips": [c.GetName() for c in f.clips], "subs": {x.name: tree(x) for x in f.subs}}
print(json.dumps({"lines": buf.getvalue().splitlines(), "bins": tree(r.p.mp.root),
  "tls": [{"name": t.name, "items": [x.src for x in t.items], "marks": len(t.marks)} for t in r.p.tls]}))
`;

(async () => {
  const pipe = path.join(TMP, 'pipe');
  const runs = path.join(TMP, 'runs');
  const src = path.join(TMP, 'Zoom é recordings');
  fs.cpSync(path.join(REPO, 'cut_through'), pipe, { recursive: true });
  for (const d of [runs, src]) fs.mkdirSync(d, { recursive: true });
  const one = path.join(src, 'Ben webinar.mp4');
  const two = path.join(src, 'part 2.wav');
  // the video is 30 fps: its sound must not be counted in video frames
  execFileSync(FF, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=300', '-t', '60.01', '-c:a', 'aac', one]);
  execFileSync(FF, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=400:sample_rate=48000', '-t', '20', two]);
  const stamp = fs.statSync(one).mtimeMs;
  fs.writeFileSync(path.join(TMP, 'words.json'), JSON.stringify(words));
  fs.writeFileSync(path.join(TMP, 'resolve.py'), RESOLVE);
  fs.writeFileSync(path.join(pipe, 'transcribe.py'), `import json, sys
label = sys.argv[1]; d = next(a[4:] for a in sys.argv if a.startswith("dir="))
day = json.load(open(f"{d}/day_{label}.json")); words = json.load(open(${JSON.stringify(path.join(TMP, 'words.json'))}))
n = int(day["length_sec"] * 24000 / 1001); db = [-70.0] * n
for w in words:
    for f in range(w["s"], w["e"] + 1): db[f] = -24.0
json.dump({"label": label, "mics": {"Narrator": {"start": 0, "db": db}}, "frame_sec": 1001 / 24000}, open(f"{d}/levels_{label}.json", "w"))
open(f"{d}/align_{label}.txt", "w").write("aligned\\n")
json.dump({"label": label, "multicam": label, "fps": day["fps"], "frame_sec": day["frame_sec"], "angles": [], "mics": ["Narrator"], "words": words, "unheard": [], "aligned": True}, open(f"{d}/words_{label}.json", "w"))
`);
  let prefs = { cutThrough: { pipelineDir: pipe, wxPython: PY, seqBin: 'SEQUENCES', runFolders: { P: runs } } };
  let requests = [];
  const api = { messages: { stream: () => { throw new Error('live call'); }, batches: {
    create: async (a) => { requests = a.requests; return { id: 'b1', processing_status: 'in_progress', request_counts: { processing: requests.length, succeeded: 0, errored: 0, canceled: 0, expired: 0 } }; },
    retrieve: async () => ({ processing_status: 'ended', ended_at: new Date().toISOString(), request_counts: { processing: 0, succeeded: requests.length, errored: 0, canceled: 0, expired: 0 } }),
    cancel: async () => ({}),
    results: async () => (async function* gen() {
      for (const r of requests) {
        const text = r.params.messages[0].content;
        const line = /(\d+) Heat/.exec(text);
        const answer = { removals: line ? [{ from: Number(line[1]), to: Number(line[1]) + 5, kind: 'retake', reason: 'said twice' }] : [], beats: [], notes: [] };
        yield { custom_id: r.custom_id, result: { type: 'succeeded', message: { model: r.params.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(answer) }],
          usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } } };
      }
    }())
  } } };
  api.beta = { messages: { stream: api.messages.stream } };
  const env = { RATE: '25' };
  let made = null;
  const c = createCutThrough({
    sendWorkerRequest: async (p) => {
      if (p.cmd === 'ct_list_multicams') return { data: { multicams: [], audio_timelines: [] } };
      if (p.cmd !== 'ct_run_step') return { data: {} };
      if (p.script !== 'build_narration.py') return { data: { lines: [`unexpected ${p.script}`], error: `unexpected ${p.script}` } };
      const cfg = path.join(TMP, 'cfg.json');
      fs.writeFileSync(cfg, JSON.stringify(p.settings));
      made = JSON.parse(execFileSync(PY, [path.join(TMP, 'resolve.py'), path.join(pipe, p.script), cfg], { encoding: 'utf8', env: { ...process.env, ...env } }));
      const bad = made.lines.find((l) => /STOPPED/.test(l));
      return { data: { lines: made.lines, error: bad || null } };
    },
    broadcast: () => {}, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; }, claudeClient: api,
    pythonCmd: PY, desktopDir: path.join(TMP, 'desk'), filesDir: path.join(TMP, 'files'), packRoot: path.join(TMP, 'pack'), getPack: () => null, ffmpegPath: FF
  });
  const it = (l = 'Ben') => c.snapshot().headless.items.find((x) => x.label === l);
  const build = async (l = 'Ben') => { c.headlessBuildAll({ labels: [l], project: 'P' }); while (c.snapshot().buildAll) await sleep(20); };
  c.onProject('P');
  await sleep(30);

  // the folder's recordings, in order, without an earlier run's own files
  fs.mkdirSync(path.join(src, 'runs', 'Old', 'SOUND'), { recursive: true });
  fs.writeFileSync(path.join(src, 'runs', 'Old', 'day_Old.json'), '{}');
  fs.writeFileSync(path.join(src, 'runs', 'Old', 'SOUND', '1 Ben.wav'), 'x');
  const sc = c.scanFolder({ folder: src });
  assert.deepStrictEqual([sc.recordings.map((r) => r.path), sc.files], [[one, two], 2]);
  const pdf = path.join(src, 'script.pdf');
  fs.writeFileSync(pdf, 'x');
  assert.throws(() => c.headlessAdd({ folder: src, webinar: { files: [] }, label: 'X', project: 'P' }), /Pick the recording/);
  assert.throws(() => c.headlessAdd({ folder: src, webinar: { files: [path.join(src, 'no.wav')] }, label: 'X', project: 'P' }), /not found/);
  assert.throws(() => c.headlessAdd({ folder: src, webinar: { files: [one], script: pdf }, label: 'X', project: 'P' }), /PDF|Word/i);
  // a saved run folder whose drive isn't connected: said as such, and the page offers Choose run folder
  prefs.cutThrough.runFolders.P = path.join(TMP, 'gone');
  assert.strictEqual(c.snapshot().settings.runFolderFound, false);
  assert.throws(() => c.headlessAdd({ folder: src, webinar: { files: [one] }, label: 'X', project: 'P' }), /Run folder not reachable: .*gone/);
  prefs.cutThrough.runFolders.P = runs;
  c.headlessAdd({ folder: src, webinar: { files: [one, two] }, label: 'Ben', project: 'P', direction: 'Keep the questions' });
  c.headlessRun();
  await c.headlessWhenIdle();
  assert.strictEqual(it().status, 'ready', it().error);
  assert.deepStrictEqual([it().result.videos, it().result.planned], [3, 3]);
  assert.ok(it().result.notes.some((n) => /^Slide 3 not said out loud/.test(n)), it().result.notes.join('|'));
  assert.ok(requests.every((r) => /Keep the questions/.test(JSON.stringify(r.params))), 'the direction reaches Claude');
  const run = it().runDir;
  const day = j(path.join(run, 'day_Ben.json'));
  assert.deepStrictEqual(day.mics.map((m) => path.basename(m.path)), ['1 Ben webinar.wav', 'part 2.wav'], 'a video gets a WAV, a WAV is used as it is');
  assert.strictEqual(fs.statSync(one).mtimeMs, stamp);
  const f2 = day.mics[1].from_sec * FPS;
  assert.ok(Math.abs(f2 - Math.round(f2)) < 1e-6 && Math.abs(day.mics[1].from_sec - 60) < 0.1, `part 2 starts on a whole frame: ${f2}`);
  console.log('✓ run: video + WAV → sound, transcript, one plan per slide said out loud (batch), with no Resolve');

  await build();
  assert.ok(it().built.ok, it().built.error);
  assert.deepStrictEqual(made.tls.map((t) => t.name), ['Slide 1 Curing (cut-through)', 'Slide 2 Steam (cut-through)', 'Slide 4 Questions (cut-through)']);
  assert.deepStrictEqual(made.bins.subs.FOOTAGE.subs.Ben.clips, ['1 Ben webinar.wav', 'part 2.wav']);
  // a 25 fps project: every kept word is inside a piece, in seconds of its own file; the first take is gone
  const inBuild = (w) => {
    const [a, b] = [w.s / FPS, w.e / FPS];
    const m = day.mics.find((x) => a >= x.from_sec && a < x.to_sec);
    return made.tls.some((t) => t.items.some(([p, x, y]) => p === m.path && x / 25 <= a - m.file_zero_sec + 0.021 && y / 25 >= b - m.file_zero_sec - 0.021));
  };
  const first = words.findIndex((w) => w.w === 'Heat');
  words.forEach((w, k) => assert.strictEqual(inBuild(w), !(k >= first && k <= first + 5), `${w.w} (${k})`));
  for (const t of made.tls) for (const [p, , y] of t.items) assert.ok(y / 25 <= day.mics.find((m) => m.path === p).to_sec - day.mics.find((m) => m.path === p).from_sec + 1e-3, 'past the end of the file');
  assert.ok(made.lines.every((l) => !/✗/.test(l)), made.lines.join('\n'));
  console.log('✓ build: files imported, one timeline per slide, cuts right in a 25 fps project');

  env.REFUSE = '1';
  await build();
  assert.ok(!it().built.ok && /didn't import/.test(it().built.error), it().built.error);
  delete env.REFUSE;
  assert.throws(() => c.headlessRedo({ label: 'Ben', project: 'P', videos: ['c01'] }), /webinar/);

  // Start over keeps the transcript (same sound) and plans again
  const wordsAt = fs.readFileSync(path.join(run, 'words_Ben.json'), 'utf8');
  const script = path.join(src, 'script.md');
  fs.writeFileSync(script, 'Chapter 1\nHeat makes the concrete strong.\n\nChapter 2\nSteam keeps it wet. Ask away now.\n');
  c.headlessAdd({ folder: src, webinar: { files: [one, two], script }, label: 'Scripted', project: 'P' });
  c.headlessRun({ label: 'Scripted' });
  await c.headlessWhenIdle();
  assert.strictEqual(it('Scripted').status, 'ready', it('Scripted').error);
  assert.ok(requests.some((r) => /Steam keeps it wet\. Ask away now\./.test(r.params.messages[0].content)), 'the script goes to Claude');
  c.headlessRun({ label: 'Scripted', restart: true });
  await c.headlessWhenIdle();
  assert.strictEqual(it('Scripted').status, 'ready', it('Scripted').error);
  assert.strictEqual(fs.readFileSync(path.join(run, 'words_Ben.json'), 'utf8'), wordsAt);
  console.log('✓ a script instead of slides; start over; Redo refused; a failed import says so');

  // built into another project whose saved run folder isn't there (a drive not connected): it takes the shoot's
  prefs.cutThrough.runFolders = { ...prefs.cutThrough.runFolders, Q: path.join(TMP, 'gone') };
  c.onProject('Q');
  await sleep(30);
  c.headlessBuildAll({ labels: ['Scripted'], project: 'Q' });
  while (c.snapshot().buildAll) await sleep(20);
  assert.ok(it('Scripted').built.ok, it('Scripted').built.error);
  assert.deepStrictEqual([it('Scripted').project, prefs.cutThrough.runFolders.Q], ['Q', runs]);
  c.onProject('P');
  await sleep(30);
  console.log('✓ Build into a project whose run folder is on a drive that is not there');

  c.headlessAdd({ folder: src, webinar: { files: [one, two] }, label: 'Again', project: 'P' });
  fs.rmSync(two);
  c.headlessRun({ label: 'Again' });
  await c.headlessWhenIdle();
  assert.ok(it('Again').status === 'failed' && /not found/.test(it('Again').error), it('Again').error);
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('all passed');
  process.exit(0);
})().catch((err) => { console.error(err, `(kept ${TMP})`); process.exit(1); });
