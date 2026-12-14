/**
 * CardIngestOverlay — camera card (SD / CFexpress) ingest to the NAS.
 *
 * Two views, driven by the main-process engine (workers/card_ingest.js):
 *   check — every mounted card, checked against the ledger and its destination:
 *           to copy / already on NAS / renamed / unfinalized; a destination per
 *           card; nothing copies until Start ingest. Files to copy can be
 *           deselected (they stay on the card), a card holding both clips
 *           and stills can send the stills to their own folder, and extra
 *           destinations (each a color) take whichever files are clicked
 *           while that color is selected — e.g. three projects on one card
 *   run   — the engine's run snapshot: progress while running, then the report
 *           (safe to format, renames, failures) and an optional Resolve import
 *
 * The run lives in the main process, so this overlay can close and reopen
 * mid-copy. App opens it when a card is inserted.
 *
 * Props: open, onClose, resolveConnected, resolveProject, onLog
 */
const CARD_IMPORT_DEFAULT_BIN = 'FOOTAGE / CARDS';

function ciBytes(n) {
  if (!n || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1000)));
  return `${(n / Math.pow(1000, i)).toFixed(i < 2 ? 0 : 1)} ${units[i]}`;
}

function ciDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

// Check-view file status → dot + label.
const CI_CHECK_STATE = {
  'copy':        { dot: 'is-pending', cls: 'accent',  label: () => 'Copy' },
  'rename':      { dot: 'is-pending', cls: 'info',    label: (f) => `Name taken · copy as ${f.destName}` },
  'on-nas':      { dot: 'is-skipped', cls: 'dim',     label: () => 'On NAS' },
  'unfinalized': { dot: 'is-error warning', cls: 'warning', label: () => 'Unfinalized · repair in camera' },
  'error':       { dot: 'is-error',   cls: 'danger',  label: () => 'Unreadable' },
  'skipped':     { dot: 'is-skipped', cls: 'dim',     label: () => 'Skipped' },
};

// A file the editor can deselect: one that would be copied.
const ciPickable = (f) => f.status === 'copy' || f.status === 'rename';
const CI_NO_SKIP = new Set();

// Run-view file state → dot + label.
const CI_RUN_STATE = {
  waiting:     { dot: 'is-pending', cls: 'dim',     label: () => 'Waiting' },
  copying:     { dot: 'is-active',  cls: 'info',    label: (f) => `Copying ${f.size ? Math.floor((f.copyBytes / f.size) * 100) : 0}%` },
  verifying:   { dot: 'is-active',  cls: 'info',    label: () => 'Verifying' },
  copied:      { dot: 'is-done',    cls: 'success', label: () => 'Verified' },
  'on-nas':    { dot: 'is-skipped', cls: 'dim',     label: () => 'On NAS' },
  unfinalized: { dot: 'is-error warning', cls: 'warning', label: () => 'Unfinalized' },
  failed:      { dot: 'is-error',   cls: 'danger',  label: () => 'Failed' },
  skipped:     { dot: 'is-skipped', cls: 'dim',     label: () => 'Skipped' },
  canceled:    { dot: 'is-skipped', cls: 'dim',     label: () => 'Canceled' },
};

// Thumbnails come from the main process as data URLs (the camera's own
// THMBNL JPG, a still's companion JPG, else one ffmpeg frame). Cached here
// for the session so reopening the overlay doesn't refetch.
const ciThumbCache = new Map();

function CiThumb({ root, relPath, size = 'row' }) {
  const key = `${root}|${relPath}`;
  const [url, setUrl] = React.useState(() => ciThumbCache.get(key));
  React.useEffect(() => {
    if (ciThumbCache.has(key)) { setUrl(ciThumbCache.get(key)); return undefined; }
    let alive = true;
    window.cardIngestAPI?.thumbnail(root, relPath).then(res => {
      const u = res?.ok ? res.data : null;
      ciThumbCache.set(key, u);
      if (alive) setUrl(u);
    });
    return () => { alive = false; };
  }, [key]);
  return url
    ? <img className={`ci-thumb ci-thumb--${size}`} src={url} alt="" loading="lazy" />
    : <span className={`ci-thumb ci-thumb--${size} is-empty`} aria-hidden="true" />;
}

const CI_STRIP_MAX = 8;

// Destination colors: [0] the card's main folder, then extra destinations.
const CI_DEST_COLORS = ['#dbaf5f', '#5b9bd5', '#c084d6', '#5fbfa8', '#e08a6a'];
const CI_MAX_EXTRA = CI_DEST_COLORS.length - 1;
const CI_NO_EXTRA = [];
const CI_NO_ROUTES = {};

const ciParent = (p) => (p || '').replace(/[\\/][^\\/]*$/, '');
const ciBase = (p) => (p || '').split(/[\\/]/).filter(Boolean).pop() || p;

// The shoot folder a cut-through run reads: the folder above the card folders (A CAM, CAM 1, AUDIO, 4K…)
const CI_CARD_DIR_RE = /^(?:[A-D]\s*[-_ ]?\s*CAM|CAM\s*\d+|AUDIO|SOUND|MIXER|4K|HD|UHD|ATEM|STILLS|PHOTOS)$/i;
function ciShootFolder(paths) {
  const split = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/);
  const parts = paths.filter(Boolean).map(split);
  if (!parts.length) return '';
  let common = parts[0];
  for (const p of parts.slice(1)) {
    let i = 0;
    while (i < common.length && i < p.length && common[i].toLowerCase() === p[i].toLowerCase()) i += 1;
    common = common.slice(0, i);
  }
  while (common.length > 1 && CI_CARD_DIR_RE.test(common[common.length - 1].trim())) common = common.slice(0, -1);
  const sep = String(paths.find(Boolean)).includes('\\') ? '\\' : '/';
  return common.join(sep);
}

