'use strict';
// Pause/resume for both ingests. Offline: node scripts/test-ingest-pause.js
//  1. ATEM: pause mid-file drops the connection; resume reconnects and downloads
//     from the bytes already on disk (REST offset). Cancel mid-file deletes the half clip.
//  2. Card: a forked copy process holds while paused, then finishes verified.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');
const { ingestSessions } = require('../electron/workers/atem_ftp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-pause-'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Fake basic-ftp client serving `remote` bytes; writes slowly in 10-byte steps. */
function fakeFtp(remote, log) {
  return () => {
    let closed = false, tracker = null, overall = 0;
    return {
      get closed() { return closed; },
      trackProgress(fn) { tracker = fn || null; },
      async access() { log.push('connect'); },
      close() { closed = true; },
      async downloadTo(dest, remotePath, startAt = 0) {
        log.push(`download@${startAt}`);
        const data = remote[path.basename(remotePath)];
        const fd = fs.openSync(dest, startAt > 0 ? 'r+' : 'w');
        let pos = startAt, n = 0;
        try {
          while (pos < data.length) {
            if (closed) throw new Error('Client is closed');
            const len = Math.min(10, data.length - pos);
            fs.writeSync(fd, data, pos, len, pos);
            pos += len; n += len; overall += len;
            if (tracker) tracker({ bytes: n, bytesOverall: overall });
            await sleep(2);
          }
        } finally { fs.closeSync(fd); }
      },
    };
  };
}

async function atemPause() {
  const data = crypto.randomBytes(500);
  const log = [], events = [];
  const token = { canceled: false, paused: false };
  const sessions = [{ name: 'S1', ftpVideoPath: '/S1/Video ISO Files', files: [{ name: 'S1 CAM 1 01.mp4', size: data.length }] }];
  const done = ingestSessions('h', 21, sessions, tmp, { S1: 1 }, (e) => events.push(e), token,
    { makeClient: fakeFtp({ 'S1 CAM 1 01.mp4': data }, log), pollMs: 5 });
  await sleep(40);
  token.paused = true; token.interrupt();
  await sleep(60);
  const atPause = fs.statSync(path.join(tmp, 'S1', 'CAM 1', 'S1 CAM 1 01.mp4')).size;
  assert.ok(atPause > 0 && atPause < data.length, `partial on disk (${atPause})`);
  const bytesWhilePaused = events.filter(e => e.type === 'file-bytes').length;
  await sleep(60);
  assert.strictEqual(events.filter(e => e.type === 'file-bytes').length, bytesWhilePaused, 'no progress while paused');
  token.paused = false;
  const res = await done;
  assert.deepStrictEqual(res, { ok: true });
  assert.deepStrictEqual(log.slice(0, 2), ['connect', 'download@0']);
  assert.ok(log.includes(`download@${atPause}`), `resumed at ${atPause}: ${log}`);
  assert.ok(fs.readFileSync(path.join(tmp, 'S1', 'CAM 1', 'S1 CAM 1 01.mp4')).equals(data), 'file intact after resume');
  const lastBytes = events.filter(e => e.type === 'file-bytes').pop();
  assert.strictEqual(lastBytes.bytes, data.length, 'file progress counts from the resume point');
  assert.strictEqual(lastBytes.bytesTotal, data.length, 'copied bytes carry over connections');
  assert.ok(events.some(e => e.type === 'file-done'));
}

async function atemCancelMidFile() {
  const data = crypto.randomBytes(500);
  const token = { canceled: false, paused: false };
  const events = [];
  const sessions = [{ name: 'S2', ftpVideoPath: '/S2/Video ISO Files', files: [{ name: 'S2 CAM 1 01.mp4', size: data.length }] }];
  const done = ingestSessions('h', 21, sessions, tmp, { S2: 1 }, (e) => events.push(e), token,
    { makeClient: fakeFtp({ 'S2 CAM 1 01.mp4': data }, []), pollMs: 5 });
  await sleep(30);
  token.canceled = true; token.interrupt();
  assert.deepStrictEqual(await done, { ok: false, error: 'canceled' });
  assert.ok(!fs.existsSync(path.join(tmp, 'S2', 'CAM 1', 'S2 CAM 1 01.mp4')), 'half clip removed');
  assert.ok(!events.some(e => e.type === 'file-error'), 'cancel is not a file error');
}

async function cardPause() {
  const src = path.join(tmp, 'card.mov');
  const dest = path.join(tmp, 'nas');
  const size = 48 * 1024 * 1024;                       // 6 chunks
  const data = crypto.randomBytes(size);
  fs.writeFileSync(src, data);
  const child = fork(path.join(__dirname, '../electron/workers/card_ingest_copy.js'), [], { stdio: 'inherit' });
  const msgs = [];
  const finished = new Promise(r => child.on('message', (m) => { msgs.push({ ...m, t: Date.now() }); if (m.type === 'finished') r(m); }));
  child.send({ type: 'pause' });                       // pause before the first chunk
  child.send({ type: 'start', runId: 'r1', dest, files: [{ index: 0, src, name: 'card.mov', size, sample: 'x', mtimeMs: 0 }] });
  await sleep(600);
  assert.ok(!msgs.some(m => m.type === 'bytes'), 'no bytes copied while paused');
  child.send({ type: 'resume' });
  const fin = await finished;
  child.kill();
  assert.strictEqual(fin.canceled, false);
  const done = msgs.find(m => m.type === 'file-done');
  assert.ok(done && done.status === 'copied', JSON.stringify(msgs.filter(m => m.type !== 'bytes')));
  assert.ok(fs.readFileSync(done.destPath).equals(data), 'verified copy matches');
}

(async () => {
  await atemPause();
  await atemCancelMidFile();
  await cardPause();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ingest pause: ok');
})().catch((err) => { console.error(err); process.exit(1); });
