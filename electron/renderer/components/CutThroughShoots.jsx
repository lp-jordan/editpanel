/*
 * Cut-through screens (build plan step 8, mockup "Cut-through redesign", 2026-12-14):
 *   CtShoots     — your shoots: one card per background shoot, 7 stage bars, Build all
 *   CtNewShoot   — New cut-through: the footage, what's in it, audio (speakers), how to cut it
 *   CtShoot      — one shoot: Running (stage rows) → Results (ready to build) → Review (built)
 * The step-by-step page (CutThroughPage's classic view) stays one click away from each.
 * Globals from CutThroughPage.jsx: CT_DELIVERY, ctWhen, ctDuration, ctMoney.
 */

const CTS_STAGES = [
  ['wait', 'Ingest'], ['footage', 'Footage'], ['sync', 'Sync'], ['transcribe', 'Transcribe'],
  ['videos', 'Videos'], ['plan', 'Plan'], ['build', 'Build']
];

/** Sync only: Cameras and Mics are both Prep. */
const CTS_SYNC_STAGES = [['wait', 'Ingest'], ['cameras', 'Cameras'], ['mics', 'Mics'], ['build', 'Build']];

/** A webinar: only its sound is cut, one timeline per slide (or per chapter of its script). */
const CTS_WEBINAR_STAGES = [['wait', 'Recording'], ['prep', 'Sound'], ['transcribe', 'Transcribe'], ['videos', 'Slides'], ['plan', 'Plan'], ['build', 'Build']];
const ctsFile = (f) => String(f || '').split(/[\\/]/).pop();

/** Each stage of a shoot: done / run / need / fail / wait. Footage and Sync are both Prep.
 *  prepPhase: what Prep says it's doing (Sync only: the mixer comes after the cameras). */
function ctsStages(it, cur, buildAll, prepPhase) {
  const done = it.done || {};
  const live = cur && cur.label === it.label ? cur.phase : null;
  const phaseOf = (k) => (['footage', 'sync', 'cameras', 'mics'].includes(k) ? 'prep' : k);
  const onMics = /\bmics?\b|mixer/i.test(prepPhase || '');
  return (it.webinar ? CTS_WEBINAR_STAGES : it.syncOnly ? CTS_SYNC_STAGES : CTS_STAGES).map(([k, label]) => {
    const ph = phaseOf(k);
    let st = 'wait';
    if (k === 'build') {
      if (buildAll && buildAll.current === it.label) st = 'run';
      else if (it.built && it.built.ok) st = 'done';
      else if (it.built && !it.built.ok) st = 'fail';
    } else if (done[ph]) st = 'done';
    else if (live === ph) st = k === 'cameras' && onMics ? 'done' : k === 'mics' && !onMics ? 'wait' : 'run';
    else if ((it.status === 'approve' && ph === 'plan') || (it.status === 'pick' && ph === 'videos')) st = 'need';
    else if (it.status === 'planning' && ph === 'plan') st = 'run';
    else if (it.status === 'failed' && it.phase === ph) st = 'fail';
    return { k, label, st };
  });
}

/** The one-word state of a shoot (the pill). */
function ctsPill(it, cur, buildAll, pct, stage) {
  if (buildAll && buildAll.current === it.label) return ['Building', 'run'];
  if (it.finishedAt) return ['Done', 'done'];
  if (it.status === 'running' && cur && cur.label === it.label) {
    if (cur.phase === 'wait') return [it.waitForCards ? 'Ingesting' : 'Waiting for ingest', 'run'];
    const name = (cur.phase === 'transcribe' && { read: 'Reading audio', align: 'Aligning words', measure: 'Measuring audio' }[stage])
      || { prep: it.webinar ? 'Reading the recording' : 'Syncing', transcribe: 'Transcribing', videos: it.webinar ? 'Finding slides' : 'Finding videos', plan: 'Planning' }[cur.phase] || 'Working';
    return [pct != null ? `${name} · ${Math.round(pct)}%` : name, 'run'];
  }
  if (it.status === 'planning') return ['Planning', 'run'];
  if (it.status === 'approve') return ['Needs your OK', 'need'];
  if (it.status === 'pick') return ['Pick videos', 'need'];
  if (it.status === 'failed') return ['Stopped', 'fail'];
  if (it.status === 'ready' && it.built && it.built.ok) return [it.syncOnly ? 'Ready to cut' : 'Ready to review', 'done'];
  if (it.status === 'ready' && it.built) return ['Build failed', 'fail'];
  if (it.status === 'ready') return ['Ready to build', 'ready'];
  if (it.status === 'stopped') return ['Stopped', 'wait'];
  return ['Queued', 'wait'];
}

/** The line under a shoot card. */
function ctsDetail(it) {
  const r = it.result || {};
  if (it.status === 'failed' && it.error) return it.error;
  if (it.status === 'approve') return it.error || 'Plan needs your OK';
  if (it.status === 'pick') {
    const n = (it.more.found || []).filter((v) => v.pick).length;
    return n ? `${n} new or changed video${n === 1 ? '' : 's'}` : 'No new videos';
  }
  if (it.built && it.built.ok) {
    if (it.syncOnly) return `${it.built.multicam || it.label} · ${it.built.timeline || ''}`;
    const c = it.built.check;
    return `${it.built.videos} timeline${it.built.videos === 1 ? '' : 's'}${c ? ` · ${c.red} must fix · ${c.yellow} check · ${c.repeats} repeat` : ''}`;
  }
  if (it.built && it.built.error) return it.built.error;
  if (r.waiting && !(it.done && it.done.wait)) return `${r.waiting.files} files · ${r.waiting.gb} GB${r.waiting.cards ? '' : ` · still ${r.waiting.quietFor} min`}`;
  const bits = [];
  if (it.syncOnly && r.cameras) bits.push('Sync only', `${r.cameras.length} camera${r.cameras.length === 1 ? '' : 's'}`, `${r.mics.length} mic${r.mics.length === 1 ? '' : 's'}`);
  if (it.webinar) bits.push('Webinar');
  if (r.videos != null) bits.push(`${r.videos} ${it.webinar ? 'timeline' : 'video'}${r.videos === 1 ? '' : 's'}`);
  if (r.noCode) bits.push(`${r.noCode} with no code`);
  if (r.batch === 'sent') bits.push('batch sent');
  if (r.planned != null && it.status === 'ready') bits.push(`${r.planned} planned${r.failed ? ` · ${r.failed} failed` : ''}`);
  if (r.notes && r.notes.length) bits.push(`${r.notes.length} note${r.notes.length === 1 ? '' : 's'}`);
  return bits.join(' · ');
}

function CtsBars({ stages, pct }) {
  return (
    <div className="cts-bars" aria-label="Stages">
      {stages.map((s) => (
        <div key={s.k} className={`cts-bar is-${s.st}`}>
          <i>{s.st === 'run' && pct != null && <b style={{ width: `${Math.round(pct)}%` }} />}</i>
          <span>{s.label}</span>
        </div>
      ))}
    </div>
  );
}

