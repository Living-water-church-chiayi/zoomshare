'use strict';

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');

// Ignore the narrow sharing toolbar, menus and full meeting windows. Native
// helpers have already restricted the results to visible floating Zoom windows.
function panelBounds(rows, toDip, displayArea, visibleParts, isFrame) {
  return rows.filter(row => Array.isArray(row) && row.length === 4 && row.every(Number.isSafeInteger))
    .map(([x, y, width, height]) => ({ x, y, width, height }))
    .map(raw => ({ raw, rect: toDip(raw) }))
    .filter(({ rect }) => {
      if (isFrame?.(rect)) return false;
      const { width, height } = rect;
      if (width < 110 || height < 94) return false;
      if (width <= 480 && height >= width) return true;
      if (height <= 360 && width >= height * 1.25) return true;
      // A floating 3 × 3 gallery is usually landscape, but can be resized
      // almost square. Compare its area in DIPs with its own display.
      const area = displayArea?.(rect);
      const limit = area ? area.width * area.height * 0.6 : 1024 * 680;
      return width >= 300 && height >= 200 && width >= height * 0.8 &&
        width <= height * 2.2 && width * height <= limit;
    })
    .flatMap(({raw, rect}) => visibleParts ? visibleParts(raw, rect) : [rect])
    .sort((a, b) => a.x - b.x || a.y - b.y || a.width - b.width || a.height - b.height);
}

// A floating Zoom window may be the border around our own share. Compare all
// four edges in logical coordinates, before splitting a mixed-DPI panel.
// Retain recent positions briefly because the border can trail the animation.
function shareFrameGuard() {
  let recent = [];
  const edges = r => [r.x, r.y, right(r), bottom(r)];
  return ({ bounds, moving }) => {
    const now = performance.now();
    const current = edges(bounds);
    recent = recent.filter(p => now - p.time < 1500 &&
      !p.edges.every((edge,i) => edge === current[i]));
    recent.push({ edges:current, time:now });
    if (moving) return null;
    return rect => {
      const panel = edges(rect);
      return recent.some(({edges: projection}) => {
        // A few DIPs of inset or outset are normal. Wider shadows must
        // surround the entire window with nearly uniform padding, including
        // at earlier positions when the share layer is several polls late.
        const gaps = [projection[0] - panel[0], projection[1] - panel[1],
          panel[2] - projection[2], panel[3] - projection[3]];
        const min = Math.min(...gaps), max = Math.max(...gaps);
        return (min >= -12 && max <= 12) || (min >= 0 && max <= 48 && max - min <= 6);
      });
    };
  };
}

function settledPanels(onChange, toDip, displayArea, visibleParts, readProjection) {
  const guard = shareFrameGuard();
  let previous = null;
  let applied = '[]';
  let history = [];
  let blocked = null;
  return rows => {
    // A held mouse button or unavailable geometry breaks the stable sequence.
    if (!Array.isArray(rows)) {
      previous = blocked = null;
      history = [];
      return 50;
    }
    const state = readProjection?.();
    const isFrame = state && guard(state);
    if (state?.moving) { previous = null; return 32; }
    const panels = panelBounds(rows, toDip, displayArea, visibleParts, isFrame);
    const key = JSON.stringify(panels);
    if (blocked && (key !== blocked.key || !state || !samePosition(state.bounds, blocked.bounds))) {
      blocked = null;
      history = [];
    }
    if (blocked) return 90;
    if (key === previous && key !== applied) {
      // Last resort for unusual overlays: A/B/A/B followed by another A
      // with the projection in exactly the same two places. Only suppress
      // the repeating obstruction. Mouse input or a new geometry releases it.
      if (state) {
        const now = performance.now();
        const { bounds } = state;
        const [a,b,c,d] = history;
        if (d && now - a.time < 4000 && key === a.key && key === c.key && b.key === d.key &&
            samePosition(bounds, a.bounds) && samePosition(bounds, c.bounds) &&
            samePosition(b.bounds, d.bounds) && !samePosition(bounds, b.bounds) &&
            panels.some(panel => overlaps(panel, bounds))) {
          blocked = { key, bounds };
          return 90;
        }
        history = [...history.slice(-3), { key, bounds, time:now }];
      }
      applied = key;
      onChange(panels);
    }
    previous = key;
    return key === applied ? (panels.length ? 90 : 160) : 32;
  };
}