function CardIngestOverlay({ open, onClose, resolveConnected, resolveProject, onLog }) {
  const [cards, setCards]       = React.useState([]);
  const [dests, setDests]       = React.useState({});      // root → folder
  const [stillDests, setStillDests] = React.useState({});  // root → photos folder ('' = same as clips)
  const [deselected, setDeselected] = React.useState({});  // root → Set of relPaths not to copy
  const [extraDests, setExtraDests] = React.useState({});  // root → [{ id, path }] (color = index + 1)
  const [routes, setRoutes]     = React.useState({});      // root → { relPath: extra id }
  const [brush, setBrush]       = React.useState({});      // root → 'main' | extra id (what a click assigns)
  const lastPick = React.useRef({});                       // root → index of the last file clicked
  const [excluded, setExcluded] = React.useState(() => new Set());
  const [checks, setChecks]     = React.useState({});      // root → check result
  const [checking, setChecking] = React.useState(false);
  const [expanded, setExpanded] = React.useState(() => new Set());
  const [lastDest, setLastDest] = React.useState('');
  const [run, setRun]           = React.useState(null);
  const [view, setView]         = React.useState(() => {
    try { return localStorage.getItem('cardIngest.view') === 'grid' ? 'grid' : 'list'; } catch (_) { return 'list'; }
  });
  const [starting, setStarting] = React.useState(false);
  const [autoCut, setAutoCut]   = React.useState(() => localStorage.getItem('ciAutoCut') === '1');
  const [cutFolder, setCutFolder] = React.useState('');    // '' = the folder above the card folders
  const [error, setError]       = React.useState(null);
  const checkSeq = React.useRef(0);
  const [recheck, setRecheck]   = React.useState(0);
  const [deep, setDeep]         = React.useState(null);   // deep scan progress / result

  // Resolve import (report view)
  const [importBin, setImportBin]       = React.useState(CARD_IMPORT_DEFAULT_BIN);
  const [binTree, setBinTree]           = React.useState([]);
  const [importState, setImportState]   = React.useState('idle'); // idle|running|done|error
  const [importResult, setImportResult] = React.useState(null);
  const [importFolder, setImportFolder] = React.useState(null); // null = not chosen yet; '' = all folders

  // Open: pick up a run in flight (or its report), else list cards.
  React.useEffect(() => {
    if (!open || !window.cardIngestAPI) return;
    setError(null);
    setImportState('idle');
    setImportResult(null);
    setImportFolder(null);
    window.cardIngestAPI.snapshot().then(r => setRun(r?.data || null));
    window.cardIngestAPI.lastDest().then(r => setLastDest(r?.data || ''));
    window.cardIngestAPI.listCards().then(r => { if (r?.ok) setCards(r.data || []); });
    const offCards  = window.cardIngestAPI.onCards(({ cards: next }) => setCards(next || []));
    const offUpdate = window.cardIngestAPI.onUpdate((snap) => setRun(snap));
    const offDeep   = window.cardIngestAPI.onDeepScan((p) => setDeep(p));
    return () => { offCards(); offUpdate(); offDeep(); };
  }, [open]);

  // New cards start on the last-used destination.
  React.useEffect(() => {
    if (!lastDest) return;
    setDests(prev => {
      let changed = false;
      const next = { ...prev };
      for (const c of cards) if (!(c.root in next)) { next[c.root] = lastDest; changed = true; }
      return changed ? next : prev;
    });
  }, [cards, lastDest]);

  // relPath → folder for files sent to an extra destination (what the engine takes).
  function routesFor(root) {
    const extras = extraDests[root] || CI_NO_EXTRA;
    const map = routes[root] || CI_NO_ROUTES;
    const out = {};
    for (const [relPath, id] of Object.entries(map)) {
      const d = extras.find(x => x.id === id);
      if (d && d.path) out[relPath] = d.path;
    }
    return out;
  }

  // Re-check whenever the card set, a destination or a file's route changes.
  // Short delay so a run of clicks while assigning files re-checks once.
  const cardKey = cards.map(c => c.root).join('|');
  const destKey = cards.map(c => `${dests[c.root] || ''}>${stillDests[c.root] || ''}>${JSON.stringify(routesFor(c.root))}`).join('|');
  React.useEffect(() => {
    if (!open || run || !window.cardIngestAPI) return undefined;
    if (cards.length === 0) { setChecks({}); return undefined; }
    const seq = ++checkSeq.current;
    setChecking(true);
    const timer = setTimeout(() => {
      const ordered = [...cards].sort((a, b) => Number(excluded.has(a.root)) - Number(excluded.has(b.root)));
      window.cardIngestAPI.check(ordered.map(c => ({
        root: c.root, dest: dests[c.root] || null, stillDest: stillDests[c.root] || null, routes: routesFor(c.root)
      })))
        .then(res => {
          if (seq !== checkSeq.current) return;
          if (!res?.ok) { setError(res?.error || 'Check failed'); return; }
          const map = {};
          for (const r of res.data || []) map[r.root] = r;
          setChecks(map);
          setError(null);
        })
        .finally(() => { if (seq === checkSeq.current) setChecking(false); });
    }, 250);
    return () => clearTimeout(timer);
  }, [open, !!run, cardKey, destKey, recheck]);

  // Bins for the Resolve import (report view only).
  const reportReady = !!run && run.state !== 'running';
  React.useEffect(() => {
    if (!open || !reportReady || !resolveConnected || !window.leaderpassAPI) { setBinTree([]); return; }
    let cancelled = false;
    window.leaderpassAPI.call('list_media_bins')
      .then(res => { if (!cancelled) setBinTree(Array.isArray(res?.data?.bin_tree) ? res.data.bin_tree : []); })
      .catch(() => { if (!cancelled) setBinTree([]); });
    return () => { cancelled = true; };
  }, [open, reportReady, resolveConnected]);

  React.useEffect(() => {
    if (!open) return;
    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); onClose?.(); }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  // ── Actions ─────────────────────────────────────────────

  async function pickDest(root, which = 'clips') {
    const res = await window.dialogAPI?.pickFolder();
    if (!res || res.canceled || !res.folderPath) return;
    const set = which === 'stills' ? setStillDests : setDests;
    set(prev => ({ ...prev, [root]: res.folderPath }));
  }

  function clearStillDest(root) {
    setStillDests(prev => ({ ...prev, [root]: '' }));
  }

  // ── Extra destinations (colors) ─────────────────────────

  function extrasFor(root) { return extraDests[root] || CI_NO_EXTRA; }
  function brushFor(root) {
    const b = brush[root];
    return b && extrasFor(root).some(d => d.id === b) ? b : 'main';
  }
  /** 'main' or the extra id a file is assigned to. */
  function routeOf(root, relPath) {
    const id = (routes[root] || CI_NO_ROUTES)[relPath];
    return id && extrasFor(root).some(d => d.id === id) ? id : 'main';
  }
  function colorOf(root, id) {
    if (id === 'main') return CI_DEST_COLORS[0];
    const i = extrasFor(root).findIndex(d => d.id === id);
    return CI_DEST_COLORS[i + 1] || CI_DEST_COLORS[0];
  }

  async function addDest(root) {
    if (extrasFor(root).length >= CI_MAX_EXTRA) return;
    const res = await window.dialogAPI?.pickFolder();
    if (!res || res.canceled || !res.folderPath) return;
    const id = `d${Date.now()}`;
    setExtraDests(prev => ({ ...prev, [root]: [...(prev[root] || []), { id, path: res.folderPath }] }));
    setBrush(prev => ({ ...prev, [root]: id }));
    setExpanded(prev => new Set(prev).add(root));   // files are where the assigning happens
  }

  async function changeExtraDest(root, id) {
    const res = await window.dialogAPI?.pickFolder();
    if (!res || res.canceled || !res.folderPath) return;
    setExtraDests(prev => ({ ...prev, [root]: (prev[root] || []).map(d => (d.id === id ? { ...d, path: res.folderPath } : d)) }));
  }

  function removeDest(root, id) {
    setExtraDests(prev => ({ ...prev, [root]: (prev[root] || []).filter(d => d.id !== id) }));
    setRoutes(prev => {
      const next = { ...(prev[root] || {}) };
      for (const k of Object.keys(next)) if (next[k] === id) delete next[k];
      return { ...prev, [root]: next };
    });
    if (brush[root] === id) setBrush(prev => ({ ...prev, [root]: 'main' }));
  }

  // Click assigns one file to the selected color; shift-click the whole range
  // since the last click. Assigning also selects the file.
  function paint(root, files, index, shift) {
    const f = files[index];
    if (!f || !ciPickable(f)) return;
    const id = brushFor(root);
    const last = lastPick.current[root];
    let range = [f];
    if (shift && typeof last === 'number' && files[last]) {
      const [a, b] = last < index ? [last, index] : [index, last];
      range = files.slice(a, b + 1);
    }
    lastPick.current[root] = index;
    const paths = range.filter(ciPickable).map(x => x.relPath);
    setRoutes(prev => {
      const next = { ...(prev[root] || {}) };
      for (const p of paths) { if (id === 'main') delete next[p]; else next[p] = id; }
      return { ...prev, [root]: next };
    });
    setPicked(root, paths, true);
  }

  /** Files to copy per destination id, after deselections. */
  function destCounts(r) {
    const skip = skipSetFor(r.root);
    const out = {};
    for (const f of r.files || []) {
      if (!ciPickable(f) || skip.has(f.relPath)) continue;
      const id = routeOf(r.root, f.relPath);
      const c = out[id] || (out[id] = { files: 0, bytes: 0 });
      c.files++; c.bytes += f.size;
    }
    return out;
  }

  // Both clips and stills on the card → offer a separate photos folder.
  // Decided from file kinds (not statuses) so it can't flip with a re-check.
  function hasBothKinds(r) {
    return !!r?.files && r.files.some(f => f.kind === 'video') && r.files.some(f => f.kind === 'still');
  }

  // ── File selection ──────────────────────────────────────

  function skipSetFor(root) { return deselected[root] || CI_NO_SKIP; }

  /** The card's to-copy numbers after the editor's deselections. */
  function effective(r) {
    const skip = skipSetFor(r.root);
    let toCopy = 0, toCopyBytes = 0, skipped = 0, pickable = 0;
    for (const f of r.files || []) {
      if (!ciPickable(f)) continue;
      pickable++;
      if (skip.has(f.relPath)) skipped++;
      else { toCopy++; toCopyBytes += f.size; }
    }
    return { toCopy, toCopyBytes, skipped, pickable };
  }

  function setPicked(root, relPaths, picked) {
    setDeselected(prev => {
      const next = new Set(prev[root] || []);
      for (const p of relPaths) { if (picked) next.delete(p); else next.add(p); }
      return { ...prev, [root]: next };
    });
  }

  // Click toggles one file; shift-click sets the whole range since the last click.
  function togglePick(root, files, index, shift) {
    const f = files[index];
    if (!f || !ciPickable(f)) return;
    const picked = skipSetFor(root).has(f.relPath);   // new state: deselected → picked
    const last = lastPick.current[root];
    let range = [f];
    if (shift && typeof last === 'number' && files[last]) {
      const [a, b] = last < index ? [last, index] : [index, last];
      range = files.slice(a, b + 1);
    }
    lastPick.current[root] = index;
    setPicked(root, range.filter(ciPickable).map(x => x.relPath), picked);
  }

  function pickOnly(root, files, kind) {
    const pick = files.filter(ciPickable);
    setDeselected(prev => ({
      ...prev,
      [root]: new Set(pick.filter(f => kind === 'none' || (kind !== 'all' && f.kind !== kind)).map(f => f.relPath))
    }));
  }

  function toggleInclude(root) {
    setExcluded(prev => {
      const next = new Set(prev);
      if (next.has(root)) next.delete(root); else next.add(root);
      return next;
    });
  }

  function toggleExpanded(root) {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(root)) next.delete(root); else next.add(root);
      return next;
    });
  }

  const startable = cards
    .map(c => checks[c.root])
    .filter(r => r && !r.error && !excluded.has(r.root) && effective(r).toCopy > 0);
  const missingDest = startable.some(r => !dests[r.root]);
  const startFiles = startable.reduce((s, r) => s + effective(r).toCopy, 0);
  const startBytes = startable.reduce((s, r) => s + effective(r).toCopyBytes, 0);

  const shootFolder = cutFolder || ciShootFolder(startable.map(r => dests[r.root]));
  const canAutoCut = Boolean(resolveConnected && resolveProject && shootFolder);

  async function pickCutFolder() {
    const res = await window.dialogAPI?.pickFolder();
    if (res && !res.canceled && res.folderPath) setCutFolder(res.folderPath);
  }

  async function handleStart() {
    if (starting || startable.length === 0 || missingDest) return;
    setStarting(true);
    setError(null);
    try {
      const res = await window.cardIngestAPI.start(startable.map(r => ({
        root: r.root,
        dest: dests[r.root],
        stillDest: (hasBothKinds(r) && stillDests[r.root]) || null,
        skip: r.files.filter(f => ciPickable(f) && skipSetFor(r.root).has(f.relPath)).map(f => f.relPath),
        routes: routesFor(r.root)
      })));
      if (!res?.ok) setError(res?.error || 'Could not start the ingest');
      else {
        setRun(res.run);
        if (autoCut && canAutoCut) {
          const ct = await window.cutThroughAPI.headlessFromIngest({ folder: shootFolder, project: resolveProject });
          if (!ct?.ok) setError(`Cut-through not started: ${ct?.error || 'unknown error'}`);
          else onLog?.(`Cut-through will start on ${shootFolder} when the ingest finishes`);
        }
      }
    } finally {
      setStarting(false);
    }
  }

  async function handleDone() {
    await window.cardIngestAPI.dismiss();
    setRun(null);
    onClose?.();
  }

  async function handleImport() {
    if (!run || !window.leaderpassAPI) return;
    const folder = chosenImportFolder();
    const files = importableClips()
      .filter(f => !folder || ciParent(f.where) === folder)
      .map(f => ({ local_path: f.where, bin_segments: [] }));
    if (files.length === 0) return;
    setImportState('running');
    onLog?.(`[Cards] Importing ${files.length} clip(s) into Resolve: ${importBin}…`);
    try {
      const res = await window.leaderpassAPI.call('import_media', { parent_bin: importBin, files });
      const data = res?.data || {};
      setImportResult({ imported: data.imported ?? 0, failed: data.failed ?? 0 });
      setImportState('done');
    } catch (err) {
      const msg = err?.error?.message || err?.error || err?.message || 'import failed';
      onLog?.(`[Cards] Resolve import failed: ${msg}`);
      setImportState('error');
    }
  }

  function importableClips() {
    return run ? run.cards.flatMap(c => c.files)
      .filter(f => f.kind === 'video' && (f.state === 'copied' || f.state === 'on-nas') && f.where) : [];
  }
  /** Folders holding this run's clips, the first card's main folder first. */
  function clipFolders() {
    const seen = [];
    const main = run?.cards?.[0]?.dest;
    const all = importableClips().map(f => ciParent(f.where));
    if (main && all.includes(main)) seen.push(main);
    for (const d of all) if (!seen.includes(d)) seen.push(d);
    return seen;
  }
  // Several folders → import one at a time by default (they're usually
  // different projects); '' = all of them.
  function chosenImportFolder() {
    const folders = clipFolders();
    if (folders.length < 2) return '';
    return importFolder === null ? folders[0] : importFolder;
  }

  // ── Check view ──────────────────────────────────────────

  function renderCheckCard(card) {
    const r = checks[card.root];
    const s = r && !r.error ? r.summary : null;
    const eff = s ? effective(r) : null;
    const done = s && s.toCopy === 0;
    const split = s && !done && hasBothKinds(r);
    const isIncluded = !excluded.has(card.root) && !done;
    const isOpen = expanded.has(card.root);
    const meta = [card.formats.join(' + '), card.usedBytes != null ? `${ciBytes(card.usedBytes)} used` : null]
      .filter(Boolean).join(' · ');

    return (
      <section key={card.root} className={`ci-card${isIncluded ? ' is-included' : ''}`}>
        <div className="ci-card-head">
          <input
            type="checkbox"
            className="ci-check"
            checked={isIncluded}
            disabled={!s || done}
            onChange={() => toggleInclude(card.root)}
            aria-label={`Include ${card.label}`}
          />
          <div className="ci-card-name">
            <span className="ci-card-title">{card.label}</span>
            <span className="ci-card-meta">{meta}</span>
          </div>
          <div className="ci-card-tags">
            {!r && <span className="run-loading"><span className="spinner small" /><span>Checking…</span></span>}
            {r?.error && <span className="tag danger">{r.error}</span>}
            {eff && eff.toCopy > 0 && <span className="tag accent">{eff.toCopy} to copy · {ciBytes(eff.toCopyBytes)}</span>}
            {eff && eff.skipped > 0 && <span className="tag">{eff.skipped} deselected</span>}
            {s && s.onNas > 0 && <span className="tag">{s.onNas} on NAS</span>}
            {s && s.renamed > 0 && <span className="tag info" title="A different file already has this name in the folder">{s.renamed} name{s.renamed !== 1 ? 's' : ''} taken</span>}
            {s && s.unfinalized > 0 && <span className="tag warning">{s.unfinalized} unfinalized</span>}
            {s && s.safeToFormat && <span className="tag success">Safe to format</span>}
            {s && s.mediaCount === 0 && s.unfinalized === 0 && <span className="tag">No media</span>}
            {r?.files?.length > 0 && (
              <button className="btn ghost small" onClick={() => toggleExpanded(card.root)}>
                {isOpen ? 'Hide files' : 'Show files'}
              </button>
            )}
          </div>
        </div>

        {r?.files?.some(f => f.kind !== 'unfinalized') && (
          <button className="ci-strip" onClick={() => toggleExpanded(card.root)} aria-label={`Show files on ${card.label}`}>
            {r.files.filter(f => f.kind !== 'unfinalized').slice(0, CI_STRIP_MAX).map(f => (
              <CiThumb key={f.relPath} root={card.root} relPath={f.relPath} size="strip" />
            ))}
            {r.files.filter(f => f.kind !== 'unfinalized').length > CI_STRIP_MAX && (
              <span className="ci-strip-more">+{r.files.filter(f => f.kind !== 'unfinalized').length - CI_STRIP_MAX}</span>
            )}
          </button>
        )}

        {s && !done && renderDests(card.root, r, split)}
        {split && (
          <div className="ci-dest">
            <p className="section-label">Photos</p>
            <div className="ci-dest-row">
              <span className={`ci-path${stillDests[card.root] ? '' : ' is-empty'}`}>{stillDests[card.root] || 'Same folder as videos'}</span>
              {stillDests[card.root] && <button className="btn ghost" onClick={() => clearStillDest(card.root)}>Same as videos</button>}
              <button className="btn ghost" onClick={() => pickDest(card.root, 'stills')}>Browse…</button>
            </div>
          </div>
        )}
        {done && s.onNas > 0 && (
          <p className="ci-done-where">{[...new Set(r.files.filter(f => f.where).map(f => f.where.replace(/[\\/][^\\/]*$/, '')))].join(' · ')}</p>
        )}

        {isOpen && r?.files && eff?.pickable > 0 && renderPickBar(card.root, r.files, eff)}
        {isOpen && r?.files && renderFiles(card.root, r.files.map(f => {
          const skippedHere = ciPickable(f) && skipSetFor(card.root).has(f.relPath);
          return {
            f, st: CI_CHECK_STATE[skippedHere ? 'skipped' : f.status] || CI_CHECK_STATE.copy, name: f.display || f.name,
            title: f.status === 'rename' ? `A different ${f.name} is already in this folder` : (f.where || f.error || f.relPath)
          };
        }), {
          pickable: ciPickable,
          picked: (f) => !skipSetFor(card.root).has(f.relPath),
          toggle: (index, shift) => togglePick(card.root, r.files, index, shift),
          // With extra destinations a row click assigns the selected color
          // (the checkbox still toggles copy / don't copy).
          click: extrasFor(card.root).length
            ? (index, shift) => paint(card.root, r.files, index, shift)
            : (index, shift) => togglePick(card.root, r.files, index, shift),
          color: extrasFor(card.root).length ? (f) => colorOf(card.root, routeOf(card.root, f.relPath)) : null
        })}
      </section>
    );
  }

  // Main destination + extra colored ones. With extras, clicking a row
  // selects that color for assigning files.
  function renderDests(root, r, split) {
    const extras = extrasFor(root);
    const multi = extras.length > 0;
    const active = brushFor(root);
    const counts = multi ? destCounts(r) : {};
    const swatch = (id) => (
      <span className={`ci-swatch${active === id ? ' is-active' : ''}`} style={{ background: colorOf(root, id) }} aria-hidden="true" />
    );
    const count = (id) => {
      const c = counts[id];
      return <span className="ci-card-meta ci-dest-count">{c ? `${c.files} file${c.files !== 1 ? 's' : ''} · ${ciBytes(c.bytes)}` : '0 files'}</span>;
    };
    const rowProps = (id) => (multi ? {
      className: `ci-dest-row is-pickable${active === id ? ' is-active' : ''}`,
      onClick: () => setBrush(prev => ({ ...prev, [root]: id })),
      title: 'Click files to send them here'
    } : { className: 'ci-dest-row' });
    const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
    return (
      <div className="ci-dest">
        <p className="section-label">{multi ? 'Destinations' : split ? 'Videos' : 'Destination'}</p>
        <div {...rowProps('main')}>
          {multi && swatch('main')}
          <span className={`ci-path${dests[root] ? '' : ' is-empty'}`}>{dests[root] || 'Choose a folder'}</span>
          {multi && count('main')}
          <button className="btn ghost" onClick={stop(() => pickDest(root))}>Browse…</button>
        </div>
        {extras.map(d => (
          <div key={d.id} {...rowProps(d.id)}>
            {swatch(d.id)}
            <span className="ci-path">{d.path}</span>
            {count(d.id)}
            <button className="btn ghost" onClick={stop(() => changeExtraDest(root, d.id))}>Browse…</button>
            <button className="btn ghost" onClick={stop(() => removeDest(root, d.id))} aria-label="Remove destination" title="Remove">×</button>
          </div>
        ))}
        {extras.length < CI_MAX_EXTRA && dests[root] && (
          <div><button className="btn ghost small" onClick={() => addDest(root)}>Add destination</button></div>
        )}
      </div>
    );
  }

  function renderPickBar(root, files, eff) {
    const both = files.some(f => ciPickable(f) && f.kind === 'video') && files.some(f => ciPickable(f) && f.kind === 'still');
    const multi = extrasFor(root).length > 0;
    return (
      <div className="ci-pick-bar">
        <span className="ci-card-meta">{eff.toCopy} of {eff.pickable} selected</span>
        {multi && (
          <span className="ci-card-meta ci-brush-hint">
            Click files to send to <span className="ci-swatch is-small" style={{ background: colorOf(root, brushFor(root)) }} aria-hidden="true" />
          </span>
        )}
        <span className="ci-push" />
        <button className="btn ghost small" onClick={() => pickOnly(root, files, 'all')}>All</button>
        <button className="btn ghost small" onClick={() => pickOnly(root, files, 'none')}>None</button>
        {both && <button className="btn ghost small" onClick={() => pickOnly(root, files, 'video')}>Videos</button>}
        {both && <button className="btn ghost small" onClick={() => pickOnly(root, files, 'still')}>Photos</button>}
      </div>
    );
  }

  // One card's files as rows (list) or thumbnail tiles (grid).
  // items: [{ f, st, name, title }] — st from CI_CHECK_STATE / CI_RUN_STATE.
  // pick (check view only): { pickable(f), picked(f), toggle(index, shift) }.
  function renderFiles(root, items, pick = null) {
    const box = (f, i) => {
      if (!pick) return null;
      const can = pick.pickable(f);
      return (
        <input
          type="checkbox"
          className="ci-check"
          checked={can ? pick.picked(f) : false}
          disabled={!can}
          onClick={(e) => { e.stopPropagation(); pick.toggle(i, e.shiftKey); }}
          onChange={() => {}}
          aria-label={`Copy ${f.name}`}
        />
      );
    };
    const rowProps = (f, i) => {
      if (!pick || !pick.pickable(f)) return {};
      const color = pick.color && pick.picked(f) ? pick.color(f) : null;
      return {
        onClick: (e) => (pick.click || pick.toggle)(i, e.shiftKey),
        onMouseDown: (e) => { if (e.shiftKey) e.preventDefault(); },   // no text selection on shift-click
        ...(color ? { style: { boxShadow: `inset 4px 0 0 ${color}` } } : {}),
      };
    };
    const offCls = (f) => (pick && pick.pickable(f) && !pick.picked(f) ? ' is-off' : '');
    const pickCls = (f) => (pick && pick.pickable(f) ? ' is-pickable' : '');
    if (view === 'grid') {
      return (
        <div className="ci-grid">
          {items.map(({ f, st, name, title }, i) => (
            <div key={f.relPath} className={`ci-tile${pickCls(f)}${offCls(f)}`} title={title} {...rowProps(f, i)}>
              <CiThumb root={root} relPath={f.relPath} size="tile" />
              <span className="ci-tile-name">{name}</span>
              <span className="ci-tile-meta">
                {box(f, i)}
                <span className={`status-dot ${st.dot}`} />
                <span className={`ci-file-state ${st.cls}`}>{st.label(f)}</span>
                <span className="ci-file-size ci-push">{ciBytes(f.size)}</span>
              </span>
            </div>
          ))}
        </div>
      );
    }
    return (
      <div className={`ci-files${pick ? ' ci-files--pick' : ''}`}>
        {items.map(({ f, st, name, title }, i) => (
          <div key={f.relPath} className={`ci-file${pickCls(f)}${offCls(f)}`} title={title} {...rowProps(f, i)}>
            {box(f, i)}
            <span className={`status-dot ${st.dot}`} />
            <CiThumb root={root} relPath={f.relPath} />
            <span className="ci-file-name">{name}</span>
            <span className="ci-file-size">{ciBytes(f.size)}</span>
            <span className={`ci-file-state ${st.cls}`}>{st.label(f)}</span>
          </div>
        ))}
      </div>
    );
  }

  function changeView(next) {
    setView(next);
    try { localStorage.setItem('cardIngest.view', next); } catch (_) {}
  }

  // Deep scan: search the whole client-assets tree for files copied outside
  // EditPanel. Hits go into the ledger, so the re-check then shows them.
  async function handleDeepScan(pick = false) {
    const res = await window.cardIngestAPI.deepScan(cards.map(c => c.root), pick);
    if (!res?.ok) { setError(res?.error || 'Deep scan failed'); return; }
    if (res.data?.state === 'canceled' && !res.data.root) return;   // folder picker closed
    setDeep(res.data);
    if (res.data?.state === 'done') setRecheck(n => n + 1);
  }

  function renderDeepScan() {
    if (!deep) return null;
    const folder = deep.root ? deep.root.split(/[\\/]/).filter(Boolean).pop() : '';
    if (deep.state === 'running') {
      return (
        <p className="notice info ci-deep">
          <span className="spinner small" />
          <span>Deep scan · {folder} · {deep.dirs.toLocaleString()} folders · {deep.files.toLocaleString()} files</span>
          <button type="button" className="btn ghost small notice-action" onClick={() => window.cardIngestAPI.cancelDeepScan()}>Stop</button>
        </p>
      );
    }
    if (deep.state === 'done') {
      return (
        <p className={`notice ${deep.found ? 'success' : 'info'} ci-deep`} title={deep.root}>
          <span>Deep scan of {folder}: {deep.found ? `found ${deep.found} file${deep.found !== 1 ? 's' : ''}` : 'nothing new found'}</span>
          <button type="button" className="btn ghost small notice-action" onClick={() => handleDeepScan(true)}>Change folder</button>
        </p>
      );
    }
    if (deep.state === 'failed') return <p className="notice error">{deep.error || 'Deep scan failed'}</p>;
    return null;
  }

  function renderCheck() {
    return (
      <>
        {error && <p className="notice error">{error}</p>}
        {renderDeepScan()}
        {cards.length === 0 && <p className="run-empty">No camera cards found.</p>}
        {cards.map(renderCheckCard)}
      </>
    );
  }

  // ── Run view ────────────────────────────────────────────

  function renderProgress() {
    const pct = run.workTotal > 0 ? Math.min(100, Math.floor((run.workDone / run.workTotal) * 100)) : 0;
    const left = run.speed > 0 ? (run.workTotal - run.workDone) / run.speed * 1000 : null;
    const all = run.cards.flatMap(c => c.files);
    const count = (st) => all.filter(f => f.state === st).length;
    return (
      <>
        <section className="ci-card">
          <div className="ci-overall">
            <span className="ci-overall-pct">{pct}%</span>
            <span className="ci-overall-meta">{ciBytes(run.copyBytes)} of {ciBytes(run.bytesTotal)}</span>
            <span className="ci-overall-meta ci-push">
              {run.cancelRequested ? 'Canceling…'
                : run.paused ? 'Paused'
                : run.speed > 0 ? `${ciBytes(run.speed / 2)}/s · about ${ciDuration(left)} left` : 'Starting…'}
            </span>
          </div>
          <div className="run-progress-track ci-track-lg"><div className="run-progress-fill" style={{ width: `${pct}%` }} /></div>
          <div className="ci-counts">
            <span><b className="success">{count('copied')}</b> verified</span>
            <span><b className="info">{count('copying') + count('verifying')}</b> copying</span>
            <span>{count('waiting')} waiting</span>
            <span>{count('failed')} failed</span>
          </div>
        </section>
        {run.cards.map(renderRunCard)}
      </>
    );
  }

  function renderRunCard(card) {
    const copied = card.files.reduce((s, f) => s + (f.state === 'on-nas' ? 0 : (f.copyBytes || 0)), 0);
    const pct = card.bytesTotal > 0 ? Math.min(100, Math.floor((copied / card.bytesTotal) * 100)) : 100;
    return (
      <section key={card.root} className="ci-card">
        <div className="ci-card-head">
          <div className="ci-card-name">
            <span className="ci-card-title">{card.label}</span>
            {(() => {
              const folders = runFolders(card);
              return folders.length > 1
                ? <span className="ci-card-meta ci-mono" title={folders.join('\n')}>→ {folders.map(ciBase).join(' · ')}</span>
                : <span className="ci-card-meta ci-mono">→ {card.dest}</span>;
            })()}
          </div>
          <span className="ci-card-meta ci-push">{ciBytes(copied)} of {ciBytes(card.bytesTotal)}</span>
        </div>
        <div className="ci-pad"><div className="run-progress-track"><div className="run-progress-fill" style={{ width: `${pct}%` }} /></div></div>
        {renderFiles(card.root, card.files.map(f => ({
          f, st: CI_RUN_STATE[f.state] || CI_RUN_STATE.waiting,
          name: f.destName && f.destName !== f.name ? `${f.display || f.name} → ${f.destName}` : (f.display || f.name),
          title: f.error || f.where || f.relPath
        })))}
      </section>
    );
  }

  /** Folders a run card's files go to: main first, then photos, then routed. */
  function runFolders(card) {
    const out = [];
    // Audio takes each get a subfolder; list the folder holding them, not every take.
    const folderOf = (f) => (f.subdir && f.dest ? f.dest.slice(0, f.dest.length - f.subdir.length - 1) : f.dest);
    for (const d of [card.dest, card.stillDest, ...card.files.map(folderOf)]) if (d && !out.includes(d)) out.push(d);
    return out;
  }

  function renderReportCard(card) {
    const rep = card.report || {};
    const notes = [
      ...card.files.filter(f => f.kind === 'unfinalized').map(f => ({
        key: f.relPath, cls: 'is-error warning', text: <><span className="ci-mono">{f.name}</span> · {ciBytes(f.size)} · unfinalized, not copied. Repair it in the camera, then check this card again.</>
      })),
      ...card.files.filter(f => f.state === 'copied' && f.destName !== f.name).map(f => ({
        key: f.relPath, cls: 'is-active', text: <><span className="ci-mono">{f.name} → {f.destName}</span> · a different {f.name} was already in the folder</>
      })),
      ...card.files.filter(f => f.state === 'failed').map(f => ({
        key: f.relPath, cls: 'is-error', text: <><span className="ci-mono">{f.name}</span> · {f.error || 'failed'}</>
      })),
      ...(rep.skipped ? [{
        key: '__skipped', cls: 'is-skipped', text: <>{rep.skipped} deselected file{rep.skipped !== 1 ? 's' : ''} left on the card</>
      }] : []),
    ];
    return (
      <section key={card.root} className="ci-card ci-report">
        <div className="ci-card-head">
          <div className="ci-card-name"><span className="ci-card-title">{card.label}</span></div>
          <span className="ci-push">
            {rep.safeToFormat
              ? <span className="tag success">Safe to format</span>
              : <span className="tag warning">Don’t format yet</span>}
          </span>
        </div>
        <div className="ci-stats">
          <div className="ci-stat"><b>{rep.copied || 0}</b><span>Copied · {ciBytes(rep.copiedBytes)}</span></div>
          <div className="ci-stat"><b>{rep.copied || 0}/{rep.copied || 0}</b><span>Verified</span></div>
          <div className="ci-stat"><b>{rep.onNas || 0}</b><span>Already on NAS</span></div>
          <div className="ci-stat"><b>{rep.renamed || 0}</b><span>Renamed</span></div>
          <div className="ci-stat"><b className={rep.failed ? 'danger' : ''}>{rep.failed || 0}</b><span>Failed</span></div>
        </div>
        {notes.length > 0 && (
          <div className="ci-notes">
            {notes.map(n => (
              <div key={n.key} className="ci-note"><span className={`status-dot ${n.cls}`} /><span>{n.text}</span></div>
            ))}
          </div>
        )}
        {runFolders(card).map(folder => {
          const n = card.files.filter(f => f.dest === folder && (f.state === 'copied' || f.state === 'on-nas')).length;
          const label = card.stillDest && folder === card.stillDest ? 'Photos · '
            : card.stillDest && folder === card.dest ? 'Videos · ' : '';
          return (
            <div key={folder} className="ci-dest-row">
              <span className="ci-card-meta ci-mono">{label}{folder}</span>
              <span className="ci-card-meta ci-push">{n} file{n !== 1 ? 's' : ''}</span>
              <button className="btn ghost small" onClick={() => window.cardIngestAPI.openFolder(folder)}>Open folder</button>
            </div>
          );
        })}
      </section>
    );
  }

  function renderReport() {
    const folders = clipFolders();
    const chosen = chosenImportFolder();
    const videoCount = importableClips().filter(f => !chosen || ciParent(f.where) === chosen).length;
    const options = binTree.length ? [...binTree] : [];
    if (!options.some(b => b.path === importBin)) options.unshift({ path: importBin, name: importBin, depth: 1 });
    return (
      <>
        {run.cards.map(renderReportCard)}
        {folders.length > 0 && (
          <section className="ci-card ci-import">
            <div className="ci-card-name">
              <span className="ci-card-title">Import into Resolve</span>
              <span className="ci-card-meta">
                {resolveConnected ? `${videoCount} clips · ${resolveProject || 'Current project'}` : 'Resolve not connected'}
              </span>
            </div>
            {resolveConnected && (importState !== 'done' || folders.length > 1) && (
              <div className="ci-import-controls">
                {folders.length > 1 && (
                  <select className="settings-input" value={chosen} onChange={e => { setImportFolder(e.target.value); setImportState('idle'); setImportResult(null); }} disabled={importState === 'running'} aria-label="Folder to import" title={chosen || 'All folders'}>
                    {folders.map(d => <option key={d} value={d}>{ciBase(d)}</option>)}
                    <option value="">All folders</option>
                  </select>
                )}
                <select className="settings-input" value={importBin} onChange={e => setImportBin(e.target.value)} disabled={importState === 'running'} aria-label="Import bin">
                  {options.map(b => (
                    <option key={b.path} value={b.path}>{b.depth > 1 ? '   '.repeat(b.depth - 1) : ''}{b.name}</option>
                  ))}
                </select>
                <button className="btn ghost" onClick={handleImport} disabled={importState !== 'idle' && importState !== 'error' || videoCount === 0}>
                  {importState === 'running' ? 'Importing…' : 'Import'}
                </button>
              </div>
            )}
            {importState === 'done' && importResult && (
              <span className="ci-card-meta ci-push">
                {importResult.imported} imported{importResult.failed ? ` · ${importResult.failed} failed` : ''}
              </span>
            )}
            {importState === 'error' && <span className="tag danger ci-push">Import failed</span>}
          </section>
        )}
      </>
    );
  }

  // ── Frame ───────────────────────────────────────────────

  const running = !!run && run.state === 'running';
  const title = !run ? 'Card ingest'
    : running ? 'Card ingest'
    : run.state === 'canceled' ? 'Ingest canceled' : 'Ingest complete';
  const subtitle = !run ? (cards.length ? `${cards.length} card${cards.length !== 1 ? 's' : ''}` : '')
    : running ? `${run.paused ? 'Paused' : 'Copying'} ${run.cards.length} card${run.cards.length !== 1 ? 's' : ''}`
    : run.finishedAt ? ciDuration(run.finishedAt - run.startedAt) : '';

  return (
    <div className="tool-overlay" role="dialog" aria-label="Card ingest">
      <header className="tool-header">
        <h2 className="tool-title">{title}</h2>
        {subtitle && <span className="tool-subtitle">{subtitle}</span>}
        {!run && checking && cards.length > 0 && <span className="spinner small" aria-label="Checking" />}
        {!reportReady && (
          <div className="ci-view" role="group" aria-label="View">
            <button className={`ci-view-btn${view === 'list' ? ' is-active' : ''}`} onClick={() => changeView('list')} aria-label="List view" aria-pressed={view === 'list'} title="List">
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true"><path d="M2 3.5h10M2 7h10M2 10.5h10" /></svg>
            </button>
            <button className={`ci-view-btn${view === 'grid' ? ' is-active' : ''}`} onClick={() => changeView('grid')} aria-label="Grid view" aria-pressed={view === 'grid'} title="Grid">
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><rect x="2" y="2" width="4" height="4" rx="1" /><rect x="8" y="2" width="4" height="4" rx="1" /><rect x="2" y="8" width="4" height="4" rx="1" /><rect x="8" y="8" width="4" height="4" rx="1" /></svg>
            </button>
          </div>
        )}
        <button className="tool-close" onClick={() => onClose?.()} aria-label="Close" title="Close">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </header>

      <div className="tool-body tool-body--report">
        {!run && renderCheck()}
        {running && renderProgress()}
        {reportReady && renderReport()}
      </div>

      <footer className="tool-footer tool-footer--report">
        {!run && (
          <>
            {startable.length > 0 && (
              <span className="tool-footer-status">
                {missingDest ? 'Choose a destination for each card'
                  : `${startable.length} card${startable.length !== 1 ? 's' : ''} · ${startFiles} file${startFiles !== 1 ? 's' : ''} · ${ciBytes(startBytes)}`}
              </span>
            )}
            {startable.length > 0 && (
              <label className="ci-autocut" title={canAutoCut ? shootFolder : 'Open the Resolve project first'}>
                <input
                  type="checkbox"
                  checked={autoCut && canAutoCut}
                  disabled={!canAutoCut}
                  onChange={(e) => { setAutoCut(e.target.checked); localStorage.setItem('ciAutoCut', e.target.checked ? '1' : '0'); }}
                />
                Start cut-through when done
                {autoCut && canAutoCut && (
                  <button type="button" className="btn ghost small" onClick={pickCutFolder}>
                    {shootFolder.split(/[\\/]/).pop() || shootFolder}
                  </button>
                )}
              </label>
            )}
            <button
              className="btn ghost"
              onClick={() => handleDeepScan(false)}
              disabled={cards.length === 0 || deep?.state === 'running'}
            >
              Deep scan
            </button>
            <button className="btn ghost" onClick={() => onClose?.()}>Cancel</button>
            <button className="btn primary" onClick={handleStart} disabled={starting || checking || startable.length === 0 || missingDest}>
              {starting ? 'Starting…' : 'Start ingest'}
            </button>
          </>
        )}
        {running && (
          <>
            <span className="tool-footer-status">Started {new Date(run.startedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
            <button
              className="btn ghost"
              onClick={() => (run.paused ? window.cardIngestAPI.resume() : window.cardIngestAPI.pause())}
              disabled={run.cancelRequested}
            >
              {run.paused ? 'Resume' : 'Pause'}
            </button>
            <button className="btn danger" onClick={() => window.cardIngestAPI.cancel()} disabled={run.cancelRequested}>
              {run.cancelRequested ? 'Canceling…' : 'Cancel'}
            </button>
          </>
        )}
        {reportReady && (
          <button className="btn primary" onClick={handleDone} disabled={importState === 'running'}>Done</button>
        )}
      </footer>
    </div>
  );
}
