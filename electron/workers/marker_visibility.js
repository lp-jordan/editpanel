/**
 * Hide / show cut-through's markers across the open Resolve project (helper/commands/
 * ct_marker_visibility.py does one timeline per call). The open timeline goes first, so the change
 * shows at once; the rest follow, and other Resolve commands get a turn between timelines.
 */
function createMarkerVisibility({ send, dir, onProgress }) {
  let running = null;   // { action, done, total } while a pass is under way

  const call = async (payload) => (await send({ cmd: 'ct_marker_visibility', dir, ...payload }))?.data || {};

  async function state() {
    if (running) return { hidden: running.action === 'show', running };
    const s = await call({ action: 'state' });
    return { hidden: s.markers > 0, markers: s.markers || 0, running: null };
  }

  async function set(hidden) {
    if (running) throw new Error('Already working on the markers');
    const action = hidden ? 'hide' : 'show';
    running = { action, done: 0, total: 0 };
    const sum = { hidden: 0, shown: 0, dropped: 0, failed: 0, timelines: 0 };
    try {
      const s = await call({ action: 'state', find_current: true });
      running.total = s.count;
      onProgress(running);
      const order = Array.from({ length: s.count }, (_, i) => i + 1);
      if (s.current) order.unshift(...order.splice(s.current - 1, 1));
      for (const index of order) {
        const r = await call({ action, index, project_uid: s.project_uid });
        for (const k of ['hidden', 'shown', 'dropped', 'failed']) sum[k] += r[k] || 0;
        if (r.hidden || r.shown) sum.timelines += 1;
        running.done += 1;
        onProgress(running);
      }
      if (!hidden) await call({ action: 'finish', project_uid: s.project_uid });
      return sum;
    } finally {
      running = null;
      onProgress(null);
    }
  }

  return { state, set };
}

module.exports = { createMarkerVisibility };