/** "Worth a look" in topics; lines that differ only by clip / take / number fold into one. */
const CTS_NOTE_TOPICS = [
  ['Slate and videos', /slate|recording|video|no-code|J-?code|couldn't be planned/i],
  ['Mixer and sound', /^Take |mixer|A1|sound|track|\bch\b/i],
  ['Cameras', /camera|cam\b|card|ATEM|timecode|picture|clip|input|\.(mp4|mov|mxf)/i],
  ['Other', /./]
];
function ctsNoteGroups(notes) {
  const topics = CTS_NOTE_TOPICS.map(([name]) => ({ name, rows: [], n: 0 }));
  for (const note of notes) {
    const t = topics[CTS_NOTE_TOPICS.findIndex(([, re]) => re.test(note))];
    // the same note for many clips: drop the leading path / take, blur the numbers
    const tail = note.replace(/^(Take \S+|[^:]*[\\/][^:]*):\s*/, '');
    const key = tail.replace(/[+-]?\d+(\.\d+)?/g, '#');
    const row = t.rows.find((x) => x.key === key && tail !== note);
    if (row) { row.items.push(note); if (row.tail !== tail) row.tail = key.replace(/#/g, '…'); } else t.rows.push({ key, tail, items: [note] });
    t.n += 1;
  }
  return topics.filter((t) => t.n);
}

function CtsNotes({ notes }) {
  const groups = ctsNoteGroups(notes);
  const [open, setOpen] = React.useState({});
  const toggle = (k) => setOpen({ ...open, [k]: !open[k] });
  return (
    <section className="panel cts-notes">
      <h3 className="cts-h">Worth a look · {notes.length}</h3>
      {groups.map((g) => {
        const shut = open[g.name] == null ? g.n > 5 : !open[g.name];
        return (
          <div key={g.name} className="cts-note-group">
            <button type="button" className="cts-note-topic" aria-expanded={!shut} onClick={() => setOpen({ ...open, [g.name]: shut })}>
              <span className={`cts-chev${shut ? '' : ' is-open'}`}>›</span>{g.name}<span className="dim"> · {g.n}</span>
            </button>
            {!shut && g.rows.map((r) => (r.items.length < 3
              ? r.items.map((n, k) => <div key={r.key + k} className="cts-note">{n}</div>)
              : (
                <div key={r.key} className="cts-note">
                  <button type="button" className="cts-note-more" aria-expanded={Boolean(open[r.key])} onClick={() => toggle(r.key)}>
                    <span className={`cts-chev${open[r.key] ? ' is-open' : ''}`}>›</span>{r.items.length} × {r.tail}
                  </button>
                  {open[r.key] && <div className="cts-note-items">{r.items.map((n, k) => <div key={k}>{n}</div>)}</div>}
                </div>
              ))).flat()}
          </div>
        );
      })}
    </section>
  );
}

/** The engine step behind a shoot's live stage (Footage / Sync = Prep; Build = Build all), or null. */
function ctsLiveStep(it, ct, headless, buildAll) {
  const cur = headless && headless.current;
  if (buildAll && buildAll.current === it.label) return { key: 'build', st: ct.steps.build };
  if (!cur || cur.label !== it.label || it.status !== 'running') return null;
  const run = ct.bg;                                  // the background run's own steps (Build's are ct.steps)
  if (!run || run.label !== it.label) return null;
  if (cur.phase === 'videos' && run.slateRead) return { key: 'videos', slate: run.slateRead };
  const st = run.steps[cur.phase];
  return st && st.status === 'running' ? { key: cur.phase, st } : null;
}

/** What it's doing now, how long it's been, about how long is left. */
function CtsNow({ it, ct, headless, buildAll, now }) {
  const live = ctsLiveStep(it, ct, headless, buildAll);
  if (!live) return null;
  if (live.slate) {
    const p = live.slate;
    return <CtProgress text={p.phase ? `Reading the slate · ${p.phase}` : 'Reading the slate'} startedAt={p.startedAt} pct={p.bar != null ? p.bar : null} now={now} />;
  }
  const est = ct.bg && ct.bg.estimate;
  const eta = live.key === 'transcribe' && est && est.day && est.day.transcribeMin ? est.day.transcribeMin * 60000 : null;
  return ctStepProgress(live.st, now, eta);
}

/** The part of Transcribe it's in (read / align / measure), or null. */
function ctsSubStage(headless, steps) {
  const cur = headless && headless.current;
  const st = cur && steps && steps[cur.phase];
  return (st && st.status === 'running' && st.progress && st.progress.stage) || null;
}

/** Live progress of the step the background run is on (Prep, Transcribe, Plan report a bar). */
function ctsPct(headless, steps) {
  const cur = headless && headless.current;
  const st = cur && steps && ['prep', 'transcribe', 'plan'].includes(cur.phase) ? steps[cur.phase] : null;
  const p = st && st.status === 'running' ? (st.progress || {}) : null;
  return p ? (p.overall ?? p.bar ?? null) : null;
}

/** What Prep says it's doing right now, or null. */
function ctsPrepPhase(headless, steps) {
  const cur = headless && headless.current;
  const st = cur && cur.phase === 'prep' && steps && steps.prep;
  return (st && st.status === 'running' && st.progress && st.progress.phase) || null;
}

/** The run still has this one (a planned / stopped shoot is free while others run). */
function ctsHeld(it, headless) {
  return Boolean(headless && headless.running) && !it.finishedAt && !['ready', 'approve', 'pick', 'failed', 'stopped'].includes(it.status);
}

/** It stopped part way (or hasn't run): Continue keeps every finished step. */
function ctsCanResume(it) {
  return !it.built && ['failed', 'stopped', 'queued', 'waiting', 'planning'].includes(it.status);
}

/** Why a shoot can't be opened or built in the project that's open, or undefined. One that isn't built goes to
 *  whichever project is open; a built one stays in its own. */
function ctsElsewhere(it, project) {
  if (!project) return 'Open a project in Resolve';
  if (it.project === project) return undefined;
  if (it.built && it.built.ok) return `Built in ${it.project}`;
  return it.status === 'planning' ? 'When its plans are back' : undefined;
}

/** What can be done with a shoot right now: the right-click menu on the list. `act` = the page's actions. */
function ctsActions(it, { headless, buildAll, project, busy, act }) {
  const held = ctsHeld(it, headless);
  const building = Boolean(buildAll && buildAll.labels && buildAll.labels.includes(it.label));
  const free = !held && !building;
  const built = Boolean(it.built && it.built.ok);
  const elsewhere = ctsElsewhere(it, project);
  const here = !elsewhere;
  return [
    { label: 'Open', run: () => act.open(it) },
    it.status === 'approve' && { label: `Approve ${ctMoney((it.result || {}).estimate)}`, run: () => act.approve(it) },
    it.status === 'ready' && free && !built && { label: project ? `Build in ${project}` : 'Build', disabled: busy || Boolean(buildAll) || !here, title: elsewhere, run: () => act.build(it) },
    it.status === 'running' && { label: 'Stop the run', run: () => act.stop() },
    free && ctsCanResume(it) && { label: 'Continue', disabled: busy && !(headless && headless.running), run: () => act.resume(it) },
    free && !it.built && { label: 'Start over', disabled: busy && !(headless && headless.running), run: () => act.startOver(it) },
    free && !it.syncOnly && !(it.more && it.more.scan) && { label: 'Step by step', disabled: busy || Boolean(buildAll) || !here, title: elsewhere, run: () => act.stepByStep(it) },
    '-',
    { label: 'Open footage folder', run: () => act.openFolder(it.folder) },
    it.runDir && { label: 'Open run folder', run: () => act.openFolder(it.runDir) },
    '-',
    it.finishedAt ? { label: 'Move back to shoots', run: () => act.finish(it, false) }
      : free && { label: 'Mark as done', run: () => act.finish(it, true) },
    (free || it.status === 'queued') && { label: 'Remove from the list', run: () => act.remove(it) }
  ].filter(Boolean).filter((x, k, l) => x !== '-' || (k < l.length - 1 && l[k + 1] !== '-'));
}

/** A menu at the pointer. Closes on a click elsewhere, Escape, scroll or resize; arrow keys move in it. */
function CtsContextMenu({ at, items, label, onClose }) {
  const ref = React.useRef(null);
  const [pos, setPos] = React.useState({ left: at.x, top: at.y });
  React.useLayoutEffect(() => {
    const r = ref.current.getBoundingClientRect();
    setPos({ left: Math.max(8, Math.min(at.x, window.innerWidth - r.width - 8)), top: Math.max(8, Math.min(at.y, window.innerHeight - r.height - 8)) });
    const first = ref.current.querySelector('button:not(:disabled)');
    if (first) first.focus({ preventScroll: true });
  }, [at.x, at.y]);
  React.useEffect(() => {
    const away = (e) => { if (ref.current && !ref.current.contains(e.target)) onClose(); };
    const key = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const list = [...ref.current.querySelectorAll('button:not(:disabled)')];
      const k = list.indexOf(document.activeElement);
      list[(k + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length].focus();
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key, true);
    window.addEventListener('scroll', onClose, true);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', onClose, true);
      window.removeEventListener('resize', onClose);
    };
  }, []);
  return ReactDOM.createPortal(
    <div ref={ref} className="ct-menu-list cts-context" role="menu" aria-label={label} style={pos}>
      {items.map((it, k) => (it === '-' ? <div key={`-${k}`} className="cts-menu-line" role="separator" /> : (
        <button key={it.label} type="button" role="menuitem" className="ct-menu-item" disabled={it.disabled} title={it.title}
          onClick={() => { onClose(); it.run(); }}>{it.label}</button>
      )))}
    </div>, document.body);
}

// ── 2 · your shoots ─────────────────────────────────────────────────────────────────────────

function CtShoots({ headless, steps, buildAll, project, busy, error, live, act, onNew, onOpen, onBuildAll, onRun, onStop, onStepByStep }) {
  const all = (headless && headless.items) || [];
  const items = all.filter((it) => !it.finishedAt);
  const finished = all.filter((it) => it.finishedAt).sort((a, b) => b.finishedAt - a.finishedAt);
  const [showDone, setShowDone] = React.useState(false);
  const [menu, setMenu] = React.useState(null);              // { x, y, key }
  const keyOf = (it) => `${it.project}/${it.label}`;
  const menuIt = menu && all.find((it) => keyOf(it) === menu.key);
  const running = Boolean(headless && headless.running);
  const cur = headless && headless.current;
  const pct = ctsPct(headless, steps);
  const stage = ctsSubStage(headless, steps);
  const toBuild = items.filter((it) => it.status === 'ready' && !(it.built && it.built.ok));
  const waiting = items.filter((it) => ['queued', 'stopped', 'failed', 'waiting'].includes(it.status));
  const openMenu = (e, it) => {
    e.preventDefault();
    // from the keyboard (Menu key / Shift+F10) there's no pointer: under the card's name
    const r = e.currentTarget.getBoundingClientRect();
    setMenu(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY, key: keyOf(it) } : { x: r.left + 18, y: r.top + 44, key: keyOf(it) });
  };
  const closeMenu = () => setMenu(null);
  return (
    <div className="cts-page">
      <div className="cts-head">
        <h2 className="section-title">Cut-through</h2>
        <span className="tag ct-beta">Beta</span>
        <span className="cts-grow" />
        {buildAll && <span className="dim">Building {buildAll.current} · {buildAll.done + 1} of {buildAll.total}</span>}
        {running
          ? <CtsIconButton icon="stop" label="Stop" onClick={onStop} />
          : waiting.length > 0 && <CtsIconButton icon="play" label={waiting.some((it) => it.status !== 'queued') ? 'Continue' : 'Run'} onClick={onRun} />}
        <CtsIconButton icon="steps" label="Step by step" onClick={onStepByStep} />
        {!buildAll && toBuild.length > 0 && (
          <button type="button" className="btn ghost" disabled={busy || !project} title={project ? undefined : 'Open a project in Resolve'}
            onClick={onBuildAll}>Build all {toBuild.length}{project ? ` in ${project}` : ''}</button>
        )}
        <CtsIconButton icon="plus" label="New cut-through" primary onClick={onNew} />
      </div>
      {error && <div className="notice error">{error}</div>}
      {!all.length && <div className="cts-empty dim">No shoots yet</div>}
      <div className="cts-list">
        {items.map((it) => {
          const [pill, tone] = ctsPill(it, cur, buildAll, it.status === 'running' ? pct : null, stage);
          return (
            <button key={keyOf(it)} type="button" className={`cts-card is-${tone}`} onClick={() => onOpen(it)} onContextMenu={(e) => openMenu(e, it)}>
              <div className="cts-card-top">
                <div className="cts-card-name">
                  <span className="cts-name">{it.label}</span>
                  <span className="cts-where" title={it.folder}>{it.built && it.built.ok ? `${it.project} · ` : ''}{it.folder}</span>
                </div>
                <span className={`cts-pill is-${tone}`}>{pill}</span>
              </div>
              <CtsBars stages={ctsStages(it, cur, buildAll, ctsPrepPhase(headless, steps))} pct={it.status === 'running' ? pct : null} />
              <span className={`cts-detail${it.status === 'failed' ? ' is-fail' : ''}`}>
                {(live && live(it)) || ctsDetail(it)}
              </span>
            </button>
          );
        })}
      </div>
      {finished.length > 0 && (
        <div className="cts-done">
          <button type="button" className="cts-note-topic" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>
            <span className={`cts-chev${showDone ? ' is-open' : ''}`}>›</span>Done<span className="dim"> · {finished.length}</span>
          </button>
          {showDone && finished.map((it) => (
            <button key={keyOf(it)} type="button" className="cts-card cts-done-row" onClick={() => onOpen(it)} onContextMenu={(e) => openMenu(e, it)}>
              <span className="cts-name">{it.label}</span>
              <span className="cts-where cts-grow" title={it.folder}>{it.built && it.built.ok ? it.project : ''}</span>
              <span className="dim">{ctWhen(it.finishedAt)}</span>
            </button>
          ))}
        </div>
      )}
      {menuIt && <CtsContextMenu key={`${menu.x},${menu.y}`} at={menu} label={menuIt.label} onClose={closeMenu}
        items={ctsActions(menuIt, { headless, buildAll, project, busy, act })} />}
    </div>
  );
}

// ── 3 · New cut-through ─────────────────────────────────────────────────────────────────────

const CTS_SPEAKERS = [['4', 'Camera 2'], ['5', 'Camera 3'], ['6', 'Camera 4']];   // the usual setup

/** Small icon buttons for moving around the cut-through screens (title + aria-label carry the word). */
const CTS_ICONS = {
  back: <path d="M15 18l-6-6 6-6" />,
  plus: <path d="M12 5v14M5 12h14" />,
  steps: <><path d="M9 6h11M9 12h11M9 18h11" /><path d="M4 6h.01M4 12h.01M4 18h.01" /></>,
  play: <path d="M7 5l11 7-11 7z" />,
  stop: <rect x="6" y="6" width="12" height="12" rx="1.5" />,
  trash: <><path d="M4 7h16M10 11v6M14 11v6" /><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" /></>,
  folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  more: <><circle cx="5" cy="12" r="1.2" /><circle cx="12" cy="12" r="1.2" /><circle cx="19" cy="12" r="1.2" /></>,
  queue: <><path d="M4 6h16M4 12h16M4 18h10" /><path d="M17 16l3 2-3 2z" /></>,
  gear: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></>
};
function CtsIconButton({ icon, label, onClick, disabled, primary, small, active, ...rest }) {
  return (
    <button type="button" className={`cts-icon-btn${primary ? ' is-primary' : ''}${small ? ' is-small' : ''}${active ? ' is-active' : ''}`} aria-label={label} title={label}
      disabled={disabled} onClick={onClick} {...rest}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill={['play', 'stop', 'more'].includes(icon) ? 'currentColor' : 'none'} stroke="currentColor"
        strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{CTS_ICONS[icon]}</svg>
    </button>
  );
}

function CtNewShoot({ project, runFolder, runFolderFound = true, onChooseRunFolder, onAdd, onBack, onMulticam, error: addError }) {
  const api = window.cutThroughAPI;
  const [folder, setFolder] = React.useState('');
  const folderRef = React.useRef('');
  const [scan, setScan] = React.useState(null);
  const [probe, setProbe] = React.useState(null);           // the mixer takes: solo / conversation (null = checking)
  const [probing, setProbing] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [label, setLabel] = React.useState('');
  const [ltc, setLtc] = React.useState(7);
  const [speakers, setSpeakers] = React.useState(CTS_SPEAKERS.map(([t, c]) => ({ track: t, cam: c })));
  const [atemLost, setAtemLost] = React.useState(null);        // camera recordings with no ATEM recording
  const [auto, setAuto] = React.useState(CTS_SPEAKERS);      // what Prep would choose by itself
  const [speakersOpen, setSpeakersOpen] = React.useState(false);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const [shift, setShift] = React.useState(0);
  const [delivery, setDelivery] = React.useState('scripted');
  const [direction, setDirection] = React.useState('');
  const [start, setStart] = React.useState('now');
  const [make, setMake] = React.useState('full');            // full cut / sync only / webinar
  const [noMixer, setNoMixer] = React.useState('');           // 'camera': a camera's own sound will do (else Prep stops without mixer or ATEM audio)
  const syncOnly = make === 'sync';
  const webinar = make === 'webinar';
  const [recs, setRecs] = React.useState([]);                // the webinar's files, in the folder's order
  const [script, setScript] = React.useState(null);
  const toLabel = (name) => name.replace(/[^A-Za-z0-9_-]+/g, '_');
  async function pickScript() {
    const r = await api.pickScript();
    if (!r.ok) setError(r.error);
    else if (r.data) setScript(r.data);
  }
  async function pick() {
    const r = await window.dialogAPI.pickFolder();
    if (!r || r.canceled) return;
    setFolder(r.folderPath);
    folderRef.current = r.folderPath;
    setNoMixer('');
    setLabel(toLabel(r.folderPath.split(/[\\/]/).filter(Boolean).pop() || ''));
    setProbe(null);
    const res = await api.scanFolder(r.folderPath);
    if (!res.ok) { setError(res.error); setScan(null); return; }
    setError(null);
    setScan(res.data);
    const list = res.data.recordings || [];
    setRecs(list.length === 1 ? [list[0].path] : []);
    const shoot = Object.keys(res.data.cameras).length || Object.keys(res.data.atem || {}).length || res.data.takes;
    setMake((m) => (!shoot && list.length ? 'webinar' : m === 'webinar' ? 'full' : m));
    if (res.data.channels.length && !res.data.channels.includes(7)) setLtc(res.data.channels[res.data.channels.length - 1]);
    setStart(res.data.copying ? 'ingest' : 'now');
    setAtemLost(null);
    api.checkAtem(r.folderPath).then((g) => { if (g.ok && folderRef.current === r.folderPath) setAtemLost(g.data); });
    if (res.data.takes && api.probeAudio) {
      setProbing(true);
      const p = await api.probeAudio(r.folderPath);
      setProbing(false);
      setProbe(p && p.ok ? p.data : { failed: true });
      const on12 = p && p.ok && p.data.speakerTracks.join() === '1,2';       // two people on the solo mics
      const rows = on12 ? [['1', 'Camera 2'], ['2', 'Camera 3'], ['none', 'Camera 4']] : CTS_SPEAKERS;
      setAuto(rows);
      setSpeakers(rows.map(([t, c]) => ({ track: t, cam: c })));
    }
  }
  const cams = scan ? Object.keys(scan.cameras).map(Number).filter((n) => [1, 2, 3, 4].includes(n)).sort((a, b) => a - b) : [];
  const atem = scan ? Object.keys(scan.atem || {}).map(Number).sort((a, b) => a - b) : [];
  const usual = speakers.every((s, k) => s.track === auto[k][0] && s.cam === auto[k][1]);
  const known = probe && !probe.failed;
  // what the mixer holds decides what's asked: speakers only for conversations, delivery only for solos
  const hasConvo = !known || probe.convo > 0;
  // a full cut with no mixer audio for this shoot (not copied in yet?): the ATEM's mix is used, else a camera's sound if picked
  const mixerMissing = Boolean(scan && make === 'full' && (!scan.takes || (known && probe.shoot === 0)));
  const hasSolo = !known || probe.solo > 0 || mixerMissing;      // no mixer: one track, cut as a solo
  const mixerLine = !scan || !scan.takes ? 'No mixer takes'
    : probing ? `${scan.takes} take${scan.takes === 1 ? '' : 's'} · checking the tracks…`
      : known ? [
        probe.timecode ? `${probe.shoot} take${probe.shoot === 1 ? '' : 's'} this shoot`
          : `${probe.shoot} take${probe.shoot === 1 ? '' : 's'}, no timecode${Object.keys(scan.atem || {}).length ? ': placed by sound' : ''}`,
        probe.other ? `${probe.other} older on the card, left out` : null,
        probe.solo ? `${probe.solo} solo` : null,
        probe.convo ? `${probe.convo} conversation` : null
      ].filter(Boolean).join(' · ')
        : `${scan.takes} take${scan.takes === 1 ? '' : 's'}`;
  const found = scan ? [
    ...[1, 2, 3, 4].filter((n) => cams.includes(n) || atem.includes(n)).map((n) => [
      `Camera ${n}`,
      cams.includes(n) ? `${scan.cameras[n]} clip${scan.cameras[n] === 1 ? '' : 's'}${atem.includes(n) ? `, ATEM Camera ${n} behind it` : ''}` : `No card · ATEM Camera ${n}`,
      cams.includes(n) ? 'Card' : 'ATEM only', cams.includes(n) ? 'ok' : 'info']),
    ['Slate', scan.cameras[6] || atem.includes(6) ? 'ATEM Camera 6' : 'No Camera 6 · LPOS slate log only', scan.cameras[6] || atem.includes(6) ? 'Found' : 'Missing',
      scan.cameras[6] || atem.includes(6) ? 'ok' : 'warn'],
    ...(atemLost ? [['ATEM', `No recording for ${atemLost.n} of the cameras' (${atemLost.minutes} min) · second folder?`, 'Check', 'warn']] : []),
    ['Mixer', mixerLine, scan.takes ? 'Found' : 'None', scan.takes ? 'ok' : 'warn'],
    ...(scan.leftOut || []).map((d) => [d, 'A separate shoot', 'Left out', 'info']),
    ...(scan.copying ? [['Copying', `${scan.copying} file${scan.copying === 1 ? '' : 's'} still copying`, 'Wait', 'warn']] : [])
  ] : [];
  // speaker rows → the run's roles: mixer channel → the camera on that person
  const roles = usual || !hasConvo ? {} : Object.fromEntries(speakers.filter((s) => s.track && s.track !== 'none').map((s) => [s.track, s.cam]));
  const audioPicked = !mixerMissing || atem.length > 0 || noMixer || start === 'ingest';
  const ready = Boolean(scan && (!webinar || recs.length) && label && project && runFolder && runFolderFound && audioPicked);
  const soloTracks = known ? [...new Set(probe.takes.filter((t) => t.kind === 'solo' && (t.timecode || probe.other === 0)).flatMap((t) => t.live))].sort((a, b) => a - b) : [];
  return (
    <div className="cts-page cts-narrow">
      <div className="cts-head">
        <CtsIconButton icon="back" label="Shoots" onClick={onBack} />
        <h2 className="section-title">New cut-through</h2>
      </div>

      <section className="panel cts-section">
        <h3 className="cts-h">1 · Where's the footage?</h3>
        <div className="cts-choice">
          <button type="button" className="cts-choice-btn is-on" onClick={pick}>A folder</button>
          <button type="button" className="cts-choice-btn" onClick={onMulticam}>A multicam in Resolve</button>
        </div>
        {folder && <code className="cts-path" title={folder}>{folder}</code>}
        {scan && (
          <label className="cts-field">Name
            <input className="settings-input" type="text" value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
        )}
        {error && <div className="notice error">{error}</div>}
      </section>

      {scan && (
        <section className="panel cts-section">
          <h3 className="cts-h">2 · What to make</h3>
          <div className="cts-choice is-three">
            {[['full', 'Full cut'], ['sync', 'Sync only'], ['webinar', 'Webinar']].map(([k, t]) => (
              <button key={k} type="button" className={`cts-choice-btn${make === k ? ' is-on' : ''}`} aria-pressed={make === k} onClick={() => setMake(k)}>{t}</button>
            ))}
          </div>
        </section>
      )}

      {scan && webinar && (
        <>
          <section className="panel cts-section">
            <h3 className="cts-h">3 · Recording</h3>
            {!scan.recordings.length && <span className="dim">No audio or video in this folder</span>}
            {scan.recordings.map((f) => (
              <label key={f.path} className="cts-line cts-pick">
                <input type="checkbox" checked={recs.includes(f.path)}
                  onChange={(e) => setRecs(scan.recordings.map((x) => x.path).filter((x) => (x === f.path ? e.target.checked : recs.includes(x))))} />
                <span className="cts-line-detail" title={f.path}>{f.name}</span>
                {recs.length > 1 && recs.includes(f.path) && <span className="cts-tag is-ok">Part {recs.indexOf(f.path) + 1}</span>}
                <span className="dim">{f.bytes >= 1e9 ? `${(f.bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(f.bytes / 1e6))} MB`}</span>
              </label>
            ))}
            {scan.copying > 0 && <span className="dim">{scan.copying} file{scan.copying === 1 ? '' : 's'} still copying</span>}
          </section>

          <section className="panel cts-section">
            <h3 className="cts-h">4 · Timelines</h3>
            <div className="cts-choice">
              <button type="button" className={`cts-choice-btn${script ? '' : ' is-on'}`} aria-pressed={!script} onClick={() => setScript(null)}>One per slide said out loud</button>
              <button type="button" className={`cts-choice-btn${script ? ' is-on' : ''}`} aria-pressed={Boolean(script)} onClick={pickScript}>One per chapter of a script</button>
            </div>
            {script && <code className="cts-path" title={script}>{script}</code>}
            <label className="cts-field">Direction (optional)
              <textarea className="settings-input" rows={2} value={direction} onChange={(e) => setDirection(e.target.value)} />
            </label>
          </section>
        </>
      )}

      {scan && !webinar && (
        <>
          <section className="panel cts-section">
            <h3 className="cts-h">3 · What's in it</h3>
            {found.map(([what, detail, tag, tone]) => (
              <div key={what} className="cts-line">
                <span className="cts-line-what">{what}</span>
                <span className="cts-line-detail">{detail}</span>
                <span className={`cts-tag is-${tone}`}>{tag}</span>
              </div>
            ))}
          </section>

          {mixerMissing && !scan.takes && (
            <section className="panel cts-section">
              <h3 className="cts-h">4 · Audio</h3>
              <div className="cts-line">
                <span className="cts-line-what">Mixer</span>
                <span className="cts-line-detail">{atem.length > 0 && !noMixer ? 'No mixer audio · ATEM mix, no separate mics' : 'No mixer audio'}</span>
                <span className="cts-tag is-warn">Missing</span>
              </div>
              <div className="cts-choice">
                <button type="button" className={`cts-choice-btn${noMixer === 'camera' ? ' is-on' : ''}`} aria-pressed={noMixer === 'camera'}
                  onClick={() => setNoMixer(noMixer === 'camera' ? '' : 'camera')}>Use camera sound</button>
              </div>
            </section>
          )}

          {scan.takes > 0 && (
            <section className="panel cts-section">
              <h3 className="cts-h">4 · Audio</h3>
              {syncOnly && (
                <div className="cts-line">
                  <span className="cts-line-what">Mics</span>
                  <span className="cts-line-detail">Every track with sound</span>
                </div>
              )}
              {!syncOnly && hasSolo && known && (
                <div className="cts-line">
                  <span className="cts-line-what">Solo</span>
                  <span className="cts-line-detail">Camera 1{soloTracks.length ? ` · mic on track ${soloTracks.join(' or ')}` : ''}</span>
                </div>
              )}
              {!syncOnly && hasSolo && known && cams.includes(1) && (
                <div className="cts-line">
                  <span className="cts-line-what">Close-up</span>
                  <span className="cts-line-detail">
                    Camera 1 punched in on {probe.convo > 0 ? `Camera ${[5, 7, 8, 9].find((n) => !cams.includes(n) && !atem.includes(n))}` : 'Camera 2'}
                    {probe.convo === 0 && (cams.includes(2) || atem.includes(2)) ? ` · the Camera 2 card moves to Camera 3${cams.includes(3) ? ', the Camera 3 card to Camera 5' : ''}` : ''}
                  </span>
                </div>
              )}
              {!syncOnly && hasConvo && (
                <>
                  <div className="cts-line">
                    <span className="cts-line-what">Speakers</span>
                    <span className="cts-line-detail">{speakers.filter((s) => s.track !== 'none').map((s, k) => `${k + 1}: track ${s.track}, ${s.cam}`).join(' · ')}</span>
                    {usual && <span className="cts-tag is-ok">{auto === CTS_SPEAKERS ? 'Usual setup' : 'Checked by picture'}</span>}
                    <button type="button" className="btn small ghost" onClick={() => setSpeakersOpen(!speakersOpen)}>{speakersOpen ? 'Done' : 'Change'}</button>
                  </div>
                  {speakersOpen && (
                    <div className="cts-speakers">
                      {speakers.map((s, k) => (
                        <div key={k} className="cts-speaker">
                          <span className="cts-line-what">Speaker {k + 1}</span>
                          <label className="cts-mini">Track
                            <select className="settings-input cts-input-sm" value={s.track}
                              onChange={(e) => setSpeakers(speakers.map((x, j) => (j === k ? { ...x, track: e.target.value } : x)))}>
                              {[...new Set([s.track, ...scan.channels.map(String), '4', '5', '6'])].filter((t) => t !== 'none' && t !== String(ltc)).map((t) => <option key={t} value={t}>{t}</option>)}
                              <option value="none">None</option>
                            </select>
                          </label>
                          <label className="cts-mini">Camera
                            <select className="settings-input cts-input-sm" value={s.cam}
                              onChange={(e) => setSpeakers(speakers.map((x, j) => (j === k ? { ...x, cam: e.target.value } : x)))}>
                              {[1, 2, 3, 4].map((n) => <option key={n} value={`Camera ${n}`}>{n}</option>)}
                            </select>
                          </label>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
              {mixerMissing && (
                <div className="cts-choice">
                  <button type="button" className={`cts-choice-btn${noMixer === 'camera' ? ' is-on' : ''}`} aria-pressed={noMixer === 'camera'}
                    onClick={() => setNoMixer(noMixer === 'camera' ? '' : 'camera')}>Use camera sound</button>
                </div>
              )}
              <div className="cts-line">
                <span className="cts-line-what">Timecode</span>
                <span className="cts-line-detail">Track {ltc}{Number(shift) ? ` · mics moved ${shift} frame${Math.abs(Number(shift)) === 1 ? '' : 's'}` : ''}</span>
                <button type="button" className="btn small ghost" onClick={() => setMoreOpen(!moreOpen)}>{moreOpen ? 'Done' : 'Change'}</button>
              </div>
              {moreOpen && (
                <div className="cts-speaker">
                  <label className="cts-mini">Track
                    <select className="settings-input cts-input-sm" value={ltc} onChange={(e) => setLtc(Number(e.target.value))}>
                      {[...new Set([ltc, ...scan.channels])].map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </label>
                  <label className="cts-mini">Mic delay (frames)
                    <input className="settings-input cts-input-sm" type="number" value={shift} onChange={(e) => setShift(e.target.value)} />
                  </label>
                </div>
              )}
            </section>
          )}

          <section className="panel cts-section">
            <h3 className="cts-h">{scan.takes > 0 || mixerMissing ? '5' : '4'} · {syncOnly ? 'When' : 'How to cut it'}</h3>
            <div className="cts-two">
              {!syncOnly && hasSolo && (
                <label className="cts-field">Solo delivery
                  <select className="settings-input" value={delivery} onChange={(e) => setDelivery(e.target.value)}>
                    {CT_DELIVERY.filter(([k]) => k !== 'convo').map(([k, t]) => <option key={k} value={k}>{t}</option>)}
                  </select>
                </label>
              )}
              <label className="cts-field">Start
                <select className="settings-input" value={start} onChange={(e) => setStart(e.target.value)}>
                  <option value="now">Now, the footage is in</option>
                  <option value="ingest">When copying stops</option>
                </select>
              </label>
            </div>
            {!syncOnly && (
              <label className="cts-field">Direction (optional)
                <textarea className="settings-input" rows={2} value={direction} onChange={(e) => setDirection(e.target.value)} />
              </label>
            )}
          </section>
        </>
      )}

      {addError && <div className="notice error">{addError}</div>}
      <div className="cts-foot">
        <span className="dim cts-grow">
          {!project ? 'Open a Resolve project first' : !runFolder ? `No run folder for ${project}`
            : !runFolderFound ? `Run folder not reachable: ${runFolder}`
              : !audioPicked ? 'No mixer or ATEM audio: copy it in, or use camera sound' : ''}
        </span>
        {project && (!runFolder || !runFolderFound) && <button type="button" className="btn ghost" onClick={onChooseRunFolder}>Choose run folder</button>}
        <button type="button" className="btn primary" disabled={!ready || (probing && make === 'full')}
          onClick={() => onAdd(webinar ? { folder, webinar: { files: recs, script }, label, project, direction, waitForIngest: false } : { folder, label, project, syncOnly, roles: syncOnly ? {} : roles, ltcChannel: ltc, shiftFrames: Number(shift) || 0,
            delivery: hasSolo && !syncOnly ? delivery : '', direction: syncOnly ? '' : direction, noMixer: mixerMissing ? noMixer : '',
            waitForIngest: start === 'ingest' })}>Start</button>
      </div>
    </div>
  );
}

// ── 4–6 · one shoot: Running → Results → Review ─────────────────────────────────────────────

function ctsStageDetail(it, k, buildAll) {
  const r = it.result || {};
  const done = it.done || {};
  switch (k) {
    case 'prep':
      return done.prep && r.lengthMin ? ctDuration(r.lengthMin * 60000) : '';
    case 'wait':
      if (it.webinar) return it.webinar.files.map(ctsFile).join(', ');
      if (r.waiting) return `${r.waiting.files} files · ${r.waiting.gb} GB${done.wait ? '' : r.waiting.cards ? ' · cards copying' : ` · still ${r.waiting.quietFor} min`}`;
      return it.waitForIngest === false ? 'Footage already in' : '';
    case 'footage':
      return done.prep ? `${r.noLtc ? `${r.noLtc} mixer take${r.noLtc === 1 ? '' : 's'} not this shoot · ` : ''}audio: ${r.audio || '—'}` : '';
    case 'sync':
      return done.prep ? `${r.skips ? `${r.skips} mixer skip${r.skips === 1 ? '' : 's'} · ` : ''}${(r.notes || []).filter((n) => !/slate|no-code|couldn't be planned/i.test(n)).length} note(s)` : '';
    case 'cameras':
      return r.cameras ? `${r.cameras.join(', ')}${r.lengthMin ? ` · ${ctDuration(r.lengthMin * 60000)}` : ''}` : '';
    case 'mics':
      return r.mics ? `${r.mics.join(', ') || 'None'}${r.skips ? ` · ${r.skips} mixer skip${r.skips === 1 ? '' : 's'}` : ''}` : '';
    case 'transcribe':
      return done.transcribe ? 'Done' : '';
    case 'videos':
      if (it.webinar) return r.videos != null ? `${r.videos} timeline${r.videos === 1 ? '' : 's'}` : '';
      return r.videos != null ? `${r.videos} recording${r.videos === 1 ? '' : 's'}${r.noCode ? ` · ${r.noCode} named no-code_…` : ''}` : '';
    case 'plan':
      if (it.status === 'approve') return it.error || 'Needs your OK';
      if (r.batch === 'sent') return `Batch sent${r.estimate != null ? ` · about ${ctMoney(r.estimate)}` : ''}`;
      if (it.status === 'running' && it.phase === 'plan') return 'Pricing the batch';
      return r.planned != null ? `${r.planned} of ${r.videos} planned${r.failed ? ` · ${r.failed} failed` : ''}` : '';
    case 'build':
      if (buildAll && buildAll.current === it.label) return 'Building in Resolve';
      if (it.built && it.built.ok) return it.syncOnly ? ctWhen(it.built.at) : `${it.built.videos} timelines · ${ctWhen(it.built.at)}`;
      if (it.built) return it.built.error || 'Failed';
      return 'In Resolve, when you are ready';
    default:
      return '';
  }
}

const CTS_STATE_WORD = { done: 'Done', run: 'Working', need: 'Needs you', fail: 'Stopped', wait: 'Not yet' };

/** Add new footage: the videos found with it, next to what's built. The ones it touches start ticked. */
function CtsPick({ rows, disabled, onPick }) {
  const [on, setOn] = React.useState(rows.filter((v) => v.pick).map((v) => v.name));
  return (
    <section className="panel cts-section">
      <div className="cts-review-head">
        <h3 className="cts-h cts-grow">Videos</h3>
        <button type="button" className="btn small" disabled={disabled || !on.length} onClick={() => onPick(on)}>Cut{on.length ? ` ${on.length}` : ''}</button>
      </div>
      <div className="cts-vlist">
        {rows.map((v) => (
          <div key={v.name} className={`cts-vrow${v.state === 'built' || v.state === 'out' ? ' is-out' : ''}`}>
            <label className={`cts-vname cts-pick${v.code ? ' cts-vcode' : ''}`}>
              <input type="checkbox" checked={on.includes(v.name)}
                onChange={(e) => setOn(e.target.checked ? [...on, v.name] : on.filter((n) => n !== v.name))} />{v.name}
            </label>
            <span className="dim">{v.was && v.was !== v.name ? `Was in ${v.was}` : ''}</span>
            <span className="dim">{ctDuration(v.minutes * 60000)}</span>
            <span className={v.state === 'new' ? 'cts-ok' : 'dim'}>{{ built: 'Built', out: 'Left out', changed: 'Changed', new: 'New' }[v.state]}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function CtShoot({ it, ct, headless, buildAll, project, busy, error, now, onBack, onRun, onStartOver, onStop, onApprove, onBuild, onChooseRunFolder, onStepByStep, onLoadVideos, onRedo, onMore, onPick, onFinish, onRemove }) {
  const [redo, setRedo] = React.useState(null);              // the videos picked to redo, by name (null = not picking)
  const running = Boolean(headless && headless.running);
  const cur = headless && headless.current;
  // the run still has this one (a planned / stopped shoot is free while others run)
  const held = ctsHeld(it, headless);
  const pct = it.status === 'running' ? ctsPct(headless, ct.bg && ct.bg.steps) : null;
  const stages = ctsStages(it, cur, buildAll, ctsPrepPhase(headless, ct.bg && ct.bg.steps));
  const r = it.result || {};
  const built = it.built && it.built.ok;
  const isReady = it.status === 'ready' && !built;
  const elsewhere = ctsElsewhere(it, project);
  const here = !elsewhere;
  const loaded = ct.label === it.label && ct.source === 'folder' && ct.videos;
  const videos = loaded ? (ct.videos.videos || []) : [];
  const [pill, tone] = ctsPill(it, cur, buildAll, pct, ctsSubStage(headless, ct.bg && ct.bg.steps));
  const notes = r.notes || [];
  const redoButtons = redo ? (
    <>
      <button type="button" className="btn small ghost" onClick={() => setRedo(null)}>Cancel</button>
      <button type="button" className="btn small" disabled={!redo.length || (busy && !running)}
        onClick={() => { onRedo(redo); setRedo(null); }}>Redo{redo.length ? ` ${redo.length}` : ''}</button>
    </>
  ) : it.webinar ? null : (
    <>
      {built && !it.redo && <button type="button" className="btn small ghost" disabled={busy && !running} onClick={onMore}>Add new footage</button>}
      <button type="button" className="btn small ghost" onClick={() => setRedo([])}>Redo videos</button>
    </>
  );
  const redoName = (v, cls = '') => (redo ? (
    <label className={`cts-vname cts-pick${cls}`}>
      <input type="checkbox" checked={redo.includes(v.name)}
        onChange={(e) => setRedo(e.target.checked ? [...redo, v.name] : redo.filter((n) => n !== v.name))} />{v.name}
    </label>
  ) : <span className={`cts-vname${cls}`}>{v.name}</span>);

  return (
    <div className="cts-page">
      <div className="cts-head">
        <CtsIconButton icon="back" label="Shoots" onClick={onBack} />
        <h2 className="section-title cts-grow" title={it.folder}>{it.label}</h2>
        <span className={`cts-pill is-${tone}`}>{pill}</span>
        {held && <CtsIconButton icon="stop" label="Stop the run" onClick={onStop} />}
        {!held && !buildAll && ctsCanResume(it) && <CtsIconButton icon="play" label="Continue" disabled={busy && !running} onClick={onRun} />}
        {!held && !buildAll && !it.syncOnly && !(it.more && it.more.scan) && (
          <CtsIconButton icon="steps" label={here ? 'Step by step' : `Step by step: ${elsewhere}`} disabled={busy || !here} onClick={onStepByStep} />
        )}
        {it.status === 'approve' && r.estimate != null && (
          <button type="button" className="btn primary" onClick={onApprove}>Approve {ctMoney(r.estimate)}</button>
        )}
        {it.status === 'ready' && !buildAll && (
          <button type="button" className={`btn ${built ? 'ghost' : 'primary'}`} disabled={busy || !here} title={elsewhere}
            onClick={onBuild}>{built ? 'Build again' : project ? `Build in ${project}` : 'Build'}</button>
        )}
        {!held && !buildAll && <CtMenu items={[!it.built && { label: 'Start over', disabled: busy && !running, onClick: onStartOver },
          !(it.built && it.built.ok) && project && onChooseRunFolder && { label: `Choose run folder for ${project}`, disabled: busy, onClick: onChooseRunFolder }]} />}
      </div>
      {error && <div className="notice error">{error}</div>}

      {(it.status === 'running' || (buildAll && buildAll.current === it.label)) && (
        <section className="panel cts-section"><CtsNow it={it} ct={ct} headless={headless} buildAll={buildAll} now={now} /></section>
      )}

      {/* Running (and the record of every step afterwards) */}
      {(it.syncOnly || (!isReady && !built && it.status !== 'pick')) && (
        <section className="panel cts-stages">
          {stages.map((s) => (
            <div key={s.k} className={`cts-stage is-${s.st}`}>
              <span className="cts-dot" />
              <span className="cts-stage-name">{s.label}</span>
              <span className="cts-stage-detail">{s.st === 'fail' && it.status === 'failed' && it.error && !['sync', 'mics', 'build'].includes(s.k) ? it.error : ctsStageDetail(it, s.k, buildAll)}</span>
              <span className="cts-stage-state">
                {CTS_STATE_WORD[s.st]}
                <i>{s.st === 'run' && <b style={{ width: `${pct != null ? Math.round(pct) : 100}%` }} />}</i>
              </span>
            </div>
          ))}
        </section>
      )}

      {/* Results: ready to build */}
      {!it.syncOnly && (isReady || built) && (
        <div className="cts-tiles">
          <div className="panel cts-tile"><span className="cts-tile-label">{it.webinar ? 'Recording' : 'Footage'}</span>
            <span className="cts-tile-big">{r.waiting ? `${r.waiting.files} files` : '—'}</span>
            <span className="cts-tile-small">{r.waiting ? `${r.waiting.gb} GB` : ''}</span></div>
          {it.webinar ? <div className="panel cts-tile"><span className="cts-tile-label">Length</span>
            <span className="cts-tile-big">{r.lengthMin ? ctDuration(r.lengthMin * 60000) : '—'}</span><span className="cts-tile-small" /></div> : (
          <div className="panel cts-tile"><span className="cts-tile-label">Audio</span>
            <span className="cts-tile-big">{r.audio === 'wav' ? 'Mixer' : r.audio ? String(r.audio) : '—'}</span>
            <span className="cts-tile-small">{r.skips ? `${r.skips} skip${r.skips === 1 ? '' : 's'}` : 'No skips'}</span></div>)}
          <div className="panel cts-tile"><span className="cts-tile-label">{it.webinar ? 'Timelines' : 'Videos'}</span>
            <span className="cts-tile-big">{r.videos ?? '—'}</span>
            <span className="cts-tile-small">{it.webinar ? '' : r.noCode ? `${r.noCode} with no code` : 'All coded'}</span></div>
          <div className="panel cts-tile"><span className="cts-tile-label">{built ? 'Marks' : 'Plans'}</span>
            <span className="cts-tile-big">{built ? (it.webinar ? 'In Resolve' : it.built.check ? `${it.built.check.red} must fix` : '—') : `${r.planned ?? 0} ready`}</span>
            <span className="cts-tile-small">{built ? (it.built.check ? `${it.built.check.yellow} check · ${it.built.check.repeats} repeat` : '')
              : `${r.failed ? `${r.failed} failed · ` : ''}${r.estimate != null ? `batch · ${ctMoney(r.estimate)}` : 'batch'}`}</span></div>
        </div>
      )}

      {it.status === 'pick' && <CtsPick key={it.label} rows={it.more.found || []} disabled={busy && !running} onPick={onPick} />}

      {notes.length > 0 && <CtsNotes notes={notes} />}

      {/* Sync only: what Build made */}
      {it.syncOnly && built && (
        <section className="panel cts-section">
          <h3 className="cts-h">Built {ctWhen(it.built.at)}{it.built.took ? ` · ${ctDuration(it.built.took)}` : ''}</h3>
          <div className="cts-line">
            <span className="cts-line-what">Multicam</span>
            <span className="cts-line-detail">{it.built.multicam}{r.mics && r.mics.length
              ? (Object.keys(it.built.micAngles || {}).length
                ? ` · ${Object.entries(it.built.micAngles).map(([ch, a]) => (a === `Mic ${ch}` ? a : `Mic ${ch} is ${a}`)).join(', ')}` : ' · cameras only') : ''}</span>
          </div>
          <div className="cts-line">
            <span className="cts-line-what">Timeline</span>
            <span className="cts-line-detail">{it.built.timeline}{r.mics && r.mics.length ? ` · ${r.mics.join(', ')}` : ''}</span>
          </div>
        </section>
      )}

      {/* Review: built */}
      {!it.syncOnly && built && (
        <section className="panel cts-section">
          <div className="cts-review-head">
            <h3 className="cts-h cts-grow">Built {ctWhen(it.built.at)}{it.built.took ? ` · ${ctDuration(it.built.took)}` : ''}</h3>
            {!it.webinar && <span className="cts-legend"><i className="is-red" /> must fix <i className="is-yellow" /> check <i className="is-purple" /> repeat</span>}
            {redoButtons}
          </div>
          {((it.built.check && it.built.check.videos) || (it.built.names || []).map((v) => ({ name: v.name }))).map((v) => (
            <div key={v.name} className="cts-vrow cts-vrow--review">
              {redoName(v)}
              <span className="cts-marks">
                {v.red ? <b className="is-red">{v.red}</b> : null}
                {v.yellow ? <b className="is-yellow">{v.yellow}</b> : null}
                {v.repeats ? <b className="is-purple">{v.repeats}</b> : null}
                {it.webinar ? null : v.red == null ? <span className="dim">Not checked</span> : !v.red && !v.yellow && !v.repeats ? <span className="dim">Clean</span> : null}
              </span>
            </div>
          ))}
        </section>
      )}

      {/* Results: the videos (read from the shoot's run folder) */}
      {!it.syncOnly && (isReady || it.status === 'approve' || it.status === 'planning') && (
        <section className="panel cts-section">
          <div className="cts-review-head">
            <h3 className="cts-h cts-grow">{it.webinar ? 'Timelines' : 'Videos'}</h3>
            {!loaded && <button type="button" className="btn small ghost" disabled={busy || held || !here}
              title={elsewhere} onClick={onLoadVideos}>Show</button>}
            {loaded && isReady && redoButtons}
          </div>
          {loaded && (
            <div className="cts-vlist">
              {videos.map((v) => (
                <div key={v.id} className={`cts-vrow${v.include ? '' : ' is-out'}`}>
                  {redoName(v, v.code ? ' cts-vcode' : '')}
                  <span className="dim">{v.kind === 'convo' ? 'Conversation' : v.kind === 'narration' ? 'Narration' : 'Solo'}{v.delivery && !['convo', 'narration'].includes(v.delivery) ? ` · ${(CT_DELIVERY.find(([k]) => k === v.delivery) || [, v.delivery])[1]}` : ''}</span>
                  <span className="dim">{v.minutes != null ? ctDuration(v.minutes * 60000) : ''}</span>
                  <span className={v.plan && v.plan.status === 'planned' ? 'cts-ok' : v.plan && v.plan.status === 'failed' ? 'cts-fail' : 'dim'}>
                    {!v.include ? 'Left out' : v.plan && v.plan.status === 'planned' ? 'Planned' : v.plan && v.plan.status === 'failed' ? 'Failed' : v.plan && v.plan.status === 'queued' ? 'In the batch' : 'Not planned'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <div className="cts-foot">
        <span className="dim cts-grow cts-where" title={it.folder}>{built ? `${it.project} · ` : ''}{it.folder}</span>
        {!held && !buildAll && <button type="button" className="btn small ghost" onClick={onFinish}>{it.finishedAt ? 'Move back to shoots' : 'Mark as done'}</button>}
        {!held && !buildAll && <CtsIconButton icon="trash" label="Remove from the list" onClick={onRemove} />}
      </div>
    </div>
  );
}
