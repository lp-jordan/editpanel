/**
 * CutThroughPage — Cut-through (beta): a day multicam → AI rough cuts.
 *
 * Front end for electron/workers/cut_through.js, which runs the cut_through/ pipeline. All run
 * state lives in the main process and arrives on cutThroughAPI.onUpdate, so leaving the page
 * never stops a run. Copy stays minimal: labels, empty states, errors.
 *
 * Layout (cleanup plan, docs/cut-through-audit-2026-11-11.md Part 3):
 *   Source (multicam · label · run folder)
 *   1 Prep · 2 Transcribe · 3 Videos · 4 Plan · 5 Build      ← the run, one primary button on the page
 *   Review: Check · Compare                                    ← after the build, shared timeline picker
 *   Settings (Advanced inside)
 * Colours carry one meaning each: gold = the next action, blue = running, green = done,
 * amber = needs a look / out of date, red = failed. Plain facts are plain text, not tags.
 *
 * Props:
 *   connected — Resolve connection (boolean)
 */
const CT_RUN = ['prep', 'transcribe', 'plan', 'build'];          // engine steps whose results feed the next

function ctDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

function ctWhen(ts) {
  const d = new Date(ts);
  return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
}

function ctMoney(x) {
  return Number.isFinite(x) ? `$${x < 10 ? x.toFixed(2) : x.toFixed(0)}` : '';
}

/** A batch still points at this label's transcript (prepared, at Anthropic, or ended and not collected). */
function ctBatchWaiting(vids) {
  const b = vids && vids.batch;
  return Boolean(b && (['draft', 'in_progress', 'canceling'].includes(b.status) || (b.status === 'ended' && !b.collected)));
}

/** Videos or section. A waiting batch keeps the label in videos, where its Discard / Cancel / Collect live
 *  (the switch is locked while it waits, so section mode would hide them with no way back). */
function ctPlanMode(picked, vids) {
  if (ctBatchWaiting(vids)) return 'videos';
  return picked || (vids && vids.active ? 'videos' : 'section');
}

/** "Done · 4m 12s", "Failed · Nov 9 3:30 PM", … for an engine step. */
function ctStatusText(st, now) {
  if (!st) return '';
  const took = st.earlier ? ctWhen(st.finishedAt) : ctDuration(st.finishedAt - st.startedAt);
  switch (st.status) {
    case 'running': return `Running · ${ctDuration(now - st.startedAt)}`;
    case 'done': return `Done · ${took}`;
    case 'failed': return `Failed · ${took}`;
    case 'canceled': return `Canceled · ${took}`;
    default: return '';
  }
}

const CT_DELIVERY = [['scripted', 'Scripted'], ['free', 'Free talk'], ['stage', 'Stage'], ['convo', 'Conversation']];
const CT_ROLE_LABEL = { wide: 'Wide', closeup: 'Close-up', slider: 'Slider', side: 'Side', other: 'Other' };

/** One progress line for everything that runs: phase · elapsed · time left, and a bar
 *  (determinate when there is a %). `eta` (ms) is a known total; otherwise it's worked out from %. */
function CtProgress({ text, startedAt, pct, eta, now }) {
  const elapsed = startedAt ? now - startedAt : null;
  let left = null;
  if (pct != null && pct >= 5 && pct < 100 && elapsed > 20000) left = (elapsed * (100 - pct)) / pct;
  else if (eta && elapsed != null && eta > elapsed) left = eta - elapsed;
  return (
    <div className="ct-progress">
      <div className="ct-progress-text">
        <span className="ct-progress-phase">{text}{elapsed != null ? <span className="dim"> · {ctDuration(elapsed)}</span> : null}</span>
        <span className="dim">{left != null ? `≈ ${ctDuration(left)} left` : ''}{pct != null ? `${left != null ? ' · ' : ''}${Math.round(pct)}%` : ''}</span>
      </div>
      <div className={`run-progress-track${pct == null ? ' is-indeterminate' : ''}`}>
        <div className="run-progress-fill" style={{ width: `${pct == null ? 100 : pct || 0}%` }} />
      </div>
    </div>
  );
}

/** A running engine step's progress as a CtProgress. */
function ctStepProgress(st, now, eta) {
  const p = st.progress || {};
  const pct = p.bar != null ? p.bar : p.overall;
  const text = p.phase || (p.angle ? `${p.angle} · audio ${p.mic}/${p.mics} · ${(p.doneMin || 0).toFixed(1)}/${(p.totalMin || 0).toFixed(1)} min` : 'Starting');
  return <CtProgress text={text} startedAt={p.phaseAt || st.startedAt} pct={pct == null ? null : pct} eta={eta} now={now} />;
}

function CtReport({ lines, live }) {
  const ref = React.useRef(null);
  React.useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines && lines.length, live]);
  if (!lines || lines.length === 0) return null;
  return <pre ref={ref} className={`ct-report${live ? ' live' : ''}`}>{lines.join('\n')}</pre>;
}

/** One labelled row of a step's facts / options. Top level so typing in a row's input never remounts it. */
function CtRow({ label, children }) {
  return (
    <>
      <div className="ct-grid-label">{label}</div>
      <div className="ct-grid-value">{children}</div>
    </>
  );
}