// screenToDipRect uses one monitor's scale for the entire rectangle. At a
// mixed-DPI seam, classify the full panel first, then convert each visible
// portion on its own display. Even a narrow sliver can cover a button.
function windowsPanelParts(screen, raw, rect) {
  const displays = screen.getAllDisplays();
  if (displays.length < 2) return [rect];
  const parts = [];
  for (const display of displays) {
    const bounds = screen.dipToScreenRect(null, display.bounds);
    if (inside(raw, bounds)) return [rect];
    if (!overlaps(raw, bounds)) continue;
    const x = Math.max(raw.x, bounds.x), y = Math.max(raw.y, bounds.y);
    const width = Math.min(right(raw), right(bounds)) - x;
    const height = Math.min(bottom(raw), bottom(bounds)) - y;
    parts.push(screen.screenToDipRect(null, { x, y, width, height }));
  }
  return parts;
}

function watchZoomPanels(directory, screen, onChange, readProjection) {
  const windows = process.platform === 'win32';
  if (!windows && process.platform !== 'darwin') return () => {};
  const sample = settledPanels(onChange, bounds => windows ? screen.screenToDipRect(null, bounds) : bounds,
    bounds => screen.getDisplayMatching(bounds).workArea,
    windows ? (raw, rect) => windowsPanelParts(screen, raw, rect) : null, readProjection);
  const executable = path.join(directory, windows ? 'zoom-windows.exe' : 'zoom-windows');
  const child = spawn(executable, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  let timer;
  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    if (child.pid && child.exitCode === null) child.kill();
  }
  function poll() {
    if (stopped) return;
    child.stdin.write('\n');
    timer = setTimeout(stop, 5000);
  }
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  child.once('close', stop);
  lines.on('line', line => {
    if (stopped) return;
    clearTimeout(timer);
    let delay;
    try { delay = sample(JSON.parse(line)); } catch { delay = sample(null); }
    timer = setTimeout(poll, delay);
  });
  child.once('spawn', poll);
  return stop;
}

// Keep three rows of candidates available on normal desktops. Automatic
// avoidance may temporarily use a shorter slot on constrained displays.
const HOST_MIN_HEIGHT = 600;
const samePosition = (a,b) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const right = r => r.x + r.width;
const bottom = r => r.y + r.height;
const overlaps = (a, b) => a.x < right(b) && b.x < right(a) && a.y < bottom(b) && b.y < bottom(a);
const inside = (a, b) => a.x >= b.x && a.y >= b.y && right(a) <= right(b) && bottom(a) <= bottom(b);
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));

// Keep maximal empty rectangles. They can overlap, so one window can use the
// full height beside a panel while the other fits across its top or bottom.
function subtract(slots, obstacle, gap = 8) {
  const candidates = slots.flatMap(s => {
    if (!overlaps(s, obstacle)) return [s];
    const x = right(obstacle) + gap, y = bottom(obstacle) + gap;
    return [
      { ...s, width: obstacle.x - gap - s.x }, { ...s, x, width: right(s) - x },
      { ...s, height: obstacle.y - gap - s.y }, { ...s, y, height: bottom(s) - y }
    ].filter(r => r.width >= 200 && r.height >= 160);
  });
  return candidates.filter((r, i) => !candidates.some((other, j) => i !== j && inside(r, other) &&
    (j < i || !inside(other, r))));
}

function placements(slots, target, aspect, anchor = false) {
  const choices = [];
  for (const s of slots) {
    let width = Math.min(target.width, s.width), height = Math.min(target.height, s.height);
    if (aspect && (width < target.width || height < target.height)) {
      width = Math.min(width, Math.round(height * aspect));
      height = Math.min(height, Math.round(width / aspect));
    }
    if (aspect ? width < 210 || height < 160 : width < 300 || height < 280) continue;
    const y = clamp(target.y, s.y, bottom(s) - height);
    const widths = anchor && !aspect && width > 320 ? [width, 320] : [width];
    for (const w of widths) {
      const x = clamp(target.x, s.x, right(s) - w);
      choices.push({ x, y, width: w, height });
      if (!anchor) continue;
      for (const edge of [s.x, right(s) - w]) {
        if (x !== edge) choices.push({ x: edge, y, width: w, height });
      }
      // Alongside a gallery the remaining column can be too narrow for a
      // side-by-side pair. Try stacking, with the console above or below.
      for (const h of aspect ? [height] : [height, HOST_MIN_HEIGHT, 420, 350]) {
        if (h > height) continue;
        for (const edge of [s.y, bottom(s) - h]) {
          if (edge !== y || h !== height) choices.push({ x, y: edge, width: w, height: h });
        }
      }
    }
  }
  return choices;
}

function layoutAroundPanels(layout, coverDisplay, hostDisplay, panels, aspect) {
  const { cover, host } = layout;
  if (!panels.some(p => overlaps(p, cover) || overlaps(p, host))) return layout;
  const spaces = display => panels.reduce((slots, p) => subtract(slots, p), [display.workArea]);
  const slots = spaces(coverDisplay);
  const hostSlots = coverDisplay.id === hostDisplay.id ? slots : spaces(hostDisplay);
  // Leave the same clearance while Zoom's bottom share strip auto-hides.
  // The portrait text has its own margin, except on very short layouts
  // (e.g. under a horizontal Zoom strip) where a few more points help.
  const area = coverDisplay.workArea;
  const clearance = aspect > 1 ? 28 : 8;
  const strip = { x: area.x + Math.floor(area.width / 2) - 220, y: bottom(area) - clearance, width: 440, height: clearance };
  const coverSlots = panels.some(p => overlaps(p, area))
    ? subtract(slots, strip, 0) : slots;
  let best = layout, bestCost = Infinity;
  function consider(c, h) {
    if (overlaps(c, h)) return;
    // Preserve projection size first, then console usability and proximity.
    const loss = (1 - c.width / cover.width) * 2 + (1 - h.height / host.height) + (1 - h.width / host.width) * 0.5;
    const distance = Math.hypot(c.x - cover.x, c.y - cover.y) + Math.hypot(h.x - host.x, h.y - host.y);
    const compact = h.height < Math.min(HOST_MIN_HEIGHT, host.height) || h.width < 320 || c.width < (aspect < 1 ? 300 : 426);
    const cost = loss * 10000 + distance + (compact ? 5000 : 0) + (c.x > h.x && cover.x < host.x ? 100 : 0);
    if (cost < bestCost) { best = { cover: c, host: h }; bestCost = cost; }
  }
  // Try either window first, including opposite sides of a centred strip.
  for (const c of placements(coverSlots, cover, aspect, true)) {
    for (const h of placements(subtract(hostSlots, c, 12), host, 0)) consider(c, h);
  }
  for (const h of placements(hostSlots, host, 0, true)) {
    for (const c of placements(subtract(coverSlots, h, 12), cover, aspect)) consider(c, h);
  }
  // A very large gallery can leave no two usable rectangles. Keep one window
  // clear where possible instead of making the projector unreadably small.
  if (best === layout) {
    for (const c of placements(subtract(coverSlots, host, 12), cover, aspect)) consider(c, host);
    for (const h of placements(subtract(hostSlots, cover, 12), host, 0)) consider(cover, h);
  }
  return best;
}

// Grow only along the host's vertical lane. Never displace the projection
// or cross a remaining Zoom panel to reclaim height.
function restoreHostHeight(host, cover, area, panels, preferred) {
  if (host.height >= preferred.height) return host;
  // Keep the normal desktop inset when it fits. A user-sized host may
  // already extend into it, in which case retain all of that usable space.
  let top = Math.max(area.y, Math.min(area.y + 12, preferred.y, host.y));
  const end = area.y + area.height;
  let bottom = Math.min(end, Math.max(end - 12, preferred.y + preferred.height, host.y + host.height));
  for (const r of [cover, ...panels]) {
    if (r.x + r.width <= host.x || r.x >= host.x + host.width) continue;
    const gap = r === cover ? 12 : 8;
    if (r.y + r.height <= host.y) top = Math.max(top, r.y + r.height + gap);
    else if (r.y >= host.y + host.height) bottom = Math.min(bottom, r.y - gap);
    else return host;
  }
  const height = Math.min(preferred.height, bottom - top);
  if (height <= host.height) return host;
  return { ...host, height, y: Math.max(top, Math.min(preferred.y, bottom - height)) };
}

module.exports = { HOST_MIN_HEIGHT, restoreHostHeight, watchZoomPanels, settledPanels, layoutAroundPanels, windowsPanelParts };