/** "⋯" menu for a step's secondary actions: [{ label, onClick, disabled }]. */
function CtMenu({ items }) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef(null);
  React.useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const list = items.filter(Boolean);
  if (!list.length) return null;
  return (
    <div className="ct-menu" ref={ref}>
      <button type="button" className={`btn small ghost ct-menu-btn${open ? ' is-active' : ''}`} aria-haspopup="menu" aria-expanded={open}
        aria-label="More" onClick={() => setOpen(!open)}>⋯</button>
      {open && (
        <div className="ct-menu-list" role="menu">
          {list.map((it) => (
            <button key={it.label} type="button" role="menuitem" className="ct-menu-item" disabled={it.disabled}
              onClick={() => { setOpen(false); it.onClick(); }}>{it.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * One step of the run. Finished steps fold to their header (click the title to open); the running
 * step, the next step and anything failed or out of date stay open.
 */
function CtStep({ n, title, status, statusText, need, actions, menu, progress, errors, report, open, onToggle, children }) {
  const foldable = typeof onToggle === 'function';
  const hasBody = progress || (errors && errors.length) || report || (open && children);
  return (
    <section className={`panel ct-step is-${status}${n == null ? ' is-sub' : ''}`}>
      <div className="ct-step-head">
        {n != null && <span className={`ct-step-badge is-${status}`}>{status === 'done' ? '✓' : n}</span>}
        {foldable ? (
          <button type="button" className="ct-step-titles ct-step-toggle" aria-expanded={open} onClick={onToggle}>
            <h3 className="ct-step-title">{title}</h3>
            <span className="ct-step-status">{need || statusText}</span>
            <span className={`ct-chevron${open ? ' is-open' : ''}`} aria-hidden="true">›</span>
          </button>
        ) : (
          <div className="ct-step-titles">
            <h3 className="ct-step-title">{title}</h3>
            <span className="ct-step-status">{need || statusText}</span>
          </div>
        )}
        <div className="ct-step-actions">
          {actions}
          {menu && <CtMenu items={menu} />}
        </div>
      </div>
      {hasBody && (
        <div className="ct-step-body">
          {progress}
          {(errors || []).map((e, k) => <div key={k} className="notice error">{e}</div>)}
          {open && children}
          {report}
        </div>
      )}
    </section>
  );
}

/** This machine's readiness: scripts, transcription pack, GPU, Claude key. Shown only while
 *  something is missing or an install is running; the pack's own row lives in Settings. */
function CtSetup({ ct, now, onInstall, onCancel, onTest, onOpenSettings }) {
  const su = ct.setup || {};
  const set = ct.settings;
  const inst = su.installing;
  const avail = su.available;
  const pack = set.pack;
  const update = Boolean(pack && avail && avail.version !== pack.version);
  const noPython = !pack && !set.wxPythonFound;
  const noGpu = Array.isArray(su.gpus) && su.gpus.length === 0;
  const testFailed = su.test && su.test.ok === false;
  if (!(noPython || noGpu || !set.scriptsFound || !set.claudeKey || (inst && (inst.phase || inst.error)) || testFailed || update)) return null;
  const sizeGb = avail && avail.bytes ? ` (${(avail.bytes / 1e9).toFixed(1)} GB)` : '';
  return (
    <section className="panel ct-step is-attention">
      <div className="ct-step-head"><h3 className="ct-step-title">Setup</h3></div>
      <div className="ct-grid">
        {!set.scriptsFound && <CtRow label="Scripts"><span className="tag danger">Not found: {set.pipelineDir}</span></CtRow>}
        {(noPython || update || inst || testFailed) && (
          <CtRow label="Transcription">
            {inst && inst.phase ? (
              <div className="ct-grow-block">
                <CtProgress text={inst.phase} startedAt={null} pct={inst.bar != null ? inst.bar : inst.overall} now={now} />
                <button type="button" className="btn small danger" onClick={onCancel}>Cancel</button>
              </div>
            ) : (
              <>
                {noPython && <span className="tag warning">Not installed</span>}
                {update && <span className="dim">{pack.version} → {avail.version}</span>}
                {(noPython || update) && (
                  <button type="button" className="btn small" disabled={!avail || Boolean(ct.busy)} onClick={onInstall}>
                    {update ? 'Update' : 'Install'}{sizeGb}
                  </button>
                )}
                {!avail && su.availableError && <span className="tag danger">{su.availableError}</span>}
                {testFailed && <button type="button" className="btn small ghost" onClick={onTest}>Test again</button>}
              </>
            )}
            {inst && inst.error && <div className="notice error">{inst.error}</div>}
            {testFailed && <CtReport lines={su.test.lines || []} live={false} />}
          </CtRow>
        )}
        {noGpu && <CtRow label="GPU"><span className="tag warning">No NVIDIA GPU found</span></CtRow>}
        {!set.claudeKey && (
          <CtRow label="Claude key">
            <span className="tag warning">Not set</span>
            <button type="button" className="btn small ghost" onClick={onOpenSettings}>Add key</button>
          </CtRow>
        )}
      </div>
    </section>
  );
}

/** "Never cut from X to Y" for one multicam (Jordan 2026-11-10). Checks are shared with the main
 *  process (electron/shared/angle_rules.js), which refuses a set that fails them. */
function AngleRulesDialog({ mc, angles, roles, rules, busy, error, onSave, onCancel }) {
  const [no, setNo] = React.useState(() => new Set(rules));
  const [both, setBoth] = React.useState(true);
  const AR = window.AngleRules;
  const key = (a, b) => `${a}>${b}`;
  const res = AR ? AR.check(angles, [...no], roles) : { errors: [], warnings: [] };
  const short = (a) => a.replace(/^Camera\s+/i, 'Cam ');
  function toggle(a, b) {
    const next = new Set(no);
    const on = !next.has(key(a, b));
    for (const k of [key(a, b), ...(both ? [key(b, a)] : [])]) (on ? next.add(k) : next.delete(k));
    setNo(next);
  }
  return (
    <div className="export-picker-overlay ct-dialog-overlay" role="dialog" aria-modal="true" aria-label="Angle rules">
      <div className="export-picker ct-dialog ct-rules-dialog">
        <header className="export-picker-head">
          <h3>Angle rules{mc ? ` · ${mc}` : ''}</h3>
        </header>
        <div className="export-picker-body">
          <div className="ct-rules-grid" style={{ gridTemplateColumns: `max-content repeat(${angles.length}, 52px)` }}>
            <div className="ct-rules-corner dim">From ↓ To →</div>
            {angles.map((b) => (
              <div key={b} className="ct-rules-head">{short(b)}<span className="dim">{CT_ROLE_LABEL[roles[b]] || ''}</span></div>
            ))}
            {angles.map((a) => (
              <React.Fragment key={a}>
                <div className="ct-rules-row">{short(a)} <span className="dim">{CT_ROLE_LABEL[roles[a]] || ''}</span></div>
                {angles.map((b) => (a === b ? <div key={b} className="ct-rule-cell self" /> : (
                  <button key={b} type="button" className={`ct-rule-cell${no.has(key(a, b)) ? ' blocked' : ''}`}
                    aria-pressed={no.has(key(a, b))} title={`${a} → ${b}`} onClick={() => toggle(a, b)}>
                    {no.has(key(a, b)) ? '✕' : '→'}
                  </button>
                )))}
              </React.Fragment>
            ))}
          </div>
          <label className="ct-pair">
            <input type="checkbox" checked={both} onChange={(e) => setBoth(e.target.checked)} /> Both ways
          </label>
          <div className="ct-rules-checks">
            {res.errors.map((t) => <div key={t} className="notice error">{t}</div>)}
            {res.warnings.map((t) => <div key={t} className="notice warning">{t}</div>)}
            {!res.errors.length && !res.warnings.length && (
              <div className="dim">{no.size ? `${no.size} cut${no.size === 1 ? '' : 's'} blocked` : 'No cuts blocked'}</div>
            )}
          </div>
          {error && <div className="notice error">{error}</div>}
        </div>
        <footer className="export-picker-foot">
          <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="button" className="btn primary" disabled={busy || res.errors.length > 0} onClick={() => onSave([...no])}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </footer>
      </div>
    </div>
  );
}

/** Set code box (Jordan 2026-11-11): a frame from the slate angle; drag a box around the J-code.
 *  Saved per Resolve project and used as is by Read slate; Reset goes back to finding it. */
function SlateBoxDialog({ api, angle, onClose }) {
  const [frame, setFrame] = React.useState(null);
  const [index, setIndex] = React.useState(0);
  const [box, setBox] = React.useState(null);
  const [drag, setDrag] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const imgRef = React.useRef(null);
  React.useEffect(() => {
    let live = true;
    setBusy(true);
    api.getSlateFrame(index).then((res) => {
      if (!live) return;
      setBusy(false);
      if (!res || res.ok === false) { setError((res && res.error) || 'No frame'); return; }
      setError(null);
      setFrame(res.data);
      setBox((b) => b || res.data.box);
    });
    return () => { live = false; };
  }, [index]);
  const at = (e) => {
    const r = imgRef.current.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  const rectOf = (a, b) => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
  const shown = drag ? rectOf(drag.from, drag.to) : box;
  const pct = (b) => ({ left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%` });
  async function save(next) {
    setBusy(true);
    const res = await api.setSlateBox(next);
    setBusy(false);
    if (!res || res.ok === false) { setError((res && res.error) || 'Not saved'); return; }
    onClose(res);
  }
  return (
    <div className="export-picker-overlay ct-dialog-overlay" role="dialog" aria-modal="true" aria-label="Code box">
      <div className="export-picker ct-dialog ct-slatebox-dialog">
        <header className="export-picker-head">
          <h3>Code box{angle ? ` · ${angle}` : ''}</h3>
        </header>
        <div className="export-picker-body">
          <div className="ct-slatebox-stage">
            {frame ? (
              <div className="ct-slatebox-frame"
                onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); const p = at(e); setDrag({ from: p, to: p }); }}
                onPointerMove={(e) => { if (drag) setDrag({ ...drag, to: at(e) }); }}
                onPointerUp={() => {
                  if (!drag) return;
                  const r = rectOf(drag.from, drag.to);
                  setDrag(null);
                  if (r.w >= 0.01 && r.h >= 0.01) setBox(r);
                }}>
                <img ref={imgRef} src={frame.image} alt="Slate frame" draggable={false} />
                {!shown && frame.usual && <div className="ct-slatebox-rect is-usual" style={pct(frame.usual)} />}
                {shown && <div className="ct-slatebox-rect" style={pct(shown)} />}
              </div>
            ) : <div className="ct-slatebox-empty dim">{busy ? 'Loading frame…' : ''}</div>}
          </div>
          <div className="ct-slatebox-nav">
            <button type="button" className="btn small ghost" disabled={busy || !frame || frame.count < 2} onClick={() => setIndex(index - 1)} aria-label="Previous frame">‹</button>
            <span className="dim">{frame ? `${frame.index + 1} / ${frame.count} · ${frame.clip}` : ''}</span>
            <button type="button" className="btn small ghost" disabled={busy || !frame || frame.count < 2} onClick={() => setIndex(index + 1)} aria-label="Next frame">›</button>
          </div>
          {error && <div className="notice error">{error}</div>}
        </div>
        <footer className="export-picker-foot">
          {frame && frame.box && <button type="button" className="btn ghost" disabled={busy} onClick={() => save(null)}>Reset</button>}
          <button type="button" className="btn ghost" disabled={busy} onClick={() => onClose(null)}>Cancel</button>
          <button type="button" className="btn primary" disabled={busy || !box} onClick={() => save(box)}>Save</button>
        </footer>
      </div>
    </div>
  );
}

/** One video of the day as a table row: tick · name · start–end · length · type · status · flags · join. */
function CtVideoRow({ v, next, soloDefault, locked, busy, estimate, onPatch, onRetry, onJoin, onSplit }) {
  const [name, setName] = React.useState(v.name);
  React.useEffect(() => { setName(v.name); }, [v.name]);
  const delivery = v.delivery || (v.kind === 'convo' ? 'convo' : soloDefault);
  const st = (v.plan && v.plan.status) || 'none';
  const flags = v.flags || [];
  return (
    <div className={`ct-vrow${v.include ? '' : ' is-off'}`} role="row">
      <input type="checkbox" checked={v.include} disabled={locked} aria-label={`Include ${v.name}`}
        onChange={(e) => onPatch({ include: e.target.checked })} />
      <input className="settings-input ct-vname" value={name} disabled={locked} aria-label="Timeline name"
        onChange={(e) => setName(e.target.value)}
        onBlur={() => { if (name.trim() && name !== v.name) onPatch({ name }); else setName(v.name); }}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
      <span className="ct-vtc" title={`${v.fromTc} – ${v.toTc}`}>{v.fromTc}<span className="dim"> – </span>{v.toTc}</span>
      <span className="ct-vlen dim">{v.minutes.toFixed(1)} min</span>
      {v.kind === 'narration' ? <span className="ct-vtype dim">Narration</span> : (
        <select className="settings-input ct-vtype" value={delivery} disabled={locked} aria-label="Type"
          onChange={(e) => onPatch({ delivery: e.target.value })}>
          {CT_DELIVERY.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
        </select>
      )}
      <span className="ct-vstatus">
        {st === 'planned' && <span className="tag success">Planned{v.plan.via === 'batch' ? ' · batch' : ''}</span>}
        {st === 'queued' && <span className="tag info">In batch</span>}
        {st === 'failed' && <span className="tag danger" title={v.plan.error || ''}>Failed</span>}
        {st === 'failed' && !locked && <button type="button" className="btn small ghost" disabled={busy} onClick={onRetry}>Retry</button>}
        {estimate && <span className="dim">≈ {ctMoney(estimate.usd)}</span>}
      </span>
      <span className="ct-vflags">
        {v.joined && <span className="tag info" title="Joined by hand">Joined</span>}
        {v.marked && <span className="tag info" title={v.fromMarker ? 'From a marker on the multicam' : 'From a Resolve In/Out'}>{v.fromMarker ? 'Marker' : 'Marked'}</span>}
        {flags.length > 0 && (
          <span className="tag warning" title={flags.join('\n')}>{flags.length === 1 ? flags[0] : `${flags[0]} +${flags.length - 1}`}</span>
        )}
      </span>
      <span className="ct-vjoin">
        {v.joined && !v.marked && onSplit && <button type="button" className="btn small ghost" disabled={locked} onClick={onSplit} title="Undo the join">Split</button>}
        {v.marked && onSplit && <button type="button" className="btn small ghost" disabled={locked} onClick={onSplit} title="Back to how Find videos splits it">Unmark</button>}
        {next && onJoin && (
          <button type="button" className="btn small ghost ct-join" disabled={locked} onClick={onJoin}
            title={`Join with ${next.name} (one video)`} aria-label={`Join ${v.name} with ${next.name}`}>Join ↓</button>
        )}
      </span>
    </div>
  );
}

/** What to cut (2026-11-12): a multicam, or an audio-only timeline (narration / audiobook). */
function CtSourcePicker({ multicams, audio, current, loading, onPick, onRefresh, onClose }) {
  const [query, setQuery] = React.useState('');
  const searchRef = React.useRef(null);
  React.useEffect(() => { if (searchRef.current) searchRef.current.focus(); }, []);
  const q = query.trim().toLowerCase();
  const hit = (...xs) => !q || xs.some((x) => String(x || '').toLowerCase().includes(q));
  const mcs = multicams.filter((m) => hit(m.name, m.bin));
  const tls = audio.filter((t) => hit(t.name));
  const row = (key, name, meta, source) => (
    <button key={key} type="button" className={`export-project-row ct-source-row${current && current.name === name && current.source === source ? ' selected' : ''}`}
      onClick={() => onPick(name, source)}>
      <span className="export-project-row-name">{name}</span>
      {meta && <span className="dim ct-source-meta">{meta}</span>}
    </button>
  );
  return (
    <div className="export-picker-overlay ct-dialog-overlay" role="dialog" aria-modal="true" aria-label="Choose what to cut"
      onKeyDown={(e) => { if (e.key === 'Escape') { if (query) setQuery(''); else onClose(); } }}>
      <div className="export-picker ct-dialog">
        <header className="export-picker-head">
          <h3>Choose what to cut</h3>
        </header>
        <div className="export-picker-search">
          <input ref={searchRef} type="search" className="export-picker-search-input" placeholder="Search…" value={query}
            onChange={(e) => setQuery(e.target.value)} spellCheck={false} autoComplete="off" />
          <button type="button" className="btn small ghost" disabled={loading} onClick={onRefresh}>{loading ? 'Loading…' : 'Refresh'}</button>
        </div>
        <div className="export-picker-body">
          {!loading && !mcs.length && !tls.length && <p className="hint">{q ? `Nothing matches “${query}”.` : 'No multicams or audio timelines in this project.'}</p>}
          {mcs.length > 0 && (
            <div className="export-project-group">
              <p className="export-client-name">Multicams</p>
              {mcs.map((m, i) => row(`m${i}`, m.name, m.bin, 'multicam'))}
            </div>
          )}
          {tls.length > 0 && (
            <div className="export-project-group">
              <p className="export-client-name">Audio timelines</p>
              {tls.map((t, i) => row(`t${i}`, t.name, `${t.clips} clip${t.clips === 1 ? '' : 's'}`, 'timeline'))}
            </div>
          )}
        </div>
        <footer className="export-picker-foot">
          <button type="button" className="btn ghost" onClick={onClose}>Close</button>
        </footer>
      </div>
    </div>
  );
}

const CT_QUEUE_PHASES = [['prep', 'Prep'], ['transcribe', 'Transcribe'], ['videos', 'Videos']];

/** One queued multicam's state, in words. */
function ctQueueState(it, current, stepPct) {
  if (it.status === 'running' && current && current.label === it.label) {
    const name = { prep: 'Prepping', transcribe: 'Transcribing', videos: 'Finding videos' }[current.phase] || 'Running';
    return stepPct != null ? `${name} ${Math.round(stepPct)}%` : name;
  }
  if (it.status === 'ready') return 'Ready to plan';
  if (it.status === 'failed') return `Failed at ${(CT_QUEUE_PHASES.find(([k]) => k === it.phase) || [, 'a step'])[1]}`;
  if (it.status === 'stopped') return 'Stopped';
  if (it.status === 'waiting') return it.done && it.done.transcribe ? 'Transcribed' : it.done && it.done.prep ? 'Prepped' : 'Waiting';
  return 'Queued';
}

/** Add multicams to the queue: the open project's multicams, ticked. */
function CtQueuePicker({ multicams, queued, loading, onAdd, onRefresh, onClose }) {
  const [picked, setPicked] = React.useState([]);
  const avail = multicams.filter((m) => !queued.includes(m.name));
  const toggle = (name) => setPicked(picked.includes(name) ? picked.filter((x) => x !== name) : [...picked, name]);
  return (
    <div className="export-picker-overlay ct-dialog-overlay" role="dialog" aria-modal="true" aria-label="Add multicams to the queue"
      onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
      <div className="export-picker ct-dialog">
        <header className="export-picker-head">
          <h3>Add to queue</h3>
          <button type="button" className="btn small ghost" disabled={loading} onClick={onRefresh}>{loading ? 'Loading…' : 'Refresh'}</button>
        </header>
        <div className="export-picker-body">
          {!loading && !avail.length && <p className="hint">{multicams.length ? 'Every multicam is already queued.' : 'No multicams in this project.'}</p>}
          {avail.map((m) => (
            <label key={m.name} className="export-project-row ct-queue-pick">
              <input type="checkbox" checked={picked.includes(m.name)} onChange={() => toggle(m.name)} />
              <span className="export-project-row-name">{m.name}</span>
              {m.bin && <span className="dim ct-source-meta">{m.bin}</span>}
            </label>
          ))}
        </div>
        <footer className="export-picker-foot">
          <button type="button" className="btn ghost" onClick={onClose}>Close</button>
          <button type="button" className="btn" disabled={!picked.length} onClick={() => onAdd(picked)}>Add {picked.length || ''}</button>
        </footer>
      </div>
    </div>
  );
}

/** The multicam queue: Prep all → Transcribe each → Read slate / Find videos, then ready to plan. */
function CtQueue({ queue, steps, project, busy, error, onAdd, onRun, onStop, onClear, onRemove, onOpen, current: openLabel }) {
  const items = (queue && queue.items) || [];
  const running = Boolean(queue && queue.running);
  const cur = queue && queue.current;
  const st = cur && cur.phase !== 'videos' ? steps[cur.phase] : null;   // the slate read shows its own bar in Videos
  const p = st && st.status === 'running' ? (st.progress || {}) : null;
  const pct = p ? (p.overall ?? p.bar ?? null) : null;
  const ready = items.filter((it) => it.status === 'ready').length;
  const otherProject = queue && queue.project && project && queue.project !== project;
  return (
    <section className="panel ct-panel ct-queue">
      <div className="ct-queue-head">
        <h3 className="ct-step-title">Queue</h3>
        <span className="ct-step-status">{items.length ? `${ready} of ${items.length} ready to plan${queue.project ? ` · ${queue.project}` : ''}` : 'Empty'}</span>
        <div className="ct-step-actions">
          {!running && <button type="button" className="btn small ghost" disabled={busy} onClick={onAdd}>Add multicams</button>}
          {!running && items.length > 0 && <button type="button" className="btn small ghost" onClick={onClear}>Clear</button>}
          {running
            ? <button type="button" className="btn small ghost" disabled={queue.stopping} onClick={onStop}>{queue.stopping ? 'Stopping…' : 'Stop'}</button>
            : items.length > 0 && ready < items.length && <button type="button" className="btn small" disabled={busy || otherProject} onClick={onRun}>Run queue</button>}
        </div>
      </div>
      {otherProject && !running && <div className="notice warning">Open {queue.project} in Resolve to run this queue</div>}
      {queue && queue.error && <div className="notice error">{queue.error}</div>}
      {error && <div className="notice error">{error}</div>}
      {items.length > 0 && (
        <ul className="ct-queue-list">
          {items.map((it) => {
            const live = running && it.status === 'running';
            const r = it.result;
            return (
              <li key={it.label} className={`ct-queue-row is-${it.status}${openLabel === it.label ? ' is-open' : ''}`}>
                <div className="ct-queue-name">
                  <span className="ct-path" title={it.mc}>{it.mc}</span>
                  {it.label !== it.mc && <span className="dim ct-source-meta">{it.label}</span>}
                </div>
                <div className="ct-queue-steps" aria-label="Steps">
                  {CT_QUEUE_PHASES.map(([k, name]) => {
                    const cls = it.done && it.done[k] ? 'is-done' : (live && cur && cur.phase === k) ? 'is-running' : (it.status === 'failed' && it.phase === k) ? 'is-failed' : '';
                    return (
                      <span key={k} className={`ct-queue-step ${cls}`}>
                        <i>{cls === 'is-running' && pct != null && <b style={{ width: `${Math.round(pct)}%` }} />}</i>
                        <span>{name}</span>
                      </span>
                    );
                  })}
                </div>
                <div className="ct-queue-state">
                  <span className={it.status === 'ready' ? 'ct-queue-ready' : it.status === 'failed' ? 'ct-queue-failed' : 'dim'}>{ctQueueState(it, cur, live ? pct : null)}</span>
                  {r && it.status === 'ready' && r.audio && <span className="ct-queue-audio">{r.audio}</span>}
                  {r && it.status === 'ready' && (
                    <span className="dim">
                      {r.videos} video{r.videos === 1 ? '' : 's'}{r.flagged ? ` · ${r.flagged} flagged` : ''}{r.shootDay ? ` · ${r.shootDay}` : ''}
                      {r.lpos && r.shootDaySure === false && <span className="tag warning"> Shoot day unclear</span>}
                      {!r.lpos && <span className="tag warning"> No slate</span>}
                    </span>
                  )}
                  {it.error && <span className="ct-queue-failed">{it.error}</span>}
                </div>
                <div className="ct-queue-actions">
                  {!running && <button type="button" className="btn small ghost" disabled={busy} onClick={() => onOpen(it)}>Open</button>}
                  {!running && <button type="button" className="btn small ghost" aria-label={`Remove ${it.mc}`} onClick={() => onRemove(it.label)}>×</button>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

const CT_OVERNIGHT_PHASES = [['wait', 'Ingest'], ['prep', 'Prep'], ['transcribe', 'Transcribe'], ['videos', 'Videos'], ['plan', 'Plan']];

/** One overnight run's state, in words. */
function ctOvernightState(it, current, stepPct) {
  if (it.status === 'running' && current && current.label === it.label) {
    if (current.phase === 'wait') {
      const w = it.result && it.result.waiting;
      return w ? `Waiting for ingest · ${w.files} files · still ${w.quietFor} min` : 'Waiting for ingest';
    }
    const name = { prep: 'Prepping', transcribe: 'Transcribing', videos: 'Finding videos', plan: 'Planning' }[current.phase] || 'Running';
    return stepPct != null ? `${name} ${Math.round(stepPct)}%` : name;
  }
  if (it.status === 'ready' && it.built && it.built.ok) return 'Built';
  if (it.status === 'ready' && it.built && !it.built.ok) return 'Build failed';
  if (it.status === 'ready') return 'Ready to build';
  if (it.status === 'approve') return 'Plan needs your OK';
  if (it.status === 'planning') return 'Planning (batch sent)';
  if (it.status === 'failed') return `Failed at ${(CT_OVERNIGHT_PHASES.find(([k]) => k === it.phase) || [, 'a step'])[1]}`;
  if (it.status === 'stopped') return 'Stopped';
  if (it.status === 'waiting') return 'Waiting';
  return 'Queued';
}

/** Add a shoot folder to the overnight runs: who is on which mixer channel, the timecode track, Plan's settings. */
function CtOvernightAdd({ project, onAdd, onClose }) {
  const api = window.cutThroughAPI;
  const [folder, setFolder] = React.useState('');
  const [scan, setScan] = React.useState(null);
  const [error, setError] = React.useState(null);
  const [label, setLabel] = React.useState('');
  const [ltc, setLtc] = React.useState(7);
  const [roles, setRoles] = React.useState({});
  const [shift, setShift] = React.useState(0);
  const [delivery, setDelivery] = React.useState('');
  const [direction, setDirection] = React.useState('');
  const [start, setStart] = React.useState('now');
  async function pick() {
    const r = await window.dialogAPI.pickFolder();
    if (!r || r.canceled) return;
    setFolder(r.folderPath);
    setLabel((r.folderPath.split(/[\\/]/).filter(Boolean).pop() || '').replace(/[^A-Za-z0-9_-]+/g, '_'));
    const res = await api.scanFolder(r.folderPath);
    if (!res.ok) { setError(res.error); setScan(null); return; }
    setError(null);
    setScan(res.data);
    if (res.data.channels.length && !res.data.channels.includes(7)) setLtc(res.data.channels[res.data.channels.length - 1]);
  }
  const cams = scan ? Object.keys(scan.cameras).map(Number).filter((n) => [1, 2, 3, 4].includes(n)).sort((a, b) => a - b) : [];
  const chans = scan ? scan.channels.filter((c) => c !== Number(ltc)) : [];
  return (
    <div className="export-picker-overlay ct-dialog-overlay" role="dialog" aria-modal="true" aria-label="Add a shoot folder"
      onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
      <div className="export-picker-panel ct-dialog">
        <div className="export-picker-head">
          <h3>Add shoot folder</h3>
          <button type="button" className="btn small ghost" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="ct-overnight-form">
          <div className="ct-field-row">
            <button type="button" className="btn small" onClick={pick}>{folder ? 'Change folder' : 'Choose folder'}</button>
            {folder && <span className="ct-path" title={folder}>{folder}</span>}
          </div>
          {error && <div className="notice error">{error}</div>}
          {scan && (
            <>
              <div className="dim">
                {cams.length ? cams.map((n) => `Camera ${n}`).join(' · ') : 'No camera cards'}
                {Object.keys(scan.atem || {}).length ? ` · ATEM ${Object.keys(scan.atem).join(', ')}` : ''}
                {scan.cameras[6] || (scan.atem && scan.atem[6]) ? ' · slate' : ''} · {scan.takes} mixer take{scan.takes === 1 ? '' : 's'}
                {scan.copying ? ` · ${scan.copying} still copying` : ''}
              </div>
              <label className="ct-field">Label
                <input type="text" value={label} onChange={(e) => setLabel(e.target.value)} />
              </label>
              <label className="ct-field">Start
                <select value={start} onChange={(e) => setStart(e.target.value)}>
                  <option value="now">Now, the footage is in</option>
                  <option value="ingest">When copying stops (10 min quiet)</option>
                </select>
              </label>
              {scan.channels.length > 0 && (
                <>
                  <label className="ct-field">Timecode track
                    <select value={ltc} onChange={(e) => setLtc(Number(e.target.value))}>
                      {scan.channels.map((c) => <option key={c} value={c}>Channel {c}</option>)}
                    </select>
                  </label>
                  {chans.map((c) => (
                    <label key={c} className="ct-field">Channel {c}
                      <select value={roles[c] || ''} onChange={(e) => setRoles({ ...roles, [c]: e.target.value })}>
                        <option value="">Auto</option>
                        {cams.map((n) => <option key={n} value={`Camera ${n}`}>Camera {n}'s person</option>)}
                      </select>
                    </label>
                  ))}
                  <label className="ct-field">Mic delay (frames)
                    <input type="number" value={shift} onChange={(e) => setShift(e.target.value)} />
                  </label>
                </>
              )}
              <label className="ct-field">Delivery
                <select value={delivery} onChange={(e) => setDelivery(e.target.value)}>
                  <option value="">Per video</option>
                  {CT_DELIVERY.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
                </select>
              </label>
              <label className="ct-field">Direction
                <textarea rows={3} value={direction} onChange={(e) => setDirection(e.target.value)} />
              </label>
            </>
          )}
        </div>
        <div className="export-picker-foot">
          <span className="dim">{project || 'No Resolve project open'}</span>
          <button type="button" className="btn small" disabled={!scan || !label || !project}
            onClick={() => onAdd({ folder, label, project, roles: Object.fromEntries(Object.entries(roles).filter(([, a]) => a)),
              ltcChannel: ltc, shiftFrames: Number(shift) || 0, delivery, direction, waitForIngest: start === 'ingest' })}>Add</button>
        </div>
      </div>
    </div>
  );
}

/** Overnight (headless) runs: wait for ingest → Prep from the folder → Transcribe → Videos → Plan. */
function CtOvernight({ headless, steps, project, busy, error, onAdd, onRun, onStop, onRemove, onOpen, onApprove, onBuildAll, buildAll, current: openLabel }) {
  const items = (headless && headless.items) || [];
  const running = Boolean(headless && headless.running);
  const cur = headless && headless.current;
  const st = cur && ['prep', 'transcribe', 'plan'].includes(cur.phase) ? steps[cur.phase] : null;
  const p = st && st.status === 'running' ? (st.progress || {}) : null;
  const pct = p ? (p.overall ?? p.bar ?? null) : null;
  const ready = items.filter((it) => it.status === 'ready').length;
  return (
    <section className="panel ct-panel ct-queue ct-overnight">
      <div className="ct-queue-head">
        <h3 className="ct-step-title">Background</h3>
        <span className="ct-step-status">{items.length ? `${ready} of ${items.length} ready to build` : 'Empty'}</span>
        <div className="ct-step-actions">
          {buildAll && <span className="dim">Building {buildAll.current} · {buildAll.done + 1} of {buildAll.total}</span>}
          {!running && !buildAll && items.some((it) => it.status === 'ready' && !(it.built && it.built.ok)) && (
            <button type="button" className="btn small primary" disabled={busy} onClick={onBuildAll}>Build all</button>
          )}
          {!running && <button type="button" className="btn small ghost" disabled={busy || Boolean(buildAll)} onClick={onAdd}>Add shoot folder</button>}
          {running
            ? <button type="button" className="btn small ghost" onClick={onStop}>Stop</button>
            : items.length > 0 && ready < items.length && <button type="button" className="btn small" disabled={busy} onClick={onRun}>Run</button>}
        </div>
      </div>
      {error && <div className="notice error">{error}</div>}
      {items.length > 0 && (
        <ul className="ct-queue-list">
          {items.map((it) => {
            const live = running && it.status === 'running';
            const r = it.result || {};
            return (
              <li key={`${it.project}/${it.label}`} className={`ct-queue-row is-${it.status}${openLabel === it.label ? ' is-open' : ''}`}>
                <div className="ct-queue-name">
                  <span className="ct-path" title={it.folder}>{it.label}</span>
                  <span className="dim ct-source-meta">{it.project}</span>
                </div>
                <div className="ct-queue-steps" aria-label="Steps">
                  {CT_OVERNIGHT_PHASES.map(([k, name]) => {
                    const cls = it.done && it.done[k] ? 'is-done' : (live && cur && cur.phase === k) ? 'is-running' : (it.status === 'failed' && it.phase === k) ? 'is-failed' : '';
                    return (
                      <span key={k} className={`ct-queue-step ${cls}`}>
                        <i>{cls === 'is-running' && pct != null && <b style={{ width: `${Math.round(pct)}%` }} />}</i>
                        <span>{name}</span>
                      </span>
                    );
                  })}
                </div>
                <div className="ct-queue-state">
                  <span className={it.status === 'ready' ? 'ct-queue-ready' : it.status === 'failed' ? 'ct-queue-failed' : 'dim'}>{ctOvernightState(it, cur, live ? pct : null)}</span>
                  {it.status === 'ready' && r.videos != null && (
                    <span className="dim">{r.planned || 0} of {r.videos} planned{r.failed ? ` · ${r.failed} failed` : ''}</span>
                  )}
                  {r.skips > 0 && <span className="tag warning">{r.skips} mixer skip{r.skips === 1 ? '' : 's'}</span>}
                  {r.noLtc > 0 && <span className="tag warning">{r.noLtc} take{r.noLtc === 1 ? '' : 's'} without timecode</span>}
                  {r.notes && r.notes.length > 0 && <span className="tag" title={r.notes.join('\n')}>{r.notes.length} note{r.notes.length === 1 ? '' : 's'}</span>}
                  {it.error && it.status !== 'approve' && <span className="ct-queue-failed">{it.error}</span>}
                  {it.built && !it.built.ok && it.built.error && <span className="ct-queue-failed">{it.built.error}</span>}
                  {it.status === 'approve' && r.estimate != null && (
                    <button type="button" className="btn small primary" disabled={busy} onClick={() => onApprove(it.label)}>
                      Approve ${Number(r.estimate).toFixed(2)}
                    </button>
                  )}
                </div>
                <div className="ct-queue-actions">
                  {!running && <button type="button" className="btn small ghost" disabled={busy || it.project !== project} title={it.project !== project ? `Open ${it.project} in Resolve` : undefined}
                    onClick={() => onOpen(it)}>Open</button>}
                  {!running && <button type="button" className="btn small ghost" aria-label={`Remove ${it.label}`} onClick={() => onRemove(it.label)}>×</button>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function CutThroughPage({ connected }) {
  const api = window.cutThroughAPI;
  const [ct, setCt] = React.useState(null);
  const [now, setNow] = React.useState(Date.now());
  const [labelDraft, setLabelDraft] = React.useState('');
  const [minutes, setMinutes] = React.useState('');
  const [planForm, setPlanForm] = React.useState({ start: '', end: '', delivery: 'scripted', useMarks: false });
  const [rolesDraft, setRolesDraft] = React.useState({});
  const [showsDraft, setShowsDraft] = React.useState({});
  const [rulesOpen, setRulesOpen] = React.useState(false);
  const [boxOpen, setBoxOpen] = React.useState(false);
  const [rulesBusy, setRulesBusy] = React.useState(false);
  const [bins, setBins] = React.useState([]);
  const [timelines, setTimelines] = React.useState([]);
  const [reviewTimeline, setReviewTimeline] = React.useState('');
  const [openReports, setOpenReports] = React.useState({});
  const [unfolded, setUnfolded] = React.useState({});          // key → true/false, the editor's own choice
  const [errors, setErrors] = React.useState({});
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const [settingsDraft, setSettingsDraft] = React.useState({ pipelineDir: '', wxPython: '' });
  const [keyDraft, setKeyDraft] = React.useState('');
  const [directionDraft, setDirectionDraft] = React.useState('');
  const [planMode, setPlanMode] = React.useState(null);
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const [queuePickerOpen, setQueuePickerOpen] = React.useState(false);
  const [queueShown, setQueueShown] = React.useState(false);
  const [overnightShown, setOvernightShown] = React.useState(false);
  const [overnightAddOpen, setOvernightAddOpen] = React.useState(false);
  const [offsetDraft, setOffsetDraft] = React.useState('');
  const [firstCodeDraft, setFirstCodeDraft] = React.useState(null);
  const settingsRef = React.useRef(null);
  const keyRef = React.useRef(null);
  const ctLabel = ct && ct.label;
  React.useEffect(() => { setDirectionDraft((ct && ct.direction) || ''); setLabelDraft(ctLabel || ''); }, [ctLabel]);

  const apply = React.useCallback((res, key) => {
    if (res && res.data) setCt(res.data);
    setErrors((prev) => ({ ...prev, [key]: res && res.ok === false ? res.error : null }));
    return res;
  }, []);

  // Initial state + live updates from main.
  React.useEffect(() => {
    if (!api) return undefined;
    api.getState().then((res) => {
      if (res?.data) {
        setCt(res.data);
        setLabelDraft(res.data.label || '');
        setSettingsDraft({ pipelineDir: res.data.settings.pipelineDir, wxPython: res.data.settings.wxPython, packFolder: res.data.settings.packFolder });
      }
    });
    if (api.checkSetup) api.checkSetup();
    return api.onUpdate((data) => setCt(data));
  }, []);

  function loadTimelines() {
    window.leaderpassAPI.call('list_timelines')
      .then((res) => setTimelines((res?.data?.timelines || []).map((t) => t.name).filter((n) => n && !n.startsWith('__SPIKE_') && !n.startsWith('Cut-through temp'))))
      .catch(() => setTimelines([]));
  }

  // another project (or multicam) has its own angle roles: drop this page's unsaved edits
  const roleKey = `${ct?.project || ''}|${ct?.mc || ''}`;
  React.useEffect(() => { setRolesDraft({}); setShowsDraft({}); }, [roleKey]);

  // Multicams + bins whenever Resolve (re)connects.
  React.useEffect(() => {
    if (!api || !connected) return;
    api.listMulticams().then((res) => apply(res, 'multicams'));
    window.leaderpassAPI.call('list_media_bins')
      .then((res) => setBins(Array.isArray(res?.data?.bins) ? res.data.bins : []))
      .catch(() => setBins([]));
    loadTimelines();
  }, [connected]);

  // The build adds timelines after connect, so reload when a build finishes.
  const buildFinished = ct && ct.steps && ct.steps.build && ct.steps.build.finishedAt;
  React.useEffect(() => { if (connected && buildFinished) loadTimelines(); }, [buildFinished]);

  const showVideos = ct && ctPlanMode(planMode, ct.videos) === 'videos';
  React.useEffect(() => {
    if (showVideos && api && api.listLposProjects && !(ct.lposProjects || []).length && !ct.lposLoading) api.listLposProjects().then((res) => apply(res, 'lpos'));
  }, [showVideos]);

  React.useEffect(() => { setFirstCodeDraft(null); }, [ct && ct.project, ct && ct.label]);

  const ticking = ct && (ct.busy || (ct.setup && ct.setup.installing && ct.setup.installing.phase));
  React.useEffect(() => {
    if (!ticking) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [Boolean(ticking)]);

  if (!api) return <div className="notice error">Cut-through needs a newer EditPanel build.</div>;
  if (!ct) return <div className="hint">Loading…</div>;

  // ── state the page is built from ──────────────────────────────────────────
  const steps = ct.steps;
  const day = steps.prep.data;
  const runFolder = ct.settings.runFolder;
  const queue = ct.queue || { items: [] };
  const headless = ct.headless || { items: [] };
  const queueRunning = Boolean(queue.running) || Boolean(headless.running);
  const stepRunning = Boolean(ct.busy) || queueRunning;   // the queue switches labels itself: the page waits
  const needsFolder = Boolean(ct.project) && !runFolder;
  const busy = stepRunning || needsFolder;   // no folder yet: everything waits for it
  const mcOptions = ct.multicams || [];
  const dupe = ct.source !== 'timeline' && mcOptions.find((m) => m.name === ct.mc && m.duplicate);
  const solo = ct.planKind === 'solo';
  const narr = ct.planKind === 'narration' || Boolean(day && day.source === 'audio_timeline');
  const vids = ct.videos;
  const list = (vids && vids.videos) || [];
  const est = ct.estimate;
  const firstCode = firstCodeDraft !== null ? firstCodeDraft : ((vids && vids.firstCode) || '');
  const mode = narr ? 'videos' : ctPlanMode(planMode, vids);
  const batch = vids && vids.batch;
  const batchLive = Boolean(batch && ['in_progress', 'canceling'].includes(batch.status));
  const batchDraft = Boolean(batch && batch.status === 'draft');
  const batchToCollect = Boolean(batch && batch.status === 'ended' && !batch.collected);
  const batchRetry = Boolean(batch && batch.status === 'ended' && batch.collected
    && list.some((v) => (batch.items || {})[v.id] && v.plan && v.plan.status === 'failed'));
  const batchWaiting = ctBatchWaiting(vids);   // a batch still points at this transcript
  const soloDefault = ['scripted', 'free', 'stage'].includes(planForm.delivery) ? planForm.delivery : 'scripted';
  const lposPick = ct.settings.lposProject;
  const delivery = solo ? (planForm.delivery === 'convo' ? 'scripted' : planForm.delivery) : (planForm.delivery === 'stage' ? 'stage' : 'convo');
  const angleNo = (a) => Number((/(\d+)\s*$/.exec(a) || [])[1] || 999);
  // Build finds angles by the names Prep saved, so they must be final (and "Camera N") before Transcribe
  const oddAngle = (a) => !/^Camera \d+$/.test(a) && !/slate/i.test(a);
  const sortedAngles = [...(day?.angles || [])].sort((x, y) => angleNo(x) - angleNo(y));
  const oddAngles = sortedAngles.filter(oddAngle);
  // what each angle is (saved per Resolve project in the main process; the draft is this page's edits)
  const roles = { ...(ct.angleRoles || {}), ...rolesDraft };
  const micAngles = solo ? [] : (day?.micAngles || []);
  // a conversation's slider: who it films (everyone, or one person by their mic angle)
  const sliderShows = { ...(ct.sliderShows || {}), ...showsDraft };
  // angle rules: only between angles a cut can use (not "Don't use"); mic angles are close-ups
  const usable = sortedAngles.filter((a) => roles[a] !== 'skip' || micAngles.includes(a));
  const ruleCount = (ct.angleRules || []).filter((r) => r.split('>').every((a) => usable.includes(a))).length;
  const seqBin = ct.settings.seqBin;
  const binChoices = bins.includes(seqBin) || !seqBin ? bins : [seqBin, ...bins];
  const audioChoice = day && day.audioSource === 'camera' ? (day.mics[0] || {}).angle || '' : '';
  // Prep again keeps a camera-audio pick only when it was a pick (there were WAVs to choose
  // instead); camera audio that was the no-WAVs fallback is redone fresh, so WAVs added or
  // angles renamed since are found (WSSS 2026-11-30: a stale "Angle 1" stopped Prep).
  const prepAgainAudio = day && day.wavMics > 0 ? audioChoice : '';
  const slateRun = ct.slateInfo && ct.slateInfo.running;
  const transcribed = steps.transcribe.status === 'done';
  const planForm_ = { roles, sliderShows, direction: directionDraft, delivery: soloDefault };

  // A finished step is out of date when a step it reads from finished after it.
  const RUN_TITLES = { prep: 'Prep', transcribe: 'Transcribe', plan: 'Plan', build: 'Build' };
  function staleBy(key) {
    const st = steps[key];
    if (st.status !== 'done' || !st.finishedAt) return null;
    const i = CT_RUN.indexOf(key);
    for (let k = i - 1; k >= 0; k -= 1) {
      const up = steps[CT_RUN[k]];
      if (up.status === 'done' && up.finishedAt && up.finishedAt > st.finishedAt + 1000) return RUN_TITLES[CT_RUN[k]];
    }
    return null;
  }
  const stale = { prep: null, transcribe: staleBy('transcribe'), plan: staleBy('plan'), build: staleBy('build') };
  const ok = (key) => steps[key].status === 'done' && !stale[key];

  // What stops a step from running, as the one thing it needs (shown in place of its status).
  const needs = {
    prep: !connected ? 'Needs Resolve' : !ct.mc ? 'Needs a multicam or audio timeline' : !ct.label ? 'Needs a label' : needsFolder ? 'Needs a run folder' : null,
    transcribe: !day ? 'Needs Prep' : !narr && oddAngles.length ? 'Rename angles to "Camera N", then Prep again'
      : batchWaiting ? 'A batch is waiting on this transcript' : null,
    videos: !transcribed ? 'Needs Transcribe' : null,
    plan: !transcribed ? 'Needs Transcribe' : mode === 'videos' && !list.length ? (narr ? 'Needs the manuscript' : 'Needs videos') : !ct.planKind ? 'Needs Prep' : null,
    build: !connected ? 'Needs Resolve' : !(mode === 'videos' ? ct.videosReady : ct.planExists) ? 'Needs a plan' : null,
    review: !connected ? 'Needs Resolve' : !transcribed ? 'Needs Transcribe' : null
  };

  // The one next action on the page (its button is the only filled one).
  function nextAction() {
    if (needsFolder) return 'folder';
    if (!ct.mc || !ct.label || stepRunning) return null;
    if (!ok('prep')) return 'prep';
    if (!ok('transcribe')) return 'transcribe';
    if (mode === 'videos') {
      if (batchDraft) return 'batch-send';
      if (batchToCollect) return 'batch-collect';
      if (batchLive) return null;
      if (!list.length) return 'find';
      if (!ct.videosReady || stale.plan) return 'plan';
    } else if (!ok('plan')) return 'plan';
    if (!ok('build')) return 'build';
    return null;
  }
  const next = nextAction();
  const btn = (id, extra = '') => `btn small${id === next ? '' : ' ghost'}${extra}`;

  async function call(key, fn) {
    setErrors((prev) => ({ ...prev, [key]: null }));
    try {
      return apply(await fn(), key);
    } catch (err) {
      setErrors((prev) => ({ ...prev, [key]: err?.message || String(err) }));
      return null;
    }
  }

  async function chooseRunFolder() {
    const picked = await window.dialogAPI.pickFolder();
    if (!picked || picked.canceled) return;
    await call('folder', () => api.setRunFolder({ folder: picked.folderPath }));
  }

  function commitLabel() {
    if ((labelDraft || '') === (ct.label || '')) return;
    call('select', () => api.select({ mc: ct.mc, label: labelDraft })).then((res) => {
      if (res?.data) setLabelDraft(res.data.label || '');
    });
  }

  function openSettingsAtKey() {
    setSettingsOpen(true);
    setTimeout(() => {
      if (settingsRef.current) settingsRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (keyRef.current) keyRef.current.focus();
    }, 0);
  }

  function reportLines(st) {
    return st.status === 'running' ? st.log : (st.report && st.report.length ? st.report : st.log);
  }

  // A step is open while it runs, failed, is out of date or is next; otherwise the editor's choice.
  function isOpen(key, auto) {
    return unfolded[key] !== undefined ? unfolded[key] : auto;
  }
  const toggle = (key, cur) => () => setUnfolded({ ...unfolded, [key]: !cur });

  /** Report + Open file in a step's ⋯ menu, and the report itself when shown (always when it failed). */
  function reportBits(key, st) {
    const lines = reportLines(st);
    const has = lines && lines.length > 0;
    const shown = has && (st.status === 'failed' || openReports[key]);
    const items = [
      has && { label: openReports[key] ? 'Hide report' : 'Show report', onClick: () => setOpenReports({ ...openReports, [key]: !openReports[key] }) },
      st.reportFile && st.status !== 'running' && { label: 'Open report file', onClick: () => call(key, () => api.openFile(st.reportFile).then((r) => (r && r.ok === false ? r : { ok: true }))) }
    ];
    const el = shown ? <CtReport lines={lines} live={st.status === 'running'} /> : null;
    return { items, el };
  }

  function statusOf(key) {
    const st = steps[key];
    if (stale[key]) return 'stale';
    return st.status;
  }
  function statusTextOf(key) {
    if (stale[key]) return `Out of date · ${stale[key]} ran again`;
    return ctStatusText(steps[key], now);
  }
  const errs = (key, extra = []) => [steps[key] && steps[key].error, errors[key], ...extra.map((k) => errors[k])].filter(Boolean);
  const cancelBtn = (key) => (
    <button type="button" className="btn small danger" disabled={ct.cancelable === false} title={ct.cancelable === false ? 'This part can\'t be stopped' : ''}
      onClick={() => call(key, () => api.cancel())}>Cancel</button>
  );

  // ── 1 Prep ────────────────────────────────────────────────────────────────
  function renderPrep() {
    const st = steps.prep;
    const r = reportBits('prep', st);
    const running = st.status === 'running';
    const open = isOpen('prep', running || st.status === 'failed' || next === 'prep' || (day && oddAngles.length > 0) || !day);
    return (
      <CtStep key="prep" n={1} title="Prep" status={statusOf('prep')} statusText={statusTextOf('prep')}
        need={!running && st.status !== 'done' ? needs.prep : null}
        open={open} onToggle={day ? toggle('prep', open) : null}
        actions={!running && (
          <button type="button" className={btn('prep')} disabled={busy || Boolean(needs.prep)} title={needs.prep || ''}
            onClick={() => call('prep', () => api.runPrep({ audioAngle: prepAgainAudio }))}>{st.status === 'pending' ? 'Prep' : 'Prep again'}</button>
        )}
        menu={r.items} progress={running ? ctStepProgress(st, now) : null} errors={errs('prep')} report={r.el}>
        {day && (
          <div className="ct-grid">
            {day.multicam !== ct.mc && <CtRow label={narr ? 'Timeline' : 'Multicam'}><span className="dim">{day.multicam}</span></CtRow>}
            {day.lengthMin != null && (
              <CtRow label="Length"><span>{day.lengthMin.toFixed(1)} min</span><span className="dim">{day.fps?.toFixed(3)} fps</span></CtRow>
            )}
            {!narr && <CtRow label="Angles">
              <div className="ct-angles">
                {sortedAngles.map((a) => (
                  <div key={a} className={`ct-angle${oddAngle(a) ? ' is-odd' : ''}`}>
                    <span className="ct-angle-name">{a}</span>
                    {micAngles.includes(a) ? <span className="dim">Close-up · own audio</span> : (
                      <select className="settings-input ct-select" value={roles[a] || 'other'} disabled={stepRunning} aria-label={`${a} role`}
                        onChange={(e) => setRolesDraft({ ...rolesDraft, [a]: e.target.value })}>
                        <option value="wide">Wide</option>
                        <option value="closeup">Close-up</option>
                        <option value="slider">Slider</option>
                        <option value="side">Side</option>
                        <option value="other">Other</option>
                        <option value="skip">Don't use</option>
                      </select>
                    )}
                    {!micAngles.includes(a) && roles[a] === 'slider' && micAngles.length > 1 && (
                      <select className="settings-input ct-select ct-shows" value={sliderShows[a] || ''} disabled={stepRunning} aria-label={`${a} shows`}
                        onChange={(e) => setShowsDraft({ ...showsDraft, [a]: e.target.value })}>
                        <option value="">Shows…</option>
                        <option value="everyone">Everyone</option>
                        {micAngles.map((m) => <option key={m} value={m}>{m} person</option>)}
                      </select>
                    )}
                  </div>
                ))}
              </div>
              {oddAngles.length > 0 && <div className="notice warning">Rename {oddAngles.join(', ')} to "Camera N" in Resolve, then Prep again.</div>}
            </CtRow>}
            {ct.mc && sortedAngles.length > 1 && (
              <CtRow label="Angle rules">
                <span className={ruleCount ? '' : 'dim'}>{ruleCount ? `${ruleCount} cut${ruleCount === 1 ? '' : 's'} blocked` : 'None'}</span>
                <button type="button" className="btn small ghost" disabled={stepRunning} onClick={() => { setErrors((e) => ({ ...e, rules: null })); setRulesOpen(true); }}>Edit</button>
              </CtRow>
            )}
            <CtRow label="Audio">
              {!narr && (day.cameraAudioAngles.length > 0 || day.wavMics > 0) && (
                <select className="settings-input ct-audio" value={audioChoice} disabled={busy || !connected} aria-label="Audio source"
                  onChange={(e) => call('prep', () => api.runPrep({ audioAngle: e.target.value }))}>
                  {day.wavMics > 0 && <option value="">Audio files</option>}
                  {day.cameraAudioAngles.map((a) => <option key={a} value={a}>{a} audio</option>)}
                </select>
              )}
              <div className="ct-mics">
                {day.mics.map((m, i) => (
                  <div key={i} className="ct-mic">
                    <span className="ct-mic-name" title={m.name}>{m.name}</span>
                    <span className="dim ct-mic-range">{m.fromMin.toFixed(1)}–{m.toMin.toFixed(1)} min</span>
                    <span className="dim">{m.angle}{m.camera && day.audioSource !== 'camera' ? ' · camera' : ''}</span>
                    {!m.found && <span className="tag danger">File missing</span>}
                  </div>
                ))}
              </div>
            </CtRow>
            {est && est.day && (
              <CtRow label="Estimate">
                <span>≈ {ctMoney(est.day.live)} live · {ctMoney(est.day.batch)} batch</span>
                {est.day.guess && <span className="tag warning" title="No conversation runs yet">Guess</span>}
                <span className="dim">{narr ? 'Narration' : est.day.kind === 'convo' ? 'Conversation' : 'Solo'} · transcribe ≈ {est.day.transcribeMin} min{est.day.tracks > 1 ? ` (${est.day.tracks} tracks)` : ''}</span>
              </CtRow>
            )}
          </div>
        )}
      </CtStep>
    );
  }

  // ── 2 Transcribe ──────────────────────────────────────────────────────────
  function renderTranscribe() {
    const st = steps.transcribe;
    const r = reportBits('transcribe', st);
    const running = st.status === 'running';
    const eta = est && est.day && est.day.transcribeMin ? est.day.transcribeMin * 60000 : null;
    return (
      <CtStep key="transcribe" n={2} title="Transcribe" status={statusOf('transcribe')} statusText={statusTextOf('transcribe')}
        need={!running && !ok('transcribe') ? needs.transcribe : null} open={false}
        actions={running ? cancelBtn('transcribe') : (
          <button type="button" className={btn('transcribe')} disabled={busy || Boolean(needs.transcribe)} title={needs.transcribe || ''}
            onClick={() => call('transcribe', () => api.runTranscribe({ minutes }))}>{st.status === 'pending' ? 'Transcribe' : 'Transcribe again'}</button>
        )}
        menu={r.items} progress={running ? ctStepProgress(st, now, eta) : null} errors={errs('transcribe')} report={r.el} />
    );
  }

  // ── 3 Videos: what to cut — the whole day split into videos (slate), or one section ──
  function renderVideos() {
    const locked = busy || batchWaiting;
    const ticked = list.filter((v) => v.include);
    const offset = vids && vids.offset;
    const status = slateRun ? 'running' : mode === 'videos' ? (list.length ? 'done' : 'pending') : (transcribed ? 'done' : 'pending');
    const statusText = slateRun ? 'Reading the slate'
      : mode === 'videos' ? (list.length ? `${ticked.length} of ${list.length} ticked · ${ticked.reduce((t, v) => t + v.minutes, 0).toFixed(1)} min` : '')
        : planForm.useMarks && ct.marks ? `Resolve In/Out · ${ct.marks.minutes.toFixed(1)} min` : planForm.start || planForm.end ? 'One section' : 'Whole day';
    const open = isOpen('videos', transcribed || Boolean(slateRun));
    const byMarkers = Boolean(vids && Array.isArray(vids.markerSpans) && vids.markerSpans.length);
    const menu = mode === 'videos' ? [
      { label: 'Refresh LPOS projects', onClick: () => call('lpos', () => api.listLposProjects()), disabled: ct.lposLoading },
      list.length > 0 && !byMarkers && { label: 'Find again', onClick: () => call('videos', () => api.findVideos({ offsetSec: offsetDraft, firstCode })), disabled: locked || !transcribed },
      byMarkers && api.findFromMarkers && { label: 'Read markers again', onClick: () => call('videos', () => api.findFromMarkers()), disabled: locked || !transcribed || !connected },
      byMarkers && api.findWithoutMarkers && { label: 'Split by slate instead', onClick: () => call('videos', () => api.findWithoutMarkers()), disabled: locked || !transcribed }
    ] : null;
    let actions = null;
    const addMarked = mode === 'videos' && !narr && api.addMarkedVideo && (
      <button type="button" className="btn small ghost" disabled={locked || Boolean(needs.videos) || !connected}
        title={!connected ? 'Needs Resolve' : needs.videos || 'One video from the In/Out on the multicam in Resolve'}
        onClick={() => call('videos', () => api.addMarkedVideo())}>Add from In/Out</button>
    );
    const fromMarkers = mode === 'videos' && !narr && api.findFromMarkers && (
      <button type="button" className={list.length ? 'btn small ghost' : btn('find')} disabled={locked || Boolean(needs.videos) || !connected}
        title={!connected ? 'Needs Resolve' : needs.videos || 'One video per duration marker on the multicam, named by the marker'}
        onClick={() => call('videos', () => api.findFromMarkers())}>{byMarkers ? 'Read markers again' : 'From markers'}</button>
    );
    if (slateRun) actions = cancelBtn('videos');
    else if (mode === 'videos' && !list.length) {
      actions = (
        <>
          {addMarked}
          {fromMarkers}
          <button type="button" className={btn('find')} disabled={locked || Boolean(needs.videos)} title={needs.videos || ''}
            onClick={() => call('videos', () => api.findVideos({ offsetSec: offsetDraft, firstCode, spans: null }))}>Find videos</button>
        </>
      );
    } else if (addMarked || fromMarkers) actions = <>{addMarked}{fromMarkers}</>;
    return (
      <CtStep key="videos" n={3} title="Videos" status={status} statusText={statusText}
        need={!transcribed ? needs.videos : null} open={open} onToggle={toggle('videos', open)}
        actions={actions} menu={menu}
        progress={slateRun ? <CtProgress text={slateRun.phase || 'Reading the slate'} startedAt={slateRun.startedAt} pct={slateRun.bar != null ? slateRun.bar : null} now={now} /> : null}
        errors={[errors.videos, errors.lpos].filter(Boolean)}>
        <div className="ct-grid">
          <CtRow label="Cut">
            <div className="ct-seg" role="radiogroup" aria-label="What to cut">
              {[['videos', 'Videos (slate)'], ['section', 'One section']].map(([k, t]) => (
                <button key={k} type="button" role="radio" aria-checked={mode === k} className={`ct-seg-btn${mode === k ? ' is-on' : ''}`}
                  disabled={busy || batchWaiting} onClick={() => setPlanMode(k)}>{t}</button>
              ))}
            </div>
          </CtRow>
          {mode === 'section' && (
            <CtRow label="Section">
              <label className="ct-check">
                <input type="checkbox" checked={planForm.useMarks} disabled={!connected || stepRunning}
                  onChange={(e) => {
                    setPlanForm({ ...planForm, useMarks: e.target.checked });
                    if (e.target.checked) call('videos', () => api.readMarks());
                  }} />
                <span>Resolve In/Out</span>
              </label>
              <input className="settings-input ct-tc" disabled={planForm.useMarks || stepRunning} aria-label="From"
                placeholder={day?.startTc || 'From'} value={planForm.useMarks ? (ct.marks?.fromTc || '') : planForm.start}
                onChange={(e) => setPlanForm({ ...planForm, start: e.target.value })} />
              <span className="dim">→</span>
              <input className="settings-input ct-tc" disabled={planForm.useMarks || stepRunning} aria-label="To"
                placeholder={day?.endTc || 'To'} value={planForm.useMarks ? (ct.marks?.toTc || '') : planForm.end}
                onChange={(e) => setPlanForm({ ...planForm, end: e.target.value })} />
            </CtRow>
          )}
          {mode === 'videos' && (
            <>
              <CtRow label="Slate">
                <select className="settings-input ct-grow-input" value={lposPick ? lposPick.id : ''} disabled={locked} aria-label="LPOS slate project"
                  onChange={(e) => {
                    const p = (ct.lposProjects || []).find((x) => x.id === e.target.value);
                    call('videos', () => api.updateSettings({ lposProject: p ? { id: p.id, name: p.name } : null }));
                  }}>
                  <option value="">{ct.lposLoading ? 'Loading…' : 'No slate (one video per recording)'}</option>
                  {lposPick && !(ct.lposProjects || []).some((p) => p.id === lposPick.id) && <option value={lposPick.id}>{lposPick.name}</option>}
                  {(ct.lposProjects || []).map((p) => <option key={p.id} value={p.id}>{p.client ? `${p.client} — ${p.name}` : p.name}</option>)}
                </select>
                {ct.lposError && <span className="tag danger">{ct.lposError}</span>}
              </CtRow>
              {lposPick && (
                <CtRow label="Offset · first code">
                  <input className="settings-input ct-num" inputMode="decimal" aria-label="Slate offset in seconds" disabled={locked}
                    placeholder={offset ? `Auto ${offset.auto} s` : 'Auto'} value={offsetDraft}
                    onChange={(e) => setOffsetDraft(e.target.value.replace(/[^\d.\-]/g, ''))} />
                  <input className="settings-input ct-num" aria-label="First J-code on this multicam" disabled={locked}
                    placeholder="First code" value={firstCode} onChange={(e) => setFirstCodeDraft(e.target.value)} />
                  {offset && <span className="dim ct-num-text">{offset.manual ? `using ${offset.used} s` : `auto ${offset.auto} s`}{vids.notes != null ? ` · ${vids.notes} J-codes` : ''}{!vids.firstCode && vids.shootDay && vids.shootDay.days > 1 && vids.shootDay.date ? ` · ${vids.shootDay.date}` : ''}</span>}
                  {!vids?.firstCode && vids?.shootDay && !vids.shootDay.sure && <span className="tag warning">Shoot day unclear · enter first code</span>}
                </CtRow>
              )}
              {day && (
                <CtRow label="Slate angle">
                  <select className="settings-input ct-select" aria-label="Slate angle" disabled={locked || Boolean(slateRun)} value={ct.slateAngle || ''}
                    onChange={(e) => call('videos', () => api.setSlateAngle(e.target.value))}>
                    <option value="">Off</option>
                    {sortedAngles.map((a) => <option key={a} value={a}>{a}</option>)}
                  </select>
                  {api.getSlateFrame && (
                    <button type="button" className="btn small ghost" disabled={locked || !ct.slateAngle || Boolean(slateRun)}
                      onClick={() => setBoxOpen(true)}>{ct.slateBox ? 'Code box · set' : 'Code box'}</button>
                  )}
                  {!slateRun && (
                    <button type="button" className="btn small ghost" disabled={locked || !ct.slateAngle || !transcribed}
                      onClick={() => call('videos', () => api.readSlate())}>{ct.slateInfo && (ct.slateInfo.frames || ct.slateInfo.boxMissing) ? 'Read again' : 'Read slate'}</button>
                  )}
                  {!slateRun && ct.slateInfo && ct.slateInfo.frames
                    ? <span className="dim ct-num-text">{ct.slateInfo.codes} codes · {ct.slateInfo.unreadable} unreadable{ct.slateInfo.cost ? ` · ${ctMoney(ct.slateInfo.cost)}` : ''}</span>
                    : null}
                  {!slateRun && ct.slateInfo && (ct.slateInfo.needsClaude > 0 || ct.slateInfo.boxMissing) && (
                    <>
                      <span className="tag warning">{ct.slateInfo.boxMissing ? 'Code tile not found' : `${ct.slateInfo.needsClaude} frames unread`}</span>
                      <button type="button" className="btn small ghost" disabled={locked || !ct.slateInfo.hasKey}
                        title={ct.slateInfo.hasKey ? '' : 'Add a Claude API key in Settings'}
                        onClick={() => call('videos', () => api.readSlate({ useClaude: true }))}>
                        Ask Claude{ct.slateInfo.estimate ? ` · ≈ ${ctMoney(Math.max(0.01, ct.slateInfo.estimate))}` : ''}
                      </button>
                    </>
                  )}
                </CtRow>
              )}
              {list.length > 0 && (
                <div className="ct-vtable" role="table" aria-label="Videos">
                  <div className="ct-vrow ct-vhead" role="row">
                    <span />
                    <span>Name</span>
                    <span>Start – End</span>
                    <span>Length</span>
                    <span>Type</span>
                    <span>Plan</span>
                    <span>Flags</span>
                    <span />
                  </div>
                  {list.map((v, i) => (
                    <CtVideoRow key={v.id} v={v} next={list[i + 1]} soloDefault={soloDefault} locked={locked} busy={busy}
                      estimate={batchDraft && batch.items ? batch.items[v.id] : null}
                      onPatch={(patch) => call('videos', () => api.updateVideo(v.id, patch))}
                      onRetry={() => call('plan', () => api.planVideos({ ...planForm_, ids: [v.id] }))}
                      onJoin={api.joinVideos && !byMarkers ? () => call('videos', () => api.joinVideos([v.id, list[i + 1].id])) : null}
                      onSplit={api.splitVideo ? () => call('videos', () => api.splitVideo(v.id)) : null} />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </CtStep>
    );
  }

  // ── 3 Chapters (narration): the manuscript splits the read into chapters ──
  function renderChapters() {
    const locked = busy || batchWaiting;
    const ticked = list.filter((v) => v.include);
    const ms = ct.manuscript;
    const load = () => call('videos', () => api.setManuscript());
    const none = () => call('videos', () => api.setManuscript({ clear: true }));
    const open = isOpen('videos', transcribed);
    const menu = [
      list.length > 0 && { label: 'Change manuscript', onClick: load, disabled: locked || !transcribed },
      { label: ms ? 'Drop the manuscript (split at slides)' : 'No manuscript (split at slides)', onClick: none, disabled: locked || !transcribed }
    ];
    return (
      <CtStep key="videos" n={3} title="Chapters" status={list.length ? 'done' : 'pending'}
        statusText={list.length ? `${ticked.length} of ${list.length} ticked · ${ticked.reduce((t, v) => t + v.minutes, 0).toFixed(1)} min` : ''}
        need={!transcribed ? needs.videos : null} open={open} onToggle={toggle('videos', open)}
        actions={!list.length && (
          <button type="button" className={btn('find')} disabled={locked || Boolean(needs.videos)} title={needs.videos || ''} onClick={load}>Load manuscript</button>
        )}
        menu={menu} errors={[errors.videos].filter(Boolean)}>
        <div className="ct-grid">
          <CtRow label="Manuscript">
            {ms ? <span>{ms.file} <span className="dim">· {ms.chapters.length} chapter{ms.chapters.length === 1 ? '' : 's'} · {ms.words.toLocaleString()} words</span></span>
              : <span className="dim">{list.length ? 'None' : 'Word or text file'}</span>}
          </CtRow>
          {list.length > 0 && (
            <div className="ct-vtable" role="table" aria-label="Chapters">
              <div className="ct-vrow ct-vhead" role="row">
                <span />
                <span>Name</span>
                <span>Start – End</span>
                <span>Length</span>
                <span>Type</span>
                <span>Plan</span>
                <span>Flags</span>
                <span />
              </div>
              {list.map((v) => (
                <CtVideoRow key={v.id} v={v} next={null} soloDefault={soloDefault} locked={locked} busy={busy}
                  estimate={batchDraft && batch.items ? batch.items[v.id] : null}
                  onPatch={(patch) => call('videos', () => api.updateVideo(v.id, patch))}
                  onRetry={() => call('plan', () => api.planVideos({ ...planForm_, ids: [v.id] }))}
                  onJoin={null} onSplit={null} />
              ))}
            </div>
          )}
        </div>
      </CtStep>
    );
  }

  // ── 4 Plan: how to cut — Claude's edit (live or a half-price batch) ────────
  function renderPlan() {
    const st = steps.plan;
    const r = reportBits('plan', st);
    const running = st.status === 'running';
    const summary = st.data;
    const editing = ct.planKind && !running;
    const vsum = mode === 'videos' && list.length ? `${list.filter((v) => v.include && v.plan && v.plan.status === 'planned').length} of ${list.filter((v) => v.include).length} planned` : null;
    const open = isOpen('plan', running || st.status === 'failed' || next === 'plan' || batchWaiting || Boolean(stale.plan));
    const tickedEst = est && est.ticked;
    const formLocked = stepRunning || batchWaiting;

    let actions = null;
    if (running) actions = cancelBtn('plan');
    else if (mode === 'videos' && batchDraft) {
      actions = (
        <>
          <button type="button" className="btn small ghost" disabled={busy || ct.sending} onClick={() => call('plan', () => api.discardBatch())}>Discard</button>
          <button type="button" className={btn('batch-send')} disabled={busy || ct.sending} onClick={() => call('plan', () => api.submitBatch())}>
            {ct.sending ? 'Sending…' : `Send batch · ≈ ${ctMoney(batch.estimate)}`}
          </button>
        </>
      );
    } else if (mode === 'videos' && batchLive) {
      actions = (
        <button type="button" className="btn small danger" disabled={batch.status === 'canceling'} onClick={() => call('plan', () => api.cancelBatch())}>Cancel batch</button>
      );
    } else if (mode === 'videos' && batchToCollect) {
      actions = <button type="button" className={btn('batch-collect')} disabled={busy} onClick={() => call('plan', () => api.collectBatch())}>Collect</button>;
    } else if (mode === 'videos') {
      const dis = busy || Boolean(needs.plan);
      actions = (
        <>
          <button type="button" className="btn small ghost" disabled={dis} title={needs.plan || 'Half price, back within 24 h'}
            onClick={() => call('plan', () => api.prepareBatch(planForm_))}>Batch{tickedEst ? ` · ≈ ${ctMoney(tickedEst.batch)}` : ''}</button>
          <button type="button" className={btn('plan')} disabled={dis} title={needs.plan || ''}
            onClick={() => call('plan', () => api.planVideos(planForm_))}>{ct.videosReady ? 'Plan again' : 'Plan'}{tickedEst ? ` · ≈ ${ctMoney(tickedEst.live)}` : ''}</button>
        </>
      );
    } else if (ct.planKind) {
      // In/Out section: a half-price batch too — the In/Out becomes one video, batched (Jordan 2026-12-08)
      const markBatch = planForm.useMarks && !narr && api.prepareMarkedBatch;
      actions = (
        <>
          {markBatch && (
            <button type="button" className="btn small ghost" disabled={busy || Boolean(needs.plan) || !connected}
              title={!connected ? 'Needs Resolve' : needs.plan || 'Half price, back within 24 h · the In/Out becomes one video'}
              onClick={() => call('plan', () => api.prepareMarkedBatch({ roles, sliderShows, direction: directionDraft, delivery })).then((res) => { if (res && res.ok !== false) setPlanMode('videos'); })}>Batch</button>
          )}
          <button type="button" className={btn('plan')} disabled={busy || Boolean(needs.plan)} title={needs.plan || ''}
            onClick={() => call('plan', () => api.runPlan({ ...planForm, delivery, roles, sliderShows, direction: directionDraft }))}>{ct.planExists ? 'Plan again' : 'Plan'}</button>
        </>
      );
    }
    const menu = [
      ...r.items,
      mode === 'section' && ct.planExists && { label: 'Use existing plan', onClick: () => call('plan', () => api.useExistingPlan()), disabled: busy },
      mode === 'videos' && batchLive && { label: 'Refresh batch', onClick: () => call('plan', () => api.refreshBatch()) }
    ];
    return (
      <CtStep key="plan" n={4} title="Plan" status={statusOf('plan')}
        statusText={stale.plan ? statusTextOf('plan') : batchLive ? 'Batch in the queue' : vsum || statusTextOf('plan')}
        need={!running && !ok('plan') ? needs.plan : null} open={open} onToggle={toggle('plan', open)}
        actions={actions} menu={menu} progress={running ? ctStepProgress(st, now) : null} errors={errs('plan')} report={r.el}>
        <div className="ct-grid">
          {editing && (
            <>
              {narr ? (
                <CtRow label="Model"><span className="dim">{ct.settings.claudeModel === 'claude-sonnet-5-5' ? 'Sonnet 5.5' : 'Opus 5.5'}</span></CtRow>
              ) : (
              <CtRow label={mode === 'videos' ? 'Solo videos' : 'Delivery'}>
                <select className="settings-input ct-select" value={mode === 'videos' ? soloDefault : delivery} disabled={formLocked} aria-label="Delivery"
                  onChange={(e) => setPlanForm({ ...planForm, delivery: e.target.value })}>
                  {(solo || mode === 'videos') && <option value="scripted">Scripted</option>}
                  {(solo || mode === 'videos') && <option value="free">Free talk</option>}
                  {!solo && mode !== 'videos' && <option value="convo">Conversation</option>}
                  <option value="stage">Stage</option>
                </select>
                <span className="dim">{ct.settings.claudeModel === 'claude-sonnet-5-5' ? 'Sonnet 5.5' : 'Opus 5.5'}</span>
              </CtRow>
              )}
              <CtRow label="Direction">
                <textarea className="settings-input ct-direction" rows={3} value={directionDraft} aria-label="Direction for Claude" disabled={formLocked}
                  onChange={(e) => setDirectionDraft(e.target.value)} />
              </CtRow>
            </>
          )}
          {batch && mode === 'videos' && (
            <CtRow label="Batch">
              {batchDraft && (
                <span>{Object.keys(batch.items || {}).length} videos · ≈ {ctMoney(batch.estimate)} <span className="dim">(live ≈ {ctMoney(batch.liveEstimate)})</span></span>
              )}
              {batchDraft && (batch.skipped || []).map((x) => <span key={x} className="tag warning">{x}</span>)}
              {batchDraft && (batch.replans || []).length > 0 && (
                <span className="tag warning" title={batch.replans.join(', ')}>{batch.replans.length} already planned</span>
              )}
              {batchLive && batch.counts && (
                <div className="ct-grow-block">
                  <CtProgress text={`Sent ${batch.submittedAt ? ctWhen(batch.submittedAt) : ''}`} startedAt={null} now={now}
                    pct={Math.round(((batch.counts.succeeded + batch.counts.errored + batch.counts.canceled + batch.counts.expired) / Math.max(1, Object.values(batch.items || {}).reduce((n, x) => n + (x.parts || 1), 0))) * 100)} />
                </div>
              )}
              {!batchDraft && !batchLive && (
                <span className="dim">{batch.collected ? 'Collected' : 'Ended'}{batch.spent != null ? ` · ${ctMoney(batch.spent)}` : ''}</span>
              )}
              {batchRetry && (
                <button type="button" className="btn small" disabled={busy} title="Free: reuses Claude's answers from this batch"
                  onClick={() => call('plan', () => api.collectBatch({ retry: true }))}>Collect again</button>
              )}
              {batch.collectError && <span className="tag danger">{batch.collectError}</span>}
            </CtRow>
          )}
          {mode === 'videos' && est && est.spent ? (
            <CtRow label="Spent"><span className="dim">{ctMoney(est.spent.usd)} on {est.spent.videos} planned</span></CtRow>
          ) : null}
          {summary && summary.pieces !== undefined && mode === 'section' && (
            <CtRow label="Result">
              <span>{summary.pieces} pieces · {summary.removals} removals{summary.keptMin != null ? ` · ${summary.keptMin.toFixed(1)} min kept` : ''}</span>
              <span className="dim">{Object.entries(summary.angles).map(([a, n]) => `${a} × ${n}`).join(' · ')}</span>
              {ct.mc && summary.multicam && summary.multicam !== ct.mc && <span className="tag warning">Plan is for {summary.multicam}</span>}
            </CtRow>
          )}
        </div>
      </CtStep>
    );
  }

  // ── 5 Build ───────────────────────────────────────────────────────────────
  function renderBuild() {
    const st = steps.build;
    const r = reportBits('build', st);
    const running = st.status === 'running';
    const open = isOpen('build', running || st.status === 'failed' || next === 'build');
    return (
      <CtStep key="build" n={5} title="Build" status={statusOf('build')} statusText={statusTextOf('build')}
        need={!running && !ok('build') ? needs.build : null} open={open} onToggle={toggle('build', open)}
        actions={!running && (
          <button type="button" className={btn('build')} disabled={busy || Boolean(needs.build)} title={needs.build || ''}
            onClick={() => call('build', () => api.runBuild({}))}>
            {st.status === 'pending' ? 'Build' : 'Build again'}{mode === 'videos' && ct.videosReady ? ` · ${ct.videosReady}` : ''}
          </button>
        )}
        menu={r.items} progress={running ? ctStepProgress(st, now) : null} errors={errs('build')} report={r.el}>
        <div className="ct-grid">
          <CtRow label="Sequence bin">
            <select className="settings-input ct-select" value={seqBin || ''} disabled={stepRunning} aria-label="Sequence bin"
              onChange={(e) => call('build', () => api.updateSettings({ seqBin: e.target.value }))}>
              <option value="">Leave in place</option>
              {binChoices.map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
          </CtRow>
        </div>
      </CtStep>
    );
  }

  // ── Review: Check (runs after every Build) and Compare, one timeline picker ──
  function renderReview() {
    const roughBase = ct.label && !(vids && vids.active) ? `${ct.label} rough cut` : '';
    const anyRun = ['check', 'compare', 'score'].some((k) => steps[k] && steps[k].status === 'running');
    const sub = (key, title, verb, result) => {
      const st = steps[key];
      const r = reportBits(key, st);
      const running = st.status === 'running';
      return (
        <CtStep key={key} n={null} title={title} status={st.status} statusText={ctStatusText(st, now)}
          need={!running && st.status === 'pending' ? needs.review : null} open
          actions={!running && (
            <button type="button" className="btn small ghost" disabled={busy || Boolean(needs.review)} title={needs.review || ''}
              onClick={() => call(key, () => (key === 'check' ? api.runCheck({ timeline: reviewTimeline })
                : key === 'score' ? api.runScore() : api.runCompare({ timeline: reviewTimeline })))}>
              {st.status === 'pending' ? verb : `${verb} again`}
            </button>
          )}
          menu={r.items} progress={running ? ctStepProgress(st, now) : null} errors={errs(key)} report={r.el}>
          {st.data && <div className="ct-result">{result(st.data)}</div>}
        </CtStep>
      );
    };
    return (
      <section className="ct-review">
        <div className="ct-review-head">
          <h3 className="ct-review-title">Review</h3>
          <select className="settings-input ct-grow-input" value={reviewTimeline} disabled={anyRun} aria-label="Timeline to review"
            onFocus={loadTimelines} onChange={(e) => setReviewTimeline(e.target.value)}>
            <option value="">{roughBase ? `All ${roughBase}s` : 'All rough cuts'}</option>
            {timelines.filter((t) => !roughBase || t !== roughBase).map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>
        {sub('check', 'Check', 'Check', (d) => (
          <>
            <span className="ct-swatch red" title="Red markers">{d.red}</span>
            <span className="ct-swatch yellow" title="Yellow markers">{d.yellow}</span>
            {d.repeats ? <span className="ct-swatch purple" title="Repeats">{d.repeats}</span> : null}
            <span className="dim">{Object.entries(d.kinds || {}).map(([k, n]) => `${k} × ${n}`).join(' · ')}</span>
          </>
        ))}
        {sub('compare', 'Compare', 'Compare', (d) => (
          <span className="dim">
            {d.changed} of {d.timelines} changed · words +{d.restored} −{d.cut}
            {d.finished || d.clipped ? ` · word ends +${d.finished || 0} −${d.clipped || 0}` : ''}
          </span>
        ))}
        {steps.score && sub('score', 'Score', 'Score', (d) => (
          <span className="dim">
            {d.changes} changes · Check {d.check.caught}/{d.check.flags} · joins {d.join.caught}/{d.join.flags} · read {d.read.caught}/{d.read.flags}
          </span>
        ))}
      </section>
    );
  }

  return (
    <div className="page-stack ct-page">
      <div className="ct-head">
        <h2 className="section-title">Cut-through</h2>
        <span className="tag ct-beta">Beta</span>
        {ct.project && <span className="dim ct-project">{ct.project}</span>}
        {!queue.items.length && !queueShown && (
          <button type="button" className="btn small ghost ct-queue-open" disabled={!connected} onClick={() => setQueueShown(true)}>Queue</button>
        )}
        {!headless.items.length && !overnightShown && (
          <button type="button" className="btn small ghost" onClick={() => setOvernightShown(true)}>Background</button>
        )}
      </div>

      {(headless.items.length > 0 || overnightShown) && (
        <CtOvernight headless={headless} steps={steps} project={ct.project} busy={Boolean(ct.busy) || Boolean(queue.running)} error={errors.overnight}
          current={ct.label}
          onAdd={() => setOvernightAddOpen(true)}
          onRun={() => call('overnight', () => api.headlessRun())}
          onStop={() => call('overnight', () => api.headlessStop())}
          onRemove={(label) => call('overnight', () => api.headlessRemove(label))}
          onApprove={(label) => call('overnight', () => api.headlessApprove({ label }))}
          onBuildAll={() => call('overnight', () => api.headlessBuildAll())}
          buildAll={ct.buildAll || null}
          onOpen={(it) => call('select', () => api.select({ mc: it.folder, label: it.label, source: 'folder' }))} />
      )}

      {(queue.items.length > 0 || queueShown) && (
        <CtQueue queue={queue} steps={steps} project={ct.project} busy={Boolean(ct.busy) || needsFolder || !connected} error={errors.queue}
          current={ct.label}
          onAdd={() => { setQueuePickerOpen(true); if (!ct.multicamsLoading) call('multicams', () => api.listMulticams()); }}
          onRun={() => call('queue', () => api.queueRun())}
          onStop={() => call('queue', () => api.queueStop())}
          onClear={() => { setQueueShown(false); call('queue', () => api.queueClear()); }}
          onRemove={(label) => call('queue', () => api.queueRemove(label))}
          onOpen={(it) => call('select', () => api.select({ mc: it.mc, label: it.label, source: 'multicam' }))} />
      )}

      {batchLive && (
        <div className="ct-banner" role="status">
          Batch in the queue{batch.counts ? ` · ${batch.counts.succeeded + batch.counts.errored + batch.counts.canceled + batch.counts.expired}/${Object.values(batch.items || {}).reduce((n, x) => n + (x.parts || 1), 0)}` : ''}
          {batch.submittedAt ? ` · sent ${ctWhen(batch.submittedAt)}` : ''}
        </div>
      )}

      <CtSetup ct={ct} now={now}
        onInstall={() => call('setup', () => api.installPack())}
        onCancel={() => call('setup', () => api.cancel())}
        onTest={() => call('setup', () => api.testPack())}
        onOpenSettings={openSettingsAtKey} />
      {errors.setup && <div className="notice error">{errors.setup}</div>}

      <section className="panel ct-panel">
        <div className="ct-grid">
          <CtRow label="Source">
            {ct.mc
              ? <span className="ct-path" title={ct.mc}>{ct.mc} <span className="dim">· {ct.source === 'timeline' ? 'Audio timeline' : 'Multicam'}</span></span>
              : <span className="dim">{!connected ? 'Resolve not connected' : 'Nothing chosen'}</span>}
            <button type="button" className={`btn small${!ct.mc && connected ? '' : ' ghost'}`} disabled={!connected || stepRunning}
              onClick={() => { setPickerOpen(true); if (!ct.multicamsLoading) call('multicams', () => api.listMulticams()); }}>{ct.mc ? 'Change' : 'Choose'}</button>
          </CtRow>
          <CtRow label="Label">
            <input className="settings-input ct-label" value={labelDraft} disabled={stepRunning} aria-label="Label"
              onChange={(e) => setLabelDraft(e.target.value)} onBlur={commitLabel}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
          </CtRow>
          {ct.project && (
            <CtRow label="Run folder">
              {runFolder ? <span className="ct-path" title={runFolder}>{runFolder}</span> : <span className="tag warning">Not set</span>}
              <button type="button" className={`btn small${next === 'folder' ? '' : ' ghost'}`} disabled={stepRunning} onClick={chooseRunFolder}>{runFolder ? 'Change' : 'Choose'}</button>
            </CtRow>
          )}
        </div>
        {errors.folder && <div className="notice error">{errors.folder}</div>}
        {ct.multicamsError && <div className="notice error">{ct.multicamsError}</div>}
        {dupe && <div className="notice warning">More than one multicam is named {ct.mc}</div>}
        {errors.select && <div className="notice error">{errors.select}</div>}
        {errors.multicams && <div className="notice error">{errors.multicams}</div>}
      </section>

      {renderPrep()}
      {renderTranscribe()}
      {narr ? renderChapters() : renderVideos()}
      {renderPlan()}
      {renderBuild()}
      {!narr && renderReview()}

      {overnightAddOpen && (
        <CtOvernightAdd project={ct.project}
          onClose={() => setOvernightAddOpen(false)}
          onAdd={(run) => { setOvernightAddOpen(false); call('overnight', () => api.headlessAdd(run)); }} />
      )}

      {queuePickerOpen && (
        <CtQueuePicker multicams={mcOptions} queued={queue.items.map((it) => it.mc)} loading={ct.multicamsLoading}
          onRefresh={() => call('multicams', () => api.listMulticams())}
          onClose={() => setQueuePickerOpen(false)}
          onAdd={(mcs) => { setQueuePickerOpen(false); call('queue', () => api.queueAdd(mcs)); }} />
      )}

      {pickerOpen && (
        <CtSourcePicker multicams={mcOptions} audio={ct.audioTimelines || []} loading={ct.multicamsLoading}
          current={ct.mc ? { name: ct.mc, source: ct.source } : null}
          onRefresh={() => call('multicams', () => api.listMulticams())}
          onClose={() => setPickerOpen(false)}
          onPick={(name, source) => { setPickerOpen(false); call('select', () => api.select({ mc: name, source })); }} />
      )}

      {rulesOpen && (
        <AngleRulesDialog mc={ct.mc} angles={usable} roles={roles} rules={ct.angleRules || []} busy={rulesBusy} error={errors.rules}
          onCancel={() => setRulesOpen(false)}
          onSave={(list_) => {
            setRulesBusy(true);
            call('rules', () => api.saveAngleRules({ rules: list_, roles, sliderShows })).then((r) => {
              setRulesBusy(false);
              if (r) setRulesOpen(false);
            });
          }} />
      )}

      {boxOpen && (
        <SlateBoxDialog api={api} angle={ct.slateAngle} onClose={(res) => { if (res) apply(res, 'videos'); setBoxOpen(false); }} />
      )}

      <section className="panel ct-step ct-settings" ref={settingsRef}>
        <div className="ct-step-head">
          <button type="button" className="ct-step-titles ct-step-toggle" aria-expanded={settingsOpen} onClick={() => setSettingsOpen(!settingsOpen)}>
            <h3 className="ct-step-title">Settings</h3>
            <span className={`ct-chevron${settingsOpen ? ' is-open' : ''}`} aria-hidden="true">›</span>
          </button>
        </div>
        {settingsOpen && (
          <div className="ct-grid">
            <CtRow label="Claude model">
              <select className="settings-input ct-select" value={ct.settings.claudeModel} disabled={stepRunning}
                onChange={(e) => call('settings', () => api.updateSettings({ claudeModel: e.target.value }))}>
                <option value="claude-opus-5-5">Opus 5.5</option>
                <option value="claude-sonnet-5-5">Sonnet 5.5</option>
              </select>
            </CtRow>
            <CtRow label="Claude API key">
              <input ref={keyRef} className="settings-input ct-grow-input" type="password" autoComplete="off" value={keyDraft}
                placeholder={ct.settings.claudeKey || 'Not set'}
                onChange={(e) => setKeyDraft(e.target.value)}
                onBlur={() => {
                  if (!keyDraft.trim()) return;
                  call('settings', () => api.updateSettings({ anthropicKey: keyDraft.trim() })).then(() => setKeyDraft(''));
                }} />
            </CtRow>
            <CtRow label="Energy hints">
              <input type="checkbox" checked={ct.settings.energyHints !== false} disabled={stepRunning} aria-label="Energy hints"
                onChange={(e) => call('settings', () => api.updateSettings({ energyHints: e.target.checked }))} />
            </CtRow>
            <CtRow label="Slider motion">
              <input type="checkbox" checked={ct.settings.sliderMotion !== false} disabled={stepRunning} aria-label="Slider motion"
                onChange={(e) => call('settings', () => api.updateSettings({ sliderMotion: e.target.checked }))} />
            </CtRow>
            <CtRow label="Round 2 after Build">
              <input type="checkbox" checked={ct.settings.round2 !== false} disabled={stepRunning} aria-label="Round 2 after Build"
                onChange={(e) => call('settings', () => api.updateSettings({ round2: e.target.checked }))} />
            </CtRow>
            <CtRow label="Transcription pack">
              <span className="dim">{ct.settings.pack ? ct.settings.pack.version : 'Not installed'}</span>
              {ct.settings.pack && (
                <button type="button" className="btn small ghost" disabled={Boolean(ct.setup && (ct.setup.installing || (ct.setup.test && ct.setup.test.running)))}
                  onClick={() => call('settings', () => api.testPack())}>{ct.setup && ct.setup.test && ct.setup.test.running ? 'Testing…' : 'Test'}</button>
              )}
              {ct.setup && ct.setup.test && ct.setup.test.ok && <span className="tag success">OK</span>}
            </CtRow>
            <CtRow label="">
              <button type="button" className="ct-link" aria-expanded={advancedOpen} onClick={() => setAdvancedOpen(!advancedOpen)}>
                {advancedOpen ? 'Hide advanced' : 'Advanced'}
              </button>
            </CtRow>
            {advancedOpen && (
              <>
                <CtRow label="Transcribe minutes">
                  <input className="settings-input ct-num" inputMode="numeric" placeholder="All" value={minutes} aria-label="Transcribe only the first minutes"
                    onChange={(e) => setMinutes(e.target.value.replace(/[^\d.]/g, ''))} />
                </CtRow>
                <CtRow label="Cut-through folder">
                  <input className="settings-input ct-grow-input" value={settingsDraft.pipelineDir} disabled={stepRunning}
                    onChange={(e) => setSettingsDraft({ ...settingsDraft, pipelineDir: e.target.value })}
                    onBlur={() => call('settings', () => api.updateSettings({ pipelineDir: settingsDraft.pipelineDir }))} />
                </CtRow>
                <CtRow label="Pack folder">
                  <input className="settings-input ct-grow-input" value={settingsDraft.packFolder || ''}
                    onChange={(e) => setSettingsDraft({ ...settingsDraft, packFolder: e.target.value })}
                    onBlur={() => call('settings', () => api.updateSettings({ packFolder: settingsDraft.packFolder }).then((r) => { api.checkSetup(); return r; }))} />
                </CtRow>
                <CtRow label="Whisper Python">
                  <input className="settings-input ct-grow-input" value={settingsDraft.wxPython} disabled={stepRunning}
                    onChange={(e) => setSettingsDraft({ ...settingsDraft, wxPython: e.target.value })}
                    onBlur={() => call('settings', () => api.updateSettings({ wxPython: settingsDraft.wxPython }))} />
                </CtRow>
              </>
            )}
          </div>
        )}
        {errors.settings && <div className="notice error">{errors.settings}</div>}
      </section>
    </div>
  );
}
