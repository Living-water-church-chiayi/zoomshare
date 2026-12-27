'use strict';

const $ = (id) => document.getElementById(id);
const USE_NATIVE_MAC_AUDIO = window.api.platform === 'darwin';

let cfg = null;
let musicPlaying = false;
let musicDesired = false;
let musicRequestToken = 0;
let musicFadeTimer = null;
let worshipFadeTimer = null;
let worshipEnvelopeTimer = null;
let activeWorshipRange = null;
let worshipPlaybackSettings = null;
let worshipMetadataCancel = null;
let worshipRangeFinished = false;
let worshipRangePreview = false;
let worshipMarkerDrag = null;
// A marker preview outlives pointer capture. A seek to duration can deliver
// 'ended' after release, even when playback is paused.
let worshipMarkerPreview = null;
let trialEdge = '';
let trialEnd = 0;
let settingsTrial = false;
let worshipEnvelopeVolume = 1;
let lastNativeEnvelopeVolume = -1;
let nativeMusicLoaded = false;
let musicResumeOnCover = false;
let flowReachedUtmost = false;
let worshipActive = false;
let worshipPlayRetryTimer = null;
let flowStep = 'cover';
let flowPages = [];
let readingPlan = null;
let flowPageScales = [];
let flowPageIndex = 0;
let flowLoading = false;
let cachedUtmost = null;
let cachedUtmostDateKey = '';
let utmostRequest = null;
let utmostRefreshFailed = false;
let cachedBible = null;
let cachedBibleKey = '';
let scriptureRefreshFailed = false;
let scriptureRequest = null;
let scriptureRequestToken = 0;
let displayedReading = { key: '', content: '' };
let lastDailyRefreshDateKey = '';
let lastDailyRefreshOkDateKey = '';
let dailyRefreshInFlight = null;
let flowNavigationToken = 0;
let flowPageRenderToken = 0;
let flowTransitioning = false;
let flowFooterHideTimer = null;
let flowFooterHovered = false;
let settingsPointerStartedOutside = false;
let utmostFinishConfirmUntil = 0;
let utmostFinishConfirmTimer = null;
let utmostFinishConfirmCount = 0;
let utmostFinishConfirmSource = '';
let flowWheelDelta = 0;
let flowWheelGestureLocked = false;
let flowWheelResetTimer = null;
let worshipRequestToken = 0;
let worshipSeeking = false;
let worshipSeekResumeAfterCommit = false;
// A newer gesture owns playback, including any native audio still awaiting a reply.
let worshipTransportToken = 0;
let worshipSeekPreviewTimer = null;
let worshipSeekPreviewInFlight = false;
let worshipSeekPreviewPosition = null;
let currentWorshipAudioSrc = '';
let worshipPlaybackDesired = false;
let worshipPlaybackRecoveryTimer = null;
let worshipPlaybackRecoveryInFlight = false;
let lastWorshipNativeAudioLoadAt = 0;
let lastWorshipNativeAudioLoadPosition = null;
let worshipNativeAudioLoadInFlightPosition = null;
const FLOW_ORDER = ['cover', 'worship', 'scripture', 'utmost'];
const COVER_LAYOUT_WIDTH = 1280;
const COVER_LAYOUT_HEIGHT = 720;
const FLOW_LAYOUT_WIDTH = 405;
const FLOW_LAYOUT_HEIGHT = 720;
const FLOW_MIN_CONTROL_SIZE = 44;
const FLOW_MIN_ICON_SIZE = 19;
const UTMOST_FINISH_CONFIRM_MS = 3500;
const FLOW_WHEEL_THRESHOLD = 36;
const FLOW_WHEEL_IDLE_MS = 300;
const FLOW_FOOTER_HOTZONE_RATIO = 0.16;
const FLOW_FOOTER_HOTZONE_MIN = 72;
const FLOW_FOOTER_HOTZONE_MAX = 150;
const MAIN_TOOLBAR_HOTZONE_RATIO = 0.16;
const MAIN_TOOLBAR_HOTZONE_MIN = 72;
const MAIN_TOOLBAR_HOTZONE_MAX = 150;
const MAIN_TOOLBAR_SCALE_MIN = 0.5;
const MAIN_TOOLBAR_SCALE_MAX = 1.25;
const WORSHIP_SEEK_PREVIEW_MS = 120;
const WORSHIP_PLAYBACK_RECOVERY_DELAY_MS = 180;
const WORSHIP_RECENT_NATIVE_AUDIO_LOAD_MS = 700;
const WORSHIP_RECENT_NATIVE_AUDIO_POSITION_TOLERANCE = 1.5;

// ---------- 工具 ----------
function toast(msg, ms = 2200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}

async function nativeAudioCommand(channel, action, options = {}) {
  if (!USE_NATIVE_MAC_AUDIO) return { ok: true, native: false };
  try { return await window.api.nativeAudioCommand({ channel, action, ...options }); }
  catch (error) { return { ok: false, error: error.message }; }
}

function sendNativeAudio(channel, action, options = {}) {
  if (!USE_NATIVE_MAC_AUDIO) return;
  nativeAudioCommand(channel, action, options).catch(() => {});
}

function markWorshipNativeAudioLoaded(position) {
  if (!USE_NATIVE_MAC_AUDIO) return;
  lastWorshipNativeAudioLoadAt = Date.now();
  lastWorshipNativeAudioLoadPosition = Math.max(0, Number(position) || 0);
}

function markWorshipNativeAudioUnloaded() {
  lastWorshipNativeAudioLoadAt = 0;
  lastWorshipNativeAudioLoadPosition = null;
}

function stopNativeWorshipAudio() {
  markWorshipNativeAudioUnloaded();
  sendNativeAudio('worship', 'stop');
}

function clearWorshipPlaybackRecovery() {
  if (worshipPlaybackRecoveryTimer) clearTimeout(worshipPlaybackRecoveryTimer);
  worshipPlaybackRecoveryTimer = null;
}

function setWorshipPlaybackDesired(desired) {
  worshipPlaybackDesired = !!desired;
  if (!worshipPlaybackDesired) clearWorshipPlaybackRecovery();
}

function recentlyLoadedWorshipNativeAudio(position) {
  if (!USE_NATIVE_MAC_AUDIO) return false;
  if (
    worshipNativeAudioLoadInFlightPosition !== null &&
    Math.abs((Number(position) || 0) - worshipNativeAudioLoadInFlightPosition) <= WORSHIP_RECENT_NATIVE_AUDIO_POSITION_TOLERANCE
  ) return true;
  if (!lastWorshipNativeAudioLoadAt || lastWorshipNativeAudioLoadPosition === null) return false;
  const elapsed = Date.now() - lastWorshipNativeAudioLoadAt;
  if (elapsed < 0 || elapsed > WORSHIP_RECENT_NATIVE_AUDIO_LOAD_MS) return false;
  return Math.abs((Number(position) || 0) - lastWorshipNativeAudioLoadPosition) <= WORSHIP_RECENT_NATIVE_AUDIO_POSITION_TOLERANCE;
}

function stopNativeMusic() {
  nativeMusicLoaded = false;
  sendNativeAudio('music', 'stop');
}

function appDateParts(now = new Date()) {
  return DevotionalDate.dateParts(now);
}

function appDateKey(now = new Date()) {
  const { year, month, day } = appDateParts(now);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function appWeekday(year, month, day) {
  return CN_WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
}

function systemDateMD(now = new Date()) {
  const { month, day } = appDateParts(now);
  return `${month}/${day}`;
}

function systemDateChinese(now = new Date()) {
  const { month, day } = appDateParts(now);
  return `${month}月${day}日`;
}

// 把 Zoom 會議網頁連結轉成 zoommtg://，直接交給 Zoom App。
function zoomLaunchUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (host !== 'zoom.us' && !host.endsWith('.zoom.us')) return '';
    if (u.username || u.password) return '';
    if (u.protocol === 'zoommtg:') return u.href;
    if (u.protocol !== 'https:') return '';
    const m = u.pathname.match(/\/j\/(\d+)/);
    if (m) {
      let z = `zoommtg://${u.hostname}/join?action=join&confno=${m[1]}`;
      const pwd = u.searchParams.get('pwd');
      if (pwd) z += `&pwd=${encodeURIComponent(pwd)}`;
      return z;
    }
    return u.href;
  } catch (e) { return ''; }
}

// ---------- 封面 ----------
function materialLabel() {
  return (cachedUtmostDateKey === appDateKey() && cachedUtmost?.label) || '靈修教材';
}

function plainBookTitle(label) {
  return String(label || '').trim().replace(/^[《\s]+|[》\s]+$/g, '');
}

function coverMaterial() {
  if (cachedUtmostDateKey !== appDateKey() || !cachedUtmost) return '教材待確認';
  const { entries, plannedKeys, rest, title } = cachedUtmost;
  const label = plainBookTitle(cachedUtmost.label);
  if (rest) return title || '暫停聚會';
  const keys = plannedKeys || entries?.map(entry => entry.id).filter(Boolean) || [];
  if (label === '嚴肅會禱告手冊' && keys.length) {
    const units = keys.map(key => key.match(/^([上下])冊(第\d+[週天])$/));
    if (units.every(Boolean)) {
      const book = cachedUtmostDateKey.startsWith('2027-') ? '2027 全國嚴肅會禱告手冊' : label;
      return book + units.map(([,volume,unit], i) =>
        (units[i - 1]?.[1] === volume ? '' : `（${volume}）`) + unit).join('、');
    }
    return label + '・' + keys.join('、');
  }
  if (label === '自訂教材') return keys.join('、') || title || label;
  if (label === '竭誠獻上') return '《竭誠獻上》';
  return !label || label === '靈修教材' ? '教材待確認' : label;
}

function applyCover(backgroundUrl) {
  $('dateText').textContent = cfg.dateAuto ? systemDateMD() : (cfg.dateManual || systemDateMD());
  $('title1').textContent = cfg.title1 || '';
  $('title2').textContent = cfg.title2 || '';
  $('title3').textContent = cfg.title3 || '';
  $('scriptureLabel').textContent = cachedRest() ? '' : cfg.scriptureLabel || '';

  const rl = $('readingLines');
  rl.innerHTML = '';
  const auto = cfg.coverMaterialAuto !== false;
  const bookLine = coverMaterial();
  let includeUtmost = !auto;
  const extra = (cfg.readingExtra || '').split('\n').map(s => s.trim()).filter(Boolean).flatMap(line => {
    if (auto && cachedUtmostDateKey === appDateKey() && (plainBookTitle(line) === plainBookTitle(bookLine) ||
        plainBookTitle(line) === plainBookTitle(cachedUtmost?.label))) return [];
    if (plainBookTitle(line) !== '竭誠獻上') return [line];
    if (!includeUtmost) return [];
    includeUtmost = false;
    return ['《竭誠獻上》'];
  });
  const lines = cachedRest() ? [bookLine] : [scriptureIsCurrent() ? formatRef() : '讀經進度待更新',
    ...(auto ? [bookLine] : []), ...extra];
  if (cachedUtmostDateKey !== appDateKey()) $('materialPreview').textContent = '正在確認分享內容…';
  updateRefPreview();
  $('coverDateValue').textContent = $('dateText').textContent;
  $('extraTextValue').textContent = extra.length ? `${extra.length} 行` : cfg.readingExtra?.trim() ? '已略過書名' : '無';
  $('coverSummary').textContent = cachedRest() ? '休息日只顯示休息說明。' : '';
  lines.forEach((line) => {
    if (!line) return;
    const div = document.createElement('div');
    const suffix = line.search(/（[上下]）第\d+/);
    if (suffix > 0) {
      const unit = document.createElement('span');
      unit.className = 'cover-unit';
      unit.textContent = line.slice(suffix);
      div.append(line.slice(0, suffix), unit);
    } else div.textContent = line;
    rl.appendChild(div);
  });

  if (backgroundUrl !== null && backgroundUrl !== undefined) setBackground(backgroundUrl);
}

// Only trim thin, neutral screenshot borders. A plain edge wider than the
// limit belongs to the picture. Keep the original file and its colors intact.
function photoBorderInsets(image, bounds) {
  const { naturalWidth: w, naturalHeight: h } = image;
  const strip = document.createElement('canvas');
  const ctx = strip.getContext('2d', { willReadFrequently: true });
  function edge(vertical, reverse) {
    const length = vertical ? w : h;
    const depth = Math.min(20, Math.floor(length * .015) + 1);
    strip.width = vertical ? depth : 48;
    strip.height = vertical ? 48 : depth;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(image, vertical && reverse ? w - depth : 0, !vertical && reverse ? h - depth : 0,
      vertical ? depth : w, vertical ? h : depth, 0, 0, strip.width, strip.height);
    const { data } = ctx.getImageData(0, 0, strip.width, strip.height);
    for (let n = 0; n < depth; n++) {
      const pos = reverse ? depth - n - 1 : n;
      let neutral = 0;
      for (let i = 0; i < 48; i++) {
        const index = 4 * (vertical ? i * depth + pos : pos * 48 + i);
        const lo = Math.min(data[index], data[index + 1], data[index + 2]);
        const hi = Math.max(data[index], data[index + 1], data[index + 2]);
        if (data[index + 3] === 0 || (lo >= 120 && hi - lo <= 5)) neutral++;
      }
      // A caption can interrupt the edge. Allow one source pixel for antialiasing.
      if (neutral < 36) return n ? n + 1 : 0;
    }
    return 0;
  }
  const top = edge(false, false), right = edge(true, true), bottom = edge(false, true), left = edge(true, false);
  if (bounds) Object.assign(bounds, { width: w - left - right, height: h - top - bottom });
  if (!(top || right || bottom || left)) return '';
  // One source pixel, scaled to whichever dimension fills the canvas.
  const px = `max(${100 / (w - left - right)}cqw, ${100 / (h - top - bottom)}cqh)`;
  return [top, right, bottom, left].map(n => `calc(-${n} * ${px})`).join(' ');
}

let photoDimensions, photoDrag;
const defaultFrame = { x: .5, y: 0, whole: false };

// Scale the actual cover layers together so the preview preserves font sizes,
// line breaks, trimmed edges and the positions of the date and reading card.
function mirrorCover() {
  const preview = $('photoPreview');
  const canvas = $('canvas');
  if (!preview.clientWidth || !canvas.clientWidth) return;
  const copy = document.createElement('div');
  copy.className = canvas.className;
  copy.setAttribute('aria-hidden', 'true');
  for (const layer of canvas.querySelectorAll('.bg-image, .overlay-top, .overlay-bottom')) {
    const clone = layer.cloneNode(true);
    clone.classList.remove('hidden');
    clone.removeAttribute('id');
    for (const item of clone.querySelectorAll('[id]')) item.removeAttribute('id');
    copy.append(clone);
  }
  copy.style.transform = `scale(${preview.getBoundingClientRect().width / canvas.clientWidth})`;
  preview.replaceChildren(copy);
}

function updatePhotoPreview() {
  const canvas = $('canvas');
  const preview = $('photoPreview');
  const layer = $('bgImage');
  const photo = photoDimensions;
  const frame = photo?.frame || defaultFrame;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  preview.style.aspectRatio = `${w} / ${h}`;
  const surplus = photo ? photo.bounds.width * h / photo.bounds.height - w : 0;
  const cropped = Math.abs(surplus) >= .5 || !!photo?.inset;
  const whole = cropped && frame.whole;
  const axis = surplus > 0 ? 'x' : 'y';
  const movable = !whole && Math.abs(surplus) >= .5;
  canvas.classList.toggle('whole-photo', whole);
  layer.style.inset = whole ? '' : photo?.inset || '';
  layer.style.backgroundPosition = whole ? '' : `${frame.x * 100}% ${frame.y * 100}%`;
  $('photoWholeLabel').hidden = !cropped;
  $('photoWhole').checked = whole;
  $('photoReset').hidden = !cropped;
  $('photoReset').disabled = !whole && frame.x === .5 && frame.y === 0;
  preview.setAttribute('role', movable ? 'slider' : 'img');
  if (movable) {
    preview.tabIndex = 0;
    preview.setAttribute('aria-orientation', axis === 'x' ? 'horizontal' : 'vertical');
    preview.setAttribute('aria-valuenow', Math.round(frame[axis] * 100));
    preview.setAttribute('aria-valuetext', `從${axis === 'x' ? '左' : '上'}側起算 ${Math.round(frame[axis] * 100)}%`);
    const span = axis === 'x' ? surplus : photo.bounds.height * w / photo.bounds.width - h;
    photo.axis = axis;
    photo.span = span * preview.getBoundingClientRect().width / w;
  } else {
    for (const attr of ['tabindex', 'aria-orientation', 'aria-valuenow', 'aria-valuetext']) preview.removeAttribute(attr);
  }
  const hint = whole ? '已顯示整張照片。取消勾選可回到滿版。'
    : movable ? `${axis === 'x' ? '左右' : '上下'}拖曳或用方向鍵取景。保留全圖會留邊。`
    : cropped ? '滿版已略去照片細邊。' : photo ? '照片已完整滿版顯示。' : '可把照片拖到封面。配色可在主持台調整。';
  if ($('photoStatus').textContent !== hint) $('photoStatus').textContent = hint;
  mirrorCover();
}

function setupPhotoPreview() {
  const preview = $('photoPreview');
  new ResizeObserver(updatePhotoPreview).observe(preview);
  const observer = new MutationObserver(mirrorCover);
  for (const layer of $('canvas').querySelectorAll('.overlay-top,.overlay-bottom')) {
    observer.observe(layer, { subtree: true, childList: true, attributes: true });
  }
  $('pinToolbar').addEventListener('change', mirrorCover);
  const apply = (changes, persist = true) => {
    if (!photoDimensions) return;
    Object.assign(photoDimensions.frame, changes);
    updatePhotoPreview();
    if (persist) {
      cfg.photoFrame = { ...photoDimensions.frame, file: cfg.backgroundFile };
      saveSettings();
    }
  };
  const clamp = value => Math.min(1, Math.max(0, value));
  $('photoWhole').onchange = () => apply({ whole: $('photoWhole').checked });
  $('photoReset').onclick = () => apply(defaultFrame);
  preview.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary || preview.tabIndex < 0) return;
    const { axis, frame, span } = photoDimensions;
    photoDrag = { axis, span, id: event.pointerId, initial: frame[axis], start: event[axis === 'x' ? 'clientX' : 'clientY'] };
    preview.setPointerCapture(event.pointerId);
  };
  preview.onpointermove = event => {
    if (photoDrag?.id !== event.pointerId) return;
    const { axis, initial, start, span } = photoDrag;
    const delta = event[axis === 'x' ? 'clientX' : 'clientY'] - start;
    apply({ [axis]: clamp(initial - delta / span) }, false);
  };
  preview.onpointerup = event => {
    if (photoDrag?.id !== event.pointerId) return;
    photoDrag = null;
    apply({});
  };
  function cancelDrag() {
    if (!photoDrag) return;
    const { axis, initial } = photoDrag;
    photoDrag = null;
    apply({ [axis]: initial }, false);
  }
  preview.onlostpointercapture = cancelDrag;
  preview.onkeydown = event => {
    if (event.key === 'Escape' && photoDrag) {
      event.stopPropagation();
      cancelDrag();
      return;
    }
    if (preview.tabIndex < 0 || photoDrag) return;
    const { axis, frame } = photoDimensions;
    const step = event.shiftKey ? .1 : .01;
    const value = { ArrowLeft: frame[axis] - step, ArrowRight: frame[axis] + step,
      ArrowUp: frame[axis] - step, ArrowDown: frame[axis] + step, Home: 0, End: 1 }[event.key];
    if (!Number.isFinite(value)) return;
    event.preventDefault();
    event.stopPropagation();
    apply({ [axis]: clamp(value) });
  };
}

function setBackground(url) {
  const hasBackground = !!url;
  const image = hasBackground ? `url("${url}")` : 'none';
  $('canvas').classList.toggle('no-background', !hasBackground);
  const layer = $('bgImage');
  layer.style.backgroundImage = image;
  photoDrag = null;
  photoDimensions = null;
  updatePhotoPreview();
  if (hasBackground) {
    const source = new Image();
    const current = layer.style.backgroundImage;
    source.src = url;
    source.decode().then(() => {
      if (layer.style.backgroundImage !== current) return;
      const saved = cfg.photoFrame?.file === cfg.backgroundFile ? cfg.photoFrame : null;
      const bounds = { width: source.naturalWidth, height: source.naturalHeight };
      let inset = '';
      try { inset = photoBorderInsets(source, bounds); } catch { /* Keep the untrimmed source. */ }
      photoDimensions = { bounds, inset, frame: { ...defaultFrame, ...saved } };
      updatePhotoPreview();
    }).catch(() => { /* Native cover remains available for unreadable edge pixels. */ });
  }
  $('btnPickImage').textContent = hasBackground ? '更換照片' : '選擇照片';
}

// ---------- 本日經文下拉選單 ----------
function bookByName(name) {
  return window.AssignmentShared.findBibleBook(name, window.BIBLE) || window.BIBLE[0];
}
function clampNum(v, lo, hi) { v = parseInt(v, 10) || lo; return Math.min(hi, Math.max(lo, v)); }
function fillNumberSelect(sel, n, val, min = 1) {
  sel.innerHTML = '';
  for (let i = min; i <= n; i++) {
    const o = document.createElement('option');
    o.value = i; o.textContent = i;
    if (i === val) o.selected = true;
    sel.appendChild(o);
  }
}

// 依開始位置重建結束選項，確保結束章節不早於開始章節。
function syncEndOptions(desiredEndCh, desiredEndV) {
  const bk = bookByName($('bkBook').value);
  const sc = +$('bkStartCh').value, sv = +$('bkStartV').value;
  const nCh = bk.v.length;
  let ec = clampNum(desiredEndCh, sc, nCh);
  fillNumberSelect($('bkEndCh'), nCh, ec, sc);
  ec = +$('bkEndCh').value;
  const vMin = (ec === sc) ? sv : 1;
  const ev = clampNum(desiredEndV, vMin, bk.v[ec - 1]);
  fillNumberSelect($('bkEndV'), bk.v[ec - 1], ev, vMin);
}
function fillBookSelect() {
  const sel = $('bkBook');
  sel.innerHTML = '';
  window.BIBLE.forEach((b) => {
    const o = document.createElement('option');
    o.value = b.n; o.textContent = b.n;
    sel.appendChild(o);
  });
}
function formatRef() {
  const book = cfg.scriptureBook || '';
  const sc = cfg.scriptureStartCh, sv = cfg.scriptureStartV, ec = cfg.scriptureEndCh, ev = cfg.scriptureEndV;
  if (sc === ec) return sv === ev ? `${book}${sc}:${sv}` : `${book}${sc}:${sv}-${ev}`;
  return `${book}${sc}:${sv}-${ec}:${ev}`;
}
function updateRefPreview() {
  $('refPreview').textContent = cachedRest() ? '休息日' : scriptureIsCurrent() ? formatRef() : '讀經進度待更新';
}

function currentRefPayload() {
  return {
    book: cfg.scriptureBook,
    startCh: cfg.scriptureStartCh,
    startV: cfg.scriptureStartV,
    endCh: cfg.scriptureEndCh,
    endV: cfg.scriptureEndV
  };
}

function normalizeScriptureConfig() {
  const before = JSON.stringify([
    cfg.scriptureBook,
    cfg.scriptureStartCh,
    cfg.scriptureStartV,
    cfg.scriptureEndCh,
    cfg.scriptureEndV
  ]);
  const bk = bookByName(cfg.scriptureBook);
  const startCh = clampNum(cfg.scriptureStartCh, 1, bk.v.length);
  const startV = clampNum(cfg.scriptureStartV, 1, bk.v[startCh - 1]);
  const endCh = clampNum(cfg.scriptureEndCh, startCh, bk.v.length);
  const endV = clampNum(cfg.scriptureEndV, endCh === startCh ? startV : 1, bk.v[endCh - 1]);
  cfg.scriptureBook = bk.n;
  cfg.scriptureStartCh = startCh;
  cfg.scriptureStartV = startV;
  cfg.scriptureEndCh = endCh;
  cfg.scriptureEndV = endV;
  return before !== JSON.stringify([bk.n, startCh, startV, endCh, endV]);
}

// 依 cfg 目前值填入四個下拉選單。
function fillScriptureControls() {
  normalizeScriptureConfig();
  const bk = bookByName(cfg.scriptureBook);
  $('bkBook').value = bk.n;
  const nCh = bk.v.length;
  const sc = cfg.scriptureStartCh;
  fillNumberSelect($('bkStartCh'), nCh, sc);
  fillNumberSelect($('bkStartV'), bk.v[sc - 1], cfg.scriptureStartV);
  syncEndOptions(cfg.scriptureEndCh, cfg.scriptureEndV);
  cfg.scriptureStartCh = +$('bkStartCh').value;
  cfg.scriptureStartV = +$('bkStartV').value;
  cfg.scriptureEndCh = +$('bkEndCh').value;
  cfg.scriptureEndV = +$('bkEndV').value;
  updateRefPreview();
}

// 級聯更新章節範圍並存檔。
function onScriptureChange(which) {
  const bk = bookByName($('bkBook').value);
  cfg.scriptureBook = bk.n;
  const nCh = bk.v.length;
  if (which === 'book') {
    fillNumberSelect($('bkStartCh'), nCh, 1);
    fillNumberSelect($('bkStartV'), bk.v[0], 1);
    syncEndOptions(1, 1);
  } else if (which === 'startCh') {
    fillNumberSelect($('bkStartV'), bk.v[$('bkStartCh').value - 1], 1);
    syncEndOptions(+$('bkEndCh').value, +$('bkEndV').value);
  } else if (which === 'startV') {
    syncEndOptions(+$('bkEndCh').value, +$('bkEndV').value);
  } else if (which === 'endCh') {
    syncEndOptions(+$('bkEndCh').value, +$('bkEndV').value);
  }
  cfg.scriptureStartCh = +$('bkStartCh').value;
  cfg.scriptureStartV = +$('bkStartV').value;
  cfg.scriptureEndCh = +$('bkEndCh').value;
  cfg.scriptureEndV = +$('bkEndV').value;
  cfg.scriptureDateKey = appDateKey();
  invalidateScriptureData();
  updateRefPreview();
  applyCover(null);
  saveSettings();
}

// 套用 Google 試算表中今天的經文範圍。
function applyScheduleRow(row, dateKey = appDateKey()) {
  const bk = window.AssignmentShared.findBibleBook(row.book, window.BIBLE);
  if (!bk) return false;
  const nCh = bk.v.length;
  const sc = clampNum(row.startCh, 1, nCh);
  const sv = clampNum(row.startV, 1, bk.v[sc - 1]);
  const ec = clampNum(row.endCh, sc, nCh);
  const ev = clampNum(row.endV, ec === sc ? sv : 1, bk.v[ec - 1]);
  if (cfg.scriptureDateKey === dateKey && scriptureRefKey() === scriptureRefKey({
    book: bk.n, startCh: sc, startV: sv, endCh: ec, endV: ev
  })) return true;
  cfg.scriptureBook = bk.n;
  cfg.scriptureDateKey = dateKey;
  cfg.scriptureStartCh = sc; cfg.scriptureStartV = sv;
  cfg.scriptureEndCh = ec; cfg.scriptureEndV = ev;
  fillScriptureControls();
  applyCover(null);
  invalidateScriptureData();
  saveSettings();
  return true;
}
async function applySchedule(manual, forceRefresh = false) {
  if (!cfg.scheduleUrl) { if (manual) toast('請先設定排程網址'); return false; }
  const st = $('scheduleStatus');
  if (st) st.textContent = '讀取今日排程中...';
  const r = await window.api.scheduleToday(cfg.scheduleUrl, { forceRefresh });
  if (r.date && r.date !== appDateKey()) return false;
  if (!r.ok) { const m = '讀取失敗：' + (r.error || ''); if (st) st.textContent = m; if (manual) toast(m, 4000); return false; }
  if (!r.found) { const m = '找不到 ' + systemDateMD() + ' 的排程'; if (st) st.textContent = m; if (manual) toast(m, 3500); return false; }
  if (applyScheduleRow(r.row, r.date)) {
    const m = r.stale ? '沿用離線排程 ' + systemDateMD() + '：' + formatRef() : '已更新讀經進度';
    if (st) st.textContent = m;
    if (manual) toast(m, 3000);
    return !r.stale;
  } else {
    const m = '排程資料格式不正確：' + r.row.book;
    if (st) st.textContent = m;
    if (manual) toast(m, 4000);
    return false;
  }
}

// ---------- 早靈修公告 ----------
const CN_WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const ZOOM_MEETING_PASSCODE = '52141425';
const ZOOM_PASSCODE_HINT = '我愛耶穌耶穌愛我';

function parseZoomUrl(url) {
  if (!url) return { id: '' };
  try {
    const u = new URL(url);
    const m = u.pathname.match(/\/j\/(\d+)/);
    return { id: m ? m[1] : '' };
  } catch { return { id: '' }; }
}

function todayCNDate(now = new Date()) {
  let date = appDateParts(now);
  if (cfg && cfg.dateAuto === false) {
    const manual = String(cfg.dateManual || '').match(/^(\d{1,2})\/(\d{1,2})$/);
    if (manual) {
      const month = Number(manual[1]);
      const day = Number(manual[2]);
      const candidate = new Date(Date.UTC(date.year, month - 1, day));
      if (candidate.getUTCMonth() === month - 1 && candidate.getUTCDate() === day) {
        date = { ...date, month, day };
      }
    }
  }
  return date.month + '月' + date.day + '日' + appWeekday(date.year, date.month, date.day);
}

function chineseChapterNumber(value) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n <= 0 || n > 999) return String(value || '');
  const digits = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  if (n < 10) return digits[n];
  if (n < 100) {
    const tens = Math.floor(n / 10);
    return (tens === 1 ? '' : digits[tens]) + '十' + digits[n % 10];
  }
  const hundreds = Math.floor(n / 100);
  const remainder = n % 100;
  if (!remainder) return digits[hundreds] + '百';
  if (remainder < 10) return digits[hundreds] + '百零' + digits[remainder];
  const tens = Math.floor(remainder / 10);
  return digits[hundreds] + '百' + digits[tens] + '十' + digits[remainder % 10];
}

function formatScriptureShort() {
  const bk = cfg.scriptureBook || '';
  const sc = cfg.scriptureStartCh, sv = cfg.scriptureStartV, ec = cfg.scriptureEndCh, ev = cfg.scriptureEndV;
  if (!bk) return '';
  if (sc === ec && sv === ev) return bk + ' ' + sc + ':' + sv;
  if (sc === ec) return bk + ' ' + sc + ':' + sv + '-' + ev;
  return bk + ' ' + sc + ':' + sv + '-' + ec + ':' + ev;
}

function formatScriptureBookTitle() {
  return formatScriptureShort();
}

function formatScriptureAnnouncementRef() {
  const book = String(cfg.scriptureBook || '').trim();
  const startChapterNumber = Number.parseInt(cfg.scriptureStartCh, 10);
  const endChapterNumber = Number.parseInt(cfg.scriptureEndCh, 10);
  const startChapter = chineseChapterNumber(startChapterNumber);
  const endChapter = chineseChapterNumber(endChapterNumber);
  const startVerse = Number.parseInt(cfg.scriptureStartV, 10);
  const endVerse = Number.parseInt(cfg.scriptureEndV, 10);
  if (!book || !startChapter || !startVerse || !endChapter || !endVerse) return '';
  if (startChapterNumber === endChapterNumber && startVerse === endVerse) {
    return `${book}${startChapter}：${startVerse}`;
  }
  if (startChapterNumber === endChapterNumber) {
    return `${book}${startChapter}：${startVerse}-${endVerse}`;
  }
  return `${book}${startChapter}：${startVerse}-${endChapter}：${endVerse}`;
}

function youtubeVideoId(value) {
  try {
    const url = new URL(String(value || '').trim());
    const host = url.hostname.toLowerCase();
    let id = '';
    if (host === 'youtu.be') {
      id = url.pathname.split('/').filter(Boolean)[0] || '';
    } else if (host === 'youtube.com' || host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com')) {
      id = url.searchParams.get('v') || '';
      if (!id) {
        const pathMatch = url.pathname.match(/^\/(?:embed|shorts|live)\/([^/]+)/);
        id = pathMatch ? pathMatch[1] : '';
      }
    }
    return /^[A-Za-z0-9_-]{6,32}$/.test(id) ? id : '';
  } catch {
    return '';
  }
}

function normalizeWorshipTitle(value) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 128);
}

function meaningfulWorshipTitle(value) {
  const title = normalizeWorshipTitle(value);
  return /^自訂敬拜影片(?:\s+\d+)?$/.test(title) ? '' : title;
}

function sameWorshipUrl(left, right) {
  const leftUrl = String(left || '').trim();
  const rightUrl = String(right || '').trim();
  if (!leftUrl || !rightUrl) return false;
  if (leftUrl === rightUrl) return true;
  const leftVideoId = youtubeVideoId(leftUrl);
  return !!leftVideoId && leftVideoId === youtubeVideoId(rightUrl);
}

function currentWorshipAnnouncement() {
  const song = songForDay();
  const url = String(song.worshipUrl || '').trim();
  const title = sameWorshipUrl(song.worshipTitleUrl, url) ? meaningfulWorshipTitle(song.worshipTitle) : '';
  return { title, url };
}

const worshipTitleCache = new Map();
const worshipTitleInflight = new Map();
let manualWorshipTitleRequestToken = 0;

function worshipTitleCacheKey(url) {
  return youtubeVideoId(url) || String(url || '').trim();
}

async function lookupWorshipTitle(url) {
  const normalizedUrl = normalizeCustomWorshipUrl(url);
  if (!normalizedUrl) return '';
  const key = worshipTitleCacheKey(normalizedUrl);
  if (worshipTitleCache.has(key)) return worshipTitleCache.get(key);
  if (worshipTitleInflight.has(key)) return worshipTitleInflight.get(key);
  const request = window.api.youtubeMetadata(normalizedUrl)
    .then((result) => result && result.ok ? meaningfulWorshipTitle(result.title) : '')
    .catch(() => '')
    .then((title) => {
      if (title) worshipTitleCache.set(key, title);
      return title;
    })
    .finally(() => worshipTitleInflight.delete(key));
  worshipTitleInflight.set(key, request);
  return request;
}

async function ensureCurrentWorshipAnnouncementTitle(showProgress = false) {
  const date = appDateKey();
  let worship = currentWorshipAnnouncement();
  if (!worship.url || worship.title) return worship;
  const requestedUrl = worship.url;
  if (showProgress) toast('正在讀取敬拜歌名…', 4000);
  const title = await lookupWorshipTitle(requestedUrl);
  if (date !== appDateKey() || !sameWorshipUrl(songForDay().worshipUrl, requestedUrl)) return currentWorshipAnnouncement();
  if (!title) return currentWorshipAnnouncement();

  const latest = currentWorshipAnnouncement();
  if (latest.title) return latest;
  const resolvedTitle = title;
  const manualTitle = $('inWorshipTitle');
  if (songDay === date && manualTitle && sameWorshipUrl($('inWorshipUrl').value, requestedUrl)) {
    // Do not overwrite a title being edited while metadata was in flight.
    if (meaningfulWorshipTitle(manualTitle.value)) return currentWorshipAnnouncement();
    manualTitle.value = resolvedTitle;
    manualTitle.dataset.url = requestedUrl;
  }
  const fields = { worshipTitle: resolvedTitle, worshipTitleUrl: requestedUrl };
  Object.assign(songForDay(), fields);
  if (songDay === date) Object.assign(editorSong(), fields);
  await window.api.setConfig(cfg);
  if (date !== appDateKey() || !sameWorshipUrl(songForDay().worshipUrl, requestedUrl)) return currentWorshipAnnouncement();
  worship = currentWorshipAnnouncement();
  return worship.title ? worship : { title: resolvedTitle, url: requestedUrl };
}

function focusWorshipTitleEditor() {
  selectSongDay(activeSongDay);
  openSettings('media');
  $('inWorshipTitle').focus();
}

function buildAnnounceText(now = new Date(), material = '竭誠獻上') {
  const z = parseZoomUrl(cfg.zoomUrl);
  const idFmt = z.id ? z.id.replace(/(\d{1,4})(?=(\d{4})+(?!\d))/g, '$1 ').trim() : '';
  const ref = formatScriptureAnnouncementRef();
  const worship = currentWorshipAnnouncement();
  return [
    '親愛的活水家人們，早安，',
    '今天是' + todayCNDate(now) + '。',
    '',
    '請預備大家的聖經',
    '【聖經】' + ref,
    '【' + material + '】',
    '',
    '主題: 早靈修班',
    '時間: 週二-周五 8:30 am',
    '',
    '加入 Zoom 會議',
    String(cfg.zoomUrl || '').trim(),
    '',
    '蘋果電腦平板手機，',
    '請手動輸入帳號密碼喔！',
    '帳號：' + idFmt,
    '密碼：' + ZOOM_MEETING_PASSCODE,
    '(' + ZOOM_PASSCODE_HINT + '）',
    '',
    '敬拜詩歌：' + worship.title,
    worship.url
  ].join('\n');
}

async function copyAnnounce() {
  // If the settings drawer is open, use its current controls even before the
  // debounced config write finishes. The announcement then mirrors playback.
  const settingsPanel = $('settingsPanel');
  if (settingsPanel && !settingsPanel.classList.contains('hidden')) collectSettings();
  await refreshDailyReadingDataIfNeeded();
  if (!scriptureIsCurrent()) {
    toast('靈修日期的經文尚未取得，請先更新進度再複製公告', 4000);
    return;
  }
  if (cachedRest()) { toast('這一天暫停聚會，不產生聚會公告'); return; }
  const worship = await ensureCurrentWorshipAnnouncementTitle(true);
  if (worship.url && !worship.title) {
    focusWorshipTitleEditor(worship.url);
    toast('無法自動取得歌名，請先填寫「公告歌名」再複製', 5200);
    return;
  }
  const reading = await ensureUtmostData();
  if (!reading.ok && materialLabel() === '靈修教材') {
    toast('請先確認今天的靈修教材，再複製公告。', 4000);
    return;
  }
  const text = buildAnnounceText(new Date(), materialLabel() + (reading.entries?.[0]?.id ? '・' + reading.title : ''));
  await window.api.writeClipboard(text);
  toast('已複製公告，可以直接貼到群組上', 3200);
}

// ---------- 設定資料 ----------
function parseManualDate(value) {
  const m = String(value || '').match(/^(\d{1,2})\/(\d{1,2})$/);
  const now = appDateParts();
  return {
    month: clampNum(m ? m[1] : now.month, 1, 12),
    day: clampNum(m ? m[2] : now.day, 1, 31)
  };
}

function daysInMonth(month) {
  return new Date(Date.UTC(appDateParts().year, month, 0)).getUTCDate();
}

function fillDateSelects() {
  const { month, day } = parseManualDate(cfg.dateManual);
  fillNumberSelect($('dateMonth'), 12, month);
  syncDateDayOptions(day);
}

function syncDateDayOptions(day) {
  const month = +$('dateMonth').value || appDateParts().month;
  fillNumberSelect($('dateDay'), daysInMonth(month), clampNum(day, 1, daysInMonth(month)));
}

function normalizeCustomWorshipUrl(value) {
  const url = String(value || '').trim();
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const isYouTube = host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com');
    if (parsed.protocol !== 'https:' || !isYouTube || parsed.username || parsed.password) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function prepareWorshipTitleDraft(titleInput, url) {
  const resolvedUrl = titleInput.dataset.url || '';
  if (resolvedUrl && !sameWorshipUrl(resolvedUrl, url)) {
    titleInput.value = '';
    delete titleInput.dataset.url;
  }
}

async function prefillManualWorshipTitle() {
  const url = normalizeCustomWorshipUrl($('inWorshipUrl').value);
  const titleInput = $('inWorshipTitle');
  prepareWorshipTitleDraft(titleInput, url);
  if (!url || meaningfulWorshipTitle(titleInput.value)) return;
  const known = { url: editorSong().worshipTitleUrl, title: editorSong().worshipTitle };
  const knownTitle = sameWorshipUrl(known.url, url) ? meaningfulWorshipTitle(known.title) : '';
  if (knownTitle) {
    titleInput.value = knownTitle;
    titleInput.dataset.url = url;
    $('songs').dispatchEvent(new Event('check-selection'));
    collectSongSettings();
    await saveSettings();
    return;
  }
  const token = ++manualWorshipTitleRequestToken;
  const title = await lookupWorshipTitle(url);
  if (token !== manualWorshipTitleRequestToken) return;
  if (!sameWorshipUrl($('inWorshipUrl').value, url) || meaningfulWorshipTitle(titleInput.value)) return;
  if (title) {
    titleInput.value = title;
    titleInput.dataset.url = url;
    $('songs').dispatchEvent(new Event('check-selection'));
    collectSongSettings();
    await saveSettings();
  }
}

function fillWorshipTime(prefix, value) {
  $(prefix + 'Minutes').value = value == null ? '' : String(Math.floor(value / 60)).padStart(2, '0');
  $(prefix + 'Seconds').value = value == null ? '' : String(value % 60).padStart(2, '0');
  $(prefix + 'Minutes').setCustomValidity('');
  $(prefix + 'Seconds').setCustomValidity('');
}

function resetWorshipRangeForUrl() {
  const url = $('inWorshipUrl').value.trim();
  if (url === String(editorSong().worshipUrl || '').trim() || sameWorshipUrl(url, editorSong().worshipUrl)) return;
  fillWorshipTime('worshipStart', null);
  fillWorshipTime('worshipEnd', null);
}

function readWorshipTime(prefix) {
  const minutes = $(prefix + 'Minutes');
  const seconds = $(prefix + 'Seconds');
  minutes.setCustomValidity('');
  seconds.setCustomValidity('');
  if (!minutes.checkValidity() || !seconds.checkValidity()) return Number.NaN;
  return window.WorshipShared.parseTimeParts(minutes.value, seconds.value);
}

function fillSettings() {
  $('preparationTime').value = cfg.preparationTime || '10:00';
  $('pinToolbar').checked = !!cfg.pinToolbar;
  $('dateAuto').checked = !!cfg.dateAuto;
  $('manualDateFields').hidden = !!cfg.dateAuto;
  fillDateSelects();
  $('inReading').value = cfg.readingExtra || '';
  $('coverMaterialAuto').checked = cfg.coverMaterialAuto !== false;
  $('scheduleEnabled').checked = !!cfg.scheduleEnabled;
  $('inScheduleUrl').value = cfg.scheduleUrl || '';
  fillScriptureControls();
  $('inMusicUrl').value = cfg.musicUrl || '';
  fillSongFields();
  $('musicVolume').value = cfg.musicVolume;
  $('autoPlayMusic').checked = !!cfg.autoPlayMusic;
  $('preventLeftArrowWorship').checked = cfg.preventLeftArrowWorship !== false;
  $('cacheKeepDays').value = String(cfg.cacheKeepDays != null ? cfg.cacheKeepDays : 30);
}

function fillSongFields() {
  const song = editorSong();
  $('inWorshipUrl').value = song.worshipUrl || '';
  const title = !song.worshipUrl || sameWorshipUrl(song.worshipTitleUrl, song.worshipUrl) ? meaningfulWorshipTitle(song.worshipTitle) : '';
  $('inWorshipTitle').value = title;
  if (title) $('inWorshipTitle').dataset.url = song.worshipTitleUrl;
  else delete $('inWorshipTitle').dataset.url;
  fillWorshipTime('worshipStart', song.worshipStartSeconds || null);
  fillWorshipTime('worshipEnd', song.worshipEndSeconds);
  $('worshipFadeIn').value = song.worshipFadeInSeconds ?? 1;
  $('worshipFadeOut').value = song.worshipFadeOutSeconds ?? 1;
}

function collectSongSettings() {
  const song = editorSong();
  song.worshipUrl = $('inWorshipUrl').value.trim();
  syncVideoSource();
  const start = readWorshipTime('worshipStart') ?? 0;
  const end = readWorshipTime('worshipEnd');
  const reversed = Number.isFinite(start) && Number.isFinite(end) && end <= start;
  if (reversed) {
    $('worshipEndMinutes').setCustomValidity('結束時間必須晚於開始時間');
  }
  // The two endpoints form a pair. Keep the last valid pair while editing,
  // without blocking changes to the daily schedule or unrelated controls.
  const outside = videoDuration > 0 && (start >= videoDuration || end > videoDuration);
  const validRange = Number.isFinite(start) && (end === null || Number.isFinite(end)) && !reversed && !outside;
  if (validRange) {
    song.worshipStartSeconds = start;
    song.worshipEndSeconds = end;
  }
  const fadeInValid = $('worshipFadeIn').checkValidity();
  const fadeOutValid = $('worshipFadeOut').checkValidity();
  if (fadeInValid) song.worshipFadeInSeconds = Number($('worshipFadeIn').value);
  if (fadeOutValid) song.worshipFadeOutSeconds = Number($('worshipFadeOut').value);
  const error = reversed ? '起訖未儲存，結束時間須晚於開始'
    : outside ? '起訖未儲存，請確認時間在影片長度內'
    : !validRange ? '起訖未儲存，請檢查分、秒（0–59 秒）'
    : !fadeInValid || !fadeOutValid ? '淡入或淡出未儲存，請填 0–10 秒，最多一位小數' : '';
  const hint = $('settingsSaveHint');
  hint.classList.toggle('has-error', !!error);
  const message = error || '自動儲存至本機';
  if (hint.textContent !== message) hint.textContent = message;

  updateRangeTracks();
  song.worshipTitle = meaningfulWorshipTitle($('inWorshipTitle').value);
  song.worshipTitleUrl = song.worshipUrl;
  if (song.worshipTitle) $('inWorshipTitle').dataset.url = song.worshipUrl;
  else delete $('inWorshipTitle').dataset.url;
  saveSongDraft();
}

function collectSettings() {
  collectSongSettings();
  cfg.dateAuto = $('dateAuto').checked;
  cfg.dateManual = `${+$('dateMonth').value}/${+$('dateDay').value}`;
  cfg.readingExtra = $('inReading').value;
  cfg.coverMaterialAuto = $('coverMaterialAuto').checked;
  cfg.scheduleEnabled = $('scheduleEnabled').checked;
  cfg.scheduleUrl = $('inScheduleUrl').value.trim();
  cfg.musicUrl = $('inMusicUrl').value.trim();
  cfg.musicVolume = parseFloat($('musicVolume').value);
  cfg.autoPlayMusic = $('autoPlayMusic').checked;
  cfg.preventLeftArrowWorship = $('preventLeftArrowWorship').checked;
  cfg.cacheKeepDays = parseInt($('cacheKeepDays').value, 10);
}

async function pasteInto(inputId) {
  const day = songDay;
  const txt = await window.api.readClipboard();
  if (inputId === 'inWorshipUrl' && day !== songDay) return;
  if (txt && txt.trim()) {
    const el = $(inputId);
    el.value = txt.trim();
    el.dispatchEvent(new Event('change'));
    toast('已貼上');
  } else {
    toast('剪貼簿沒有內容');
  }
}

function saveSettings() {
  const revision = ++pendingSettingsSave;
  const hint = $('settingsSaveHint');
  const cutoff = cfg.preparationTime;
  const valid = !hint.classList.contains('has-error');
  if (valid) hint.textContent = '儲存中…';
  $('retrySave').hidden = true;
  return window.api.setConfig(cfg).then(() => {
    if (revision !== pendingSettingsSave) return;
    if (valid) hint.textContent = '已儲存';
    if (cutoff !== savedCutoff) {
      savedCutoff = cutoff;
      DevotionalDate.configure(cutoff);
      syncSongDay();
      refreshDailyReadingData({ forceRefresh: true }).catch(console.warn);
      if (!$('settingsPanel').classList.contains('hidden')) $('songs').dispatchEvent(new Event('refresh-songs'));
    }
    checkVideo();
  }).catch(error => {
    if (revision !== pendingSettingsSave) return;
    if (valid) hint.textContent = '儲存失敗';
    $('retrySave').hidden = false;
    toast('設定儲存失敗：' + error.message, 3000);
  });
}

function onSettingsChanged(event) {
  if (event?.target?.closest('#settingsMedia fieldset:first-child')) {
    collectSongSettings();
    saveSettings();
    return;
  }
  collectSettings();
  $('manualDateFields').hidden = !!cfg.dateAuto;
  applyCover(null);
  if (USE_NATIVE_MAC_AUDIO) {
    if (nativeMusicLoaded) sendNativeAudio('music', 'volume', { volume: cfg.musicVolume });
  } else {
    $('bgAudio').volume = cfg.musicVolume;
  }
  saveSettings();
}

// ---------- 下載進度 ----------
function showBadge(text) { const b = $('dlBadge'); b.textContent = text; b.classList.remove('hidden'); }
function hideBadge() { $('dlBadge').classList.add('hidden'); }

const downloadProgressStates = new Map();
function handleMediaProgress(update) {
  let { kind, percent, phase, url, quality, requestId } = update;
  const expectedUrl = kind === 'video' ? editorSong().worshipUrl : cfg.musicUrl;
  if (url && !sameWorshipUrl(url, expectedUrl)) return;
  if (kind === 'video' && quality != null && Number(quality) !== Number(cfg.videoQuality)) return;
  const previous = downloadProgressStates.get(kind);
  if (previous && previous.timer) clearTimeout(previous.timer);
  const sameRequest = previous && sameWorshipUrl(previous.url, url) && previous.phase !== 'error' &&
    (!requestId || !previous.requestId || previous.requestId === requestId);
  if (sameRequest) percent = Math.max(Number(previous.percent) || 0, Number(percent) || 0);
  if (sameRequest && phase === 'prepare' && previous.percent > 0) phase = previous.phase;
  const state = { kind, percent, phase, url, requestId: requestId || (sameRequest ? previous.requestId : ''),
    downloadedBytes: update.downloadedBytes ?? (sameRequest ? previous.downloadedBytes : undefined), timer: null };
  downloadProgressStates.set(kind, state);
  const renderProgress = () => {
    const active = [...downloadProgressStates.values()].filter((item) => sameWorshipUrl(item.url, item.kind === 'video' ? editorSong().worshipUrl : cfg.musicUrl));
    if (active.length) showBadge(active.map((item) => mediaProgressLabel(item.kind, item.percent, item.phase, '下載', item)).join(' · '));
    else hideBadge();
  };
  if (phase === 'error' || phase === 'clear') downloadProgressStates.delete(kind);
  renderProgress();
  if (phase === 'clear') return;
  if (kind === 'video' && !$('worshipLayer').classList.contains('hidden') && phase !== 'error') {
    $('worshipLoading').textContent = mediaProgressLabel(kind, percent, phase, '載入', state);
  }
  if (Number(percent) >= 100) state.timer = setTimeout(() => {
    if (downloadProgressStates.get(kind) !== state) return;
    downloadProgressStates.delete(kind);
    renderProgress();
  }, 800);
}

function mediaProgressLabel(kind, percent, phase, action = '下載', details = null) {
  const label = kind === 'video' ? '敬拜影片' : '背景音樂';
  const value = Number(percent);
  if (['update', 'retry', 'fallback720'].includes(phase)) {
    const message = { update: '更新下載工具中', retry: '重新嘗試下載中', fallback720: '改用 720p 重新下載中' }[phase];
    return `${label}${message}…`;
  }
  if (phase === 'merge' && (!Number.isFinite(value) || value < 100)) return `${label}合併檔案中...`;
  const bytes = Number(details?.downloadedBytes);
  const sizeLabel = phase === 'download' && Number.isFinite(bytes) && bytes > 0
    ? bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
      : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
        : `${Math.max(1, Math.round(bytes / 1024))} KB`
    : '';
  const transferred = sizeLabel ? ` · 已下載 ${sizeLabel}` : '';
  if (Number.isFinite(value) && value > 0) return `${label}${action}中 ${Math.round(value)}%${transferred}`;
  if (transferred) return `${label}${action}中${transferred}`;
  const phaseLabels = {
    prepare: '準備中',
    extract: '解析連結中',
    check: '檢查格式中',
    download: `${action}中`,
    update: '更新下載工具中',
    retry: '重新嘗試中',
    fallback720: '改用 720p 下載中',
    merge: '合併檔案中'
  };
  return `${label}${phaseLabels[phase] || `${action}中`}...`;
}

// 在背景預先下載媒體，減少正式播放時的等待。
async function prefetch(kind) {
  const label = kind === 'video' ? '敬拜影片' : '背景音樂';
  const url = kind === 'video' ? editorSong().worshipUrl : cfg.musicUrl;
  if (!url) return;
  const source = videoSource;
  const s = await window.api.mediaStatus(url, kind, cfg.videoQuality).catch(() => ({}));
  if (kind === 'video') {
    if (source !== videoSource || url !== editorSong().worshipUrl || videoJob) return;
    if (s.cached && !videoError) return checkVideo();
    const result = await prepareVideo();
    if (result && !result.ok && isMainCover() && $('settingsPanel').classList.contains('hidden')) toast('敬拜影片下載失敗，請至設定重試', 5200);
    return;
  }
  if (s.cached || url !== cfg.musicUrl) return;
  handleMediaProgress({ kind, percent: 0, phase: 'prepare', url });
  const r = await window.api.ensureMedia(url, kind, cfg.videoQuality);
  if (url !== cfg.musicUrl) return;
  handleMediaProgress({ kind, percent: r.ok ? 100 : 0, phase: r.ok ? 'done' : 'error', url });
  if (!r.ok) {
    toast(label + '下載失敗：' + r.error, 5200);
    return;
  }
  toast(label + '已準備好', 3000);
}

// ---------- 背景音樂 ----------
function stopMusicImmediately() {
  musicRequestToken++;
  musicDesired = false;
  musicPlaying = false;
  if (musicFadeTimer) {
    clearInterval(musicFadeTimer);
    musicFadeTimer = null;
  }
  if (USE_NATIVE_MAC_AUDIO) stopNativeMusic();
  else $('bgAudio').pause();
  setMusicSwitchState(false);
}

async function resolveAndPlayMusic() {
  if (!isMainCover()) return;
  if (!cfg.musicUrl) {
    stopMusicImmediately();
    toast('請先設定背景音樂 YouTube 連結');
    openSettings('media');
    $('backgroundMusicSettings').open = true;
    $('inMusicUrl').focus();
    return;
  }
  const requestedUrl = cfg.musicUrl;
  const requestToken = ++musicRequestToken;
  const isCurrent = () => requestToken === musicRequestToken && cfg.musicUrl === requestedUrl && musicDesired && isMainCover();
  if (musicFadeTimer) {
    clearInterval(musicFadeTimer);
    musicFadeTimer = null;
  }
  musicDesired = true;
  setMusicSwitchState(true);
  const a = $('bgAudio');
  try {
    const st = await window.api.mediaStatus(requestedUrl, 'audio');
    if (!isCurrent()) return;
    const needDownload = !st.cached;
    if (needDownload) handleMediaProgress({ kind: 'audio', percent: 0, phase: 'prepare', url: requestedUrl });
    const r = await window.api.ensureMedia(requestedUrl, 'audio');
    if (!isCurrent()) return;
    if (needDownload) handleMediaProgress({ kind: 'audio', percent: r.ok ? 100 : 0, phase: r.ok ? 'done' : 'error', url: requestedUrl });
    if (!r.ok) {
      stopMusicImmediately();
      toast('背景音樂下載失敗：' + r.error, 4000);
      return;
    }
    const resolvedSrc = normalizeMediaUrl(r.path);
    if (USE_NATIVE_MAC_AUDIO) {
      const nativeResult = await nativeAudioCommand('music', 'load', {
        source: resolvedSrc,
        loop: true,
        autoplay: true,
        position: 0,
        volume: cfg.musicVolume
      });
      if (!isCurrent()) return;
      if (!nativeResult.ok) throw new Error(nativeResult.error || 'macOS 原生音訊播放器無法啟動');
      nativeMusicLoaded = true;
    } else {
      if (normalizeMediaUrl(a.src) !== resolvedSrc) a.src = resolvedSrc;
      a.volume = cfg.musicVolume;
      await a.play();
      if (!isCurrent()) return;
    }
    musicPlaying = true;
    setMusicSwitchState(true);
    if (needDownload) toast('背景音樂已準備好，開始播放', 3000);
  } catch (e) {
    if (!isCurrent()) return;
    stopMusicImmediately();
    toast('播放失敗：' + e.message, 3000);
  }
}

function normalizeMediaUrl(value) {
  if (!value) return '';
  try { return new URL(value, window.location.href).href; }
  catch { return String(value); }
}

function fadeOutMusic(done) {
  musicDesired = false;
  musicRequestToken++;
  const a = $('bgAudio');
  const start = USE_NATIVE_MAC_AUDIO ? cfg.musicVolume : a.volume;
  const startedAt = Date.now();
  if (musicFadeTimer) return;
  setMusicSwitchState(false);
  musicFadeTimer = setInterval(() => {
    const progress = Math.min(1, (Date.now() - startedAt) / 1000);
    const nextVolume = Math.max(0, start * (1 - progress));
    if (USE_NATIVE_MAC_AUDIO) sendNativeAudio('music', 'volume', { volume: nextVolume });
    else a.volume = nextVolume;
    if (progress >= 1) {
      clearInterval(musicFadeTimer);
      musicFadeTimer = null;
      if (USE_NATIVE_MAC_AUDIO) stopNativeMusic();
      else {
        a.pause();
        a.volume = cfg.musicVolume;
      }
      musicPlaying = false;
      setMusicSwitchState(false);
      if (done) done();
    }
  }, 40);
}

function isMainCover() {
  return flowStep === 'cover' && !worshipActive && $('flowScreen').classList.contains('hidden');
}

function pauseMusicForFlow() {
  musicResumeOnCover = musicResumeOnCover || musicDesired || musicPlaying;
  if (musicPlaying) {
    if (!musicFadeTimer) fadeOutMusic();
  } else stopMusicImmediately();
}

function resumeMusicOnCover() {
  if (flowReachedUtmost) {
    flowReachedUtmost = false;
    musicResumeOnCover = false;
    musicDesired = false;
    musicRequestToken++;
    const a = $('bgAudio');
    if (musicFadeTimer) {
      clearInterval(musicFadeTimer);
      musicFadeTimer = null;
    }
    stopNativeMusic();
    if (!USE_NATIVE_MAC_AUDIO) {
      a.pause();
      a.volume = cfg.musicVolume;
    }
    musicPlaying = false;
    setMusicSwitchState(false);
    return;
  }
  const shouldResume = musicResumeOnCover || cfg.autoPlayMusic;
  musicResumeOnCover = false;
  if (!shouldResume || !cfg.musicUrl) return;
  const a = $('bgAudio');
  if (musicFadeTimer) {
    clearInterval(musicFadeTimer);
    musicFadeTimer = null;
    if (USE_NATIVE_MAC_AUDIO && nativeMusicLoaded) {
      sendNativeAudio('music', 'volume', { volume: cfg.musicVolume });
      musicDesired = true;
      musicPlaying = true;
      setMusicSwitchState(true);
      return;
    }
    if (!USE_NATIVE_MAC_AUDIO) {
      a.volume = cfg.musicVolume;
      if (!a.paused) {
        musicDesired = true;
        musicPlaying = true;
        setMusicSwitchState(true);
        return;
      }
    } else {
      musicPlaying = false;
    }
  }
  if (!musicPlaying) resolveAndPlayMusic();
}

function setMusicSwitchState(on) {
  const btn = $('btnMusic');
  btn.classList.toggle('active', !!on);
  const label = btn.querySelector('i');
  if (label) label.textContent = on ? 'ON' : 'OFF';
}

function toggleMusic() {
  if (flowTransitioning || !isMainCover()) return;
  if (musicFadeTimer) {
    clearInterval(musicFadeTimer);
    musicFadeTimer = null;
    musicDesired = true;
    if (USE_NATIVE_MAC_AUDIO) sendNativeAudio('music', 'volume', { volume: cfg.musicVolume });
    else $('bgAudio').volume = cfg.musicVolume;
    setMusicSwitchState(true);
    return;
  }
  if (musicDesired || musicPlaying) {
    musicResumeOnCover = false;
    if (musicPlaying) fadeOutMusic();
    else stopMusicImmediately();
  } else {
    if (!cfg.musicUrl) {
      resolveAndPlayMusic();
      return;
    }
    musicDesired = true;
    setMusicSwitchState(true);
    resolveAndPlayMusic();
  }
}

// 與滑鼠使用相同的淡出與恢復流程。
function toggleMusicPlayPause() {
  toggleMusic();
}

// ---------- 閱讀流程 ----------
function setFlowVisible(visible) {
  if (!visible) hideFlowFooterImmediately();
  $('flowScreen').classList.toggle('hidden', !visible);
  $('bgImage').classList.toggle('hidden', visible);
  document.querySelector('.overlay-top').classList.toggle('hidden', visible);
  document.querySelector('.overlay-bottom').classList.toggle('hidden', visible);
}

function updateFlowDisplayScale() {
  const screen = $('flowScreen');
  const viewportWidth = Math.max(1, Number(window.innerWidth) || FLOW_LAYOUT_WIDTH);
  const viewportHeight = Math.max(1, Number(window.innerHeight) || FLOW_LAYOUT_HEIGHT);
  const appChromeScale = Math.min(viewportWidth / COVER_LAYOUT_WIDTH, viewportHeight / COVER_LAYOUT_HEIGHT);
  const toolbarScale = Math.max(MAIN_TOOLBAR_SCALE_MIN, Math.min(
    MAIN_TOOLBAR_SCALE_MAX,
    appChromeScale
  ));
  const settingsScale = Math.max(0.72, Math.min(1, appChromeScale));
  document.documentElement.style.setProperty('--toolbar-display-scale', toolbarScale.toFixed(6));
  document.documentElement.style.setProperty('--settings-display-scale', settingsScale.toFixed(6));
  if (!screen) return 1;
  const scale = Math.max(0.01, Math.min(
    viewportWidth / FLOW_LAYOUT_WIDTH,
    viewportHeight / FLOW_LAYOUT_HEIGHT
  ));
  screen.style.setProperty('--flow-display-scale', scale.toFixed(6));
  screen.style.setProperty('--flow-control-min-size', `${(FLOW_MIN_CONTROL_SIZE / scale).toFixed(3)}px`);
  screen.style.setProperty('--flow-icon-min-size', `${(FLOW_MIN_ICON_SIZE / scale).toFixed(3)}px`);
  return scale;
}

function isReadingFlowStep(step = flowStep) {
  return step === 'scripture' || step === 'utmost';
}

function hideFlowFooterImmediately() {
  const screen = $('flowScreen');
  const footer = document.querySelector('.flow-footer');
  if (
    footer &&
    footer.contains(document.activeElement) &&
    document.activeElement &&
    typeof document.activeElement.blur === 'function'
  ) document.activeElement.blur();
  if (flowFooterHideTimer) clearTimeout(flowFooterHideTimer);
  flowFooterHideTimer = null;
  flowFooterHovered = false;
  if (screen) screen.classList.remove('footer-visible');
  if (footer) footer.classList.remove('footer-visible');
}

function revealFlowFooter() {
  if (flowFooterHideTimer) clearTimeout(flowFooterHideTimer);
  flowFooterHideTimer = null;
  const screen = $('flowScreen');
  if (
    !isReadingFlowStep() ||
    !screen ||
    screen.classList.contains('hidden') ||
    screen.dataset.step !== flowStep
  ) return;
  screen.classList.add('footer-visible');
}

function revealFlowFooterBrieflyAfterPageRender() {
  const screen = $('flowScreen');
  if (
    flowLoading ||
    !isReadingFlowStep() ||
    !screen ||
    screen.classList.contains('hidden') ||
    screen.dataset.step !== flowStep
  ) return;
  revealFlowFooter();
  scheduleFlowFooterHide();
}

function scheduleFlowFooterHide() {
  if (flowFooterHideTimer) clearTimeout(flowFooterHideTimer);
  flowFooterHideTimer = null;
  if (flowFooterHovered) return;
  const scheduledStep = flowStep;
  const screen = $('flowScreen');
  const footer = document.querySelector('.flow-footer');
  if (
    !isReadingFlowStep(scheduledStep) ||
    !screen ||
    screen.classList.contains('hidden') ||
    screen.dataset.step !== scheduledStep
  ) {
    hideFlowFooterImmediately();
    return;
  }
  flowFooterHideTimer = setTimeout(() => {
    flowFooterHideTimer = null;
    if (
      flowStep === scheduledStep &&
      screen.dataset.step === scheduledStep &&
      !screen.classList.contains('hidden')
    ) {
      if (!flowFooterHovered) hideFlowFooterImmediately();
    }
  }, 1000);
}

function flowFooterHotzoneHeight(surfaceHeight = window.innerHeight) {
  const height = Math.max(1, Number(surfaceHeight) || 1);
  return Math.max(
    FLOW_FOOTER_HOTZONE_MIN,
    Math.min(FLOW_FOOTER_HOTZONE_MAX, height * FLOW_FOOTER_HOTZONE_RATIO)
  );
}

function shouldRevealFlowFooterFromPointer(event) {
  const surface = $('flowScreen');
  if (!surface) return false;
  const rect = typeof surface.getBoundingClientRect === 'function'
    ? surface.getBoundingClientRect()
    : null;
  const surfaceTop = rect ? rect.top : 0;
  const surfaceBottom = rect
    ? rect.bottom
    : Math.max(1, Number((event && event.height) || window.innerHeight) || 1);
  const surfaceHeight = rect ? rect.height : surfaceBottom - surfaceTop;
  const pointerY = pointerCoordinate(event && (event.clientY ?? event.y), surfaceTop - 1);
  return pointerY >= surfaceBottom - flowFooterHotzoneHeight(surfaceHeight) &&
    pointerY <= surfaceBottom + 1;
}

function setupFlowFooterReveal() {
  const screen = $('flowScreen');
  const footer = document.querySelector('.flow-footer');
  hideFlowFooterImmediately();

  if (screen) {
    screen.addEventListener('pointermove', (event) => {
      if (shouldRevealFlowFooterFromPointer(event)) revealFlowFooter();
      scheduleFlowFooterHide();
    });
    screen.addEventListener('pointerleave', () => { flowFooterHovered = false; scheduleFlowFooterHide(); });
  }
  if (!footer) return;
  footer.addEventListener('pointerenter', () => {
    flowFooterHovered = true;
    revealFlowFooter();
  });
  footer.addEventListener('pointerleave', () => {
    flowFooterHovered = false;
    scheduleFlowFooterHide();
  });
  footer.addEventListener('focusin', () => { revealFlowFooter(); scheduleFlowFooterHide(); });
  footer.addEventListener('pointerup', scheduleFlowFooterHide);
  footer.addEventListener('focusout', (event) => {
    if (event.relatedTarget && footer.contains(event.relatedTarget)) return;
    scheduleFlowFooterHide();
  });

  const hoverQuery = typeof window.matchMedia === 'function'
    ? window.matchMedia('(hover: none)')
    : null;
  if (hoverQuery && typeof hoverQuery.addEventListener === 'function') {
    hoverQuery.addEventListener('change', () => {
      hideFlowFooterImmediately();
    });
  }
}

function nextPaint() {
  return new Promise((resolve) => {
    let settled = false;
    let fallbackTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      resolve();
    };
    requestAnimationFrame(finish);
    fallbackTimer = setTimeout(finish, 50);
  });
}

const UTMOST_MIN_REGULAR_SCALE = 0.48;

function textPage(text) {
  return { type: 'text', text: String(text || '') };
}

function parseScriptureVerses(text, ref = currentRefPayload()) {
  const lines = String(text || '')
    .replace(/\r/g, '')
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const startChapter = Math.max(1, Number(ref.startCh) || 1);
  const endChapter = Math.max(startChapter, Number(ref.endCh) || startChapter);
  const book = Array.isArray(window.BIBLE) ? window.BIBLE.find((item) => item.n === ref.book) : null;
  const expected = [];
  if (book && Array.isArray(book.v)) {
    for (let expectedChapter = startChapter; expectedChapter <= endChapter; expectedChapter++) {
      const firstVerse = expectedChapter === startChapter ? Math.max(1, Number(ref.startV) || 1) : 1;
      const chapterLast = Number(book.v[expectedChapter - 1]) || 0;
      const lastVerse = expectedChapter === endChapter
        ? Math.min(chapterLast, Math.max(1, Number(ref.endV) || chapterLast))
        : chapterLast;
      for (let expectedVerse = firstVerse; expectedVerse <= lastVerse; expectedVerse++) {
        expected.push({ chapter: expectedChapter, number: expectedVerse });
      }
    }
  }
  const verses = [];
  let chapter = startChapter;
  let previousNumber = null;
  let expectedIndex = 0;
  let current = null;

  const normalizeChapterStartLine = (line) => {
    const expectedNext = expected[expectedIndex];
    if (!expectedNext || expectedNext.number !== 1 || expectedNext.chapter <= chapter) return line;

    const combinedChapterVerse = String(line || '').match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (combinedChapterVerse
      && Number(combinedChapterVerse[1]) === expectedNext.chapter
      && Number(combinedChapterVerse[2]) === expectedNext.number) {
      return `${combinedChapterVerse[2]} ${combinedChapterVerse[3]}`;
    }

    const chapterWithVerseText = String(line || '').match(/^(\d+)\s+(.+)$/);
    if (chapterWithVerseText && Number(chapterWithVerseText[1]) === expectedNext.chapter) {
      return `${expectedNext.number} ${chapterWithVerseText[2]}`;
    }

    const compactChapterWithVerseText = String(line || '').match(/^(\d+)([^\d\s].+)$/);
    if (compactChapterWithVerseText && Number(compactChapterWithVerseText[1]) === expectedNext.chapter) {
      return `${expectedNext.number} ${compactChapterWithVerseText[2].trim()}`;
    }

    return line;
  };

  const pushCurrent = () => {
    if (!current || !current.text) return;
    current.text = current.text.trim();
    current.key = `${current.chapter}:${current.number}:${verses.length}`;
    verses.push(current);
  };

  lines.forEach((originalLine) => {
    let line = originalLine;
    const combinedStart = !current && !verses.length && line.match(/^(\d+)\s+(\d+)\s+(.+)$/);
    const startVerse = Math.max(1, Number(ref.startV) || 1);
    if (combinedStart && Number(combinedStart[1]) === startChapter && Number(combinedStart[2]) === startVerse && startChapter !== startVerse) {
      line = `${combinedStart[2]} ${combinedStart[3]}`;
    }
    line = normalizeChapterStartLine(line);
    const match = line.match(/^(\d+)\s*[.)、]?\s*(.+)$/);
    if (!match) {
      if (current) current.text += ` ${line}`;
      return;
    }

    pushCurrent();
    let number = Number(match[1]);
    const parsingFirstVerse = verses.length === 0;
    if (parsingFirstVerse && startVerse === 1 && startChapter !== 1 && number === startChapter) number = 1;
    let expectedLocation = null;
    for (let index = expectedIndex; index < expected.length; index++) {
      if (expected[index].number !== number) continue;
      expectedLocation = expected[index];
      expectedIndex = index + 1;
      break;
    }
    const fallbackReset = !expectedLocation && previousNumber !== null && number === 1 && previousNumber > 1 && chapter < endChapter;
    const nextChapter = expectedLocation ? expectedLocation.chapter : (fallbackReset ? chapter + 1 : chapter);
    const chapterReset = nextChapter !== chapter;
    chapter = nextChapter;
    if (chapterReset && verses.length) {
      const previousVerse = verses[verses.length - 1];
      previousVerse.text = previousVerse.text.replace(new RegExp(`\\s+${chapter}\\s*$`), '').trimEnd();
    }
    current = {
      chapter,
      number,
      text: match[2].trim(),
      continuation: false,
      startsChapter: chapterReset
    };
    previousNumber = number;
  });
  pushCurrent();

  if (!verses.length && lines.length) {
    verses.push({
      chapter: startChapter,
      number: '',
      text: lines.join(' '),
      continuation: false,
      startsChapter: false,
      key: `${startChapter}:fallback:0`
    });
  }
  return verses;
}

function createScripturePageElement(page) {
  const root = document.createElement('section');
  root.className = 'scripture-page';
  let renderedChapter = null;
  let renderedReader = null;

  (page.verses || []).forEach((verse, verseIndex) => {
    if (verse.readerIndex && (verseIndex === 0 || verse.readerIndex !== renderedReader)) {
      const continuesReader = verseIndex === 0 && (!verse.startsReaderSegment || verse.continuation);
      const reader = document.createElement('div');
      reader.className = `scripture-reader${continuesReader ? ' is-continuation' : ''}`;
      reader.textContent = `${verse.segmentLabel}${continuesReader ? '（續）' : ''}`;
      root.appendChild(reader);
    }
    renderedReader = verse.readerIndex || renderedReader;

    if (verse.startsChapter && verse.chapter !== renderedChapter) {
      const chapter = document.createElement('div');
      chapter.className = 'scripture-chapter';
      chapter.textContent = `第 ${verse.chapter} 章`;
      root.appendChild(chapter);
      renderedChapter = verse.chapter;
    }

    const row = document.createElement('article');
    row.className = 'scripture-verse';

    const number = document.createElement('div');
    number.className = 'scripture-verse-number';
    number.textContent = String(verse.number || '—');

    const verseText = document.createElement('div');
    verseText.className = 'scripture-verse-text';
    if (verse.continuation) {
      const continuation = document.createElement('span');
      continuation.className = 'scripture-continuation';
      continuation.textContent = '續';
      verseText.appendChild(continuation);
      verseText.appendChild(document.createTextNode(verse.text || ''));
    } else {
      verseText.textContent = verse.text || '';
    }
    row.append(number, verseText);
    root.appendChild(row);
  });
  return root;
}

function splitUtmostVerseCitation(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  let separatorIndex = -1;
  for (const separator of ['—', '–', '―', '－']) {
    separatorIndex = Math.max(separatorIndex, text.lastIndexOf(separator));
  }
  const spacedHyphenIndex = text.lastIndexOf(' - ');
  if (spacedHyphenIndex >= 0) separatorIndex = Math.max(separatorIndex, spacedHyphenIndex + 1);
  if (separatorIndex < 0) return { text, quote: text, citation: '' };
  return {
    text,
    quote: text.slice(0, separatorIndex).trim(),
    citation: text.slice(separatorIndex).trim()
  };
}

function createUtmostPage(data) {
  const paragraphs = String(data.body || '')
    .replace(/\r/g, '')
    .split(/\n+/)
    .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return {
    type: 'utmost',
    ...(data.label ? { label: data.label } : {}),
    date: String(data.date || systemDateChinese()).trim(),
    title: String(data.title || '竭誠獻上').trim(),
    verse: splitUtmostVerseCitation(data.verse),
    paragraphs: paragraphs.length ? paragraphs : ['今天暫時沒有正文內容。']
  };
}

// Measure inside the 405 × 720 projection frame. Keep paragraphs together
// where possible, carrying the reader's paragraph number across page breaks.
function buildMaterialPages(data) {
  if (!data.entries) {
    const page = createUtmostPage(data);
    if (data.ok && data.body && (!data.label || plainBookTitle(data.label) === '竭誠獻上')) {
      const readers = window.AssignmentShared.utmostReadingSegments(data.body).filter(reader => reader.active);
      if (readers.length > 1) page.hasHandoffs = true;
      page.stops = readers
        .filter(reader => reader.ending)
        .map((reader, index) => ({ nextSlot: index + 1, paragraph: reader.endParagraph, end: reader.stopOffset,
          start: reader.stopOffset - reader.ending.length }));
    }
    return [page];
  }
  const pages = [];
  const readers = data.entries[0]?.id ? window.AssignmentShared.manualParagraphSegments(
    data.entries.flatMap(entry => entry.sections.map(section => section.text)).join('\n\n')
  ) : [];
  let number = 0;
  for (const entry of data.entries) {
    const start = pages.length;
    for (const section of entry.sections) {
      const makePage = () => ({
        type: 'utmost', label: data.label, title: entry.title,
        verse: splitUtmostVerseCitation(pages.length === start ? entry.verse : ''),
        manual: !!entry.id, unit: entry.id || [data.date || systemDateChinese(), entry.author].filter(Boolean).join(' · '),
        section: section.name, paragraphs: [], numbers: [], formats: []
      });
      let page = makePage();
      const finish = () => {
        pages.push(page);
        page = makePage();
      };
      let format;
      const fits = text => {
        renderFlowPageContent({ ...page, paragraphs: [...page.paragraphs, text], numbers: [...page.numbers, number],
          formats: [...page.formats, format] });
        return !flowContentOverflows();
      };
      const paragraphs = section.text.split(/\n\s*\n+/).filter(Boolean);
      const formats = paragraphs.map((paragraph, i) => ({
        reader: readers.find(r => number + i + 1 >= r.startParagraph && number + i + 1 <= r.endParagraph),
        scripture: section.scripture?.[i] || [], offset: 0, stanza: paragraph.includes('\n')
      }));
      for (const [i, paragraph] of paragraphs.entries()) {
        number++;
        format = formats[i];
        // Prefer turning the page at a handoff. Longer readings can still
        // span pages with the same reader's continuation marker.
        if (page.paragraphs.length && number === format.reader?.startParagraph && format.reader.count > 1) {
          const group = paragraphs.slice(i, i + format.reader.count);
          renderFlowPageContent({ ...page, paragraphs: [...page.paragraphs, ...group],
            numbers: [...page.numbers, ...group.map((_, j) => number + j)],
            formats: [...page.formats, ...formats.slice(i, i + group.length)] });
          if (flowContentOverflows()) finish();
        }
        if (page.paragraphs.length && !fits(paragraph)) finish();
        let rest = paragraph;
        while (!fits(rest)) {
          if (!fits(Array.from(rest)[0])) throw new Error('標題或經文過長，請縮短手冊欄位。');
          const prefix = largestFittingVersePrefix({}, rest, false, verses => fits(verses[0].text));
          const cut = Math.max(...['。', '！', '？', '；', '，'].map(c => prefix.lastIndexOf(c))) + 1;
          const length = cut > prefix.length * 0.6 ? cut : prefix.length;
          page.paragraphs.push(rest.slice(0, length));
          page.numbers.push(number);
          page.formats.push(format);
          format = { ...format, offset: format.offset + length };
          finish();
          rest = rest.slice(length);
          if (!rest) break;
        }
        if (rest) {
          page.paragraphs.push(rest);
          page.numbers.push(number);
          page.formats.push(format);
        }
      }
      if (page.paragraphs.length) pages.push(page);
    }
    // Keep a short reflection question and its prayer in view together.
    const [reflection, prayer] = pages.slice(-2);
    if (pages.length - start >= 2 && reflection.section === '反思' && prayer.section === '禱告') {
      const combined = {
        ...reflection, prayerAt: reflection.paragraphs.length,
        paragraphs: [...reflection.paragraphs, ...prayer.paragraphs],
        numbers: [...reflection.numbers, ...prayer.numbers], formats: [...reflection.formats, ...prayer.formats]
      };
      renderFlowPageContent(combined);
      if (!flowContentOverflows()) pages.splice(-2, 2, combined);
    }
  }
  // Always measure with every marker present, so splitting a reading later still fits.
  return pages.map((page, i) => ({ ...page, readers, progress: (i + 1) + ' / ' + pages.length }));
}

// Project long daily readings at the same size as short ones. Keep the original
// paragraph numbers, including when a handoff falls inside a single paragraph.
function paginateDevotional(source) {
  const pages = [];
  const stops = source.stops || [];
  const newPage = () => ({ ...source, verse: pages.length ? '' : source.verse,
    paragraphs: [], numbers: [], stops: [], progress: '1 / 1', readerMarkers: [] });
  let page = newPage();
  const finish = () => { pages.push(page); page = newPage(); };
  const fits = text => {
    renderFlowPageContent({ ...page, paragraphs: [...page.paragraphs, text] });
    return !flowContentOverflows();
  };
  for (const [i, paragraph] of source.paragraphs.entries()) {
    const number = i + 1;
    const cues = stops.filter(stop => stop.paragraph === number);
    if (page.paragraphs.length && !fits(paragraph)) finish();
    let offset = 0;
    while (offset < paragraph.length) {
      const rest = paragraph.slice(offset);
      let length = rest.length;
      if (!fits(rest)) {
        if (!fits(Array.from(rest)[0])) {
          // A very long verse may need its own page before the body.
          if (page.verse?.text && !page.paragraphs.length && fits('')) { finish(); continue; }
          return [source];
        }
        const prefix = largestFittingVersePrefix({}, rest, false, verses => fits(verses[0].text));
        const cut = Math.max(...['。', '！', '？', '；', '，'].map(c => prefix.lastIndexOf(c))) + 1;
        length = cut > prefix.length * .6 ? cut : prefix.length;
        const cue = cues.find(stop => stop.start < offset + length && stop.end > offset + length);
        if (cue && cue.start > offset) length = cue.start - offset;
      }
      if (offset) page.continued = true;
      page.paragraphs.push(rest.slice(0, length));
      page.numbers.push(number);
      for (const cue of cues) {
        if (cue.end <= offset || cue.end > offset + length) continue;
        page.stops.push({ ...cue, paragraph: page.paragraphs.length,
          start: Math.max(0, cue.start - offset), end: cue.end - offset });
      }
      offset += length;
      if (offset < paragraph.length) finish();
    }
  }
  if (page.paragraphs.length) finish();
  let readerIndex = 1;
  pages.forEach((part, i) => {
    part.progress = `${i + 1} / ${pages.length}`;
    if (!source.hasHandoffs) return;
    part.readerMarkers.push({ readerIndex });
    for (const cue of part.stops) {
      readerIndex = cue.nextSlot + 1;
      if (cue.paragraph < part.paragraphs.length || part.paragraphs.at(-1).slice(cue.end).trim()) {
        part.readerMarkers.push({ readerIndex });
      }
    }
  });
  return pages;
}

function createUtmostPageElement(page) {
  // Change only the visible cues. Keep the original pagination and offsets so
  // assigning, splitting and undoing during a reading never moves the text to another page.
  const joins = readingPlan && readingPlan.date === appDateKey() ? readingPlan.joins : [];
  const runs = page.manual && page.readers && joins.some(Boolean)
    ? window.AssignmentShared.readingRuns(page.readers, joins) : null;
  const sheet = document.createElement('article');
  sheet.className = page.section ? 'utmost-sheet material-sheet' : 'utmost-sheet';
  if (page.hasHandoffs && !page.section) sheet.classList.add('devotional-sheet');
  if (page.manual) sheet.classList.add('manual-sheet');
  const regularScale = Number.isFinite(page.regularScale) ? Math.max(UTMOST_MIN_REGULAR_SCALE, Math.min(1, page.regularScale)) : 1;
  const extremeScale = Number.isFinite(page.extremeScale) ? Math.max(0.0001, Math.min(1, page.extremeScale)) : 1;
  sheet.style.setProperty('--utmost-scale', String(regularScale));
  if (extremeScale < 1) {
    sheet.classList.add('is-extreme');
    sheet.style.transform = `scale(${extremeScale})`;
  }

  const heading = document.createElement('header');
  heading.className = 'utmost-heading';
  const kicker = document.createElement('div');
  kicker.className = 'utmost-kicker';
  const book = plainBookTitle(page.label) || '竭誠獻上';
  kicker.textContent = [`《${book}》`, page.unit || page.date].filter(Boolean).join(' · ');
  if (page.section || page.progress) {
    const progress = document.createElement('span');
    progress.className = 'material-progress';
    progress.textContent = page.progress || '';
    kicker.appendChild(progress);
  }
  const title = document.createElement('h2');
  title.className = 'utmost-title';
  title.textContent = page.title && plainBookTitle(page.title) !== book ? page.title : '';
  title.hidden = !title.textContent;
  heading.append(kicker, title);
  sheet.appendChild(heading);

  const verseCard = document.createElement('section');
  verseCard.className = 'utmost-verse-card';
  const verseLabel = document.createElement('div');
  verseLabel.className = 'utmost-section-label';
  verseLabel.textContent = page.manual ? '經文' : '今日經文';
  const verseText = document.createElement('div');
  verseText.className = 'utmost-verse-text';
  const verse = page.verse && typeof page.verse === 'object'
    ? page.verse : splitUtmostVerseCitation(page.verse);
  const quote = document.createElement('span');
  quote.className = 'utmost-verse-quote';
  const citationIndex = verse.citation ? String(verse.text || '').lastIndexOf(verse.citation) : -1;
  const citationGap = citationIndex >= 0
    ? String(verse.text || '').slice(String(verse.quote || '').length, citationIndex)
    : '';
  quote.textContent = (verse.quote || (verse.citation ? '' : '—')) + citationGap;
  if (page.manual && !verse.citation) {
    quote.replaceChildren();
    for (const ref of verse.text.split(/(?<=、)/)) {
      const span = document.createElement('span');
      span.className = 'material-reference';
      span.textContent = ref;
      quote.appendChild(span);
    }
  }
  verseText.appendChild(quote);
  if (verse.citation) {
    const citation = document.createElement('cite');
    citation.className = 'utmost-verse-citation';
    citation.textContent = verse.citation;
    verseText.appendChild(citation);
  }
  verseCard.append(verseLabel, verseText);
  if (verse.text) sheet.appendChild(verseCard);
  function sectionHeading(name) {
    const sectionTitle = document.createElement('h3');
    sectionTitle.className = 'material-section';
    sectionTitle.textContent = name;
    return sectionTitle;
  }
  if (page.section && !page.manual) sheet.appendChild(sectionHeading(page.section));

  const body = document.createElement('section');
  body.className = 'utmost-body';
  (page.paragraphs || []).forEach((paragraph, index) => {
    const p = document.createElement('p');
    p.className = 'utmost-paragraph';
    if (page.continued && !index) p.classList.add('is-continuation');
    if (index === page.prayerAt) body.appendChild(sectionHeading('禱告'));
    if (page.numbers) p.dataset.number = page.numbers[index];
    const format = page.formats?.[index];
    if (page.manual && format) {
      const reader = runs ? runs.find(run => page.numbers[index] >= run.startParagraph && page.numbers[index] <= run.endParagraph)
        : format.reader;
      if (reader) {
        const number = page.numbers[index];
        const continued = format.offset > 0 || (index === 0 && number !== reader.startParagraph);
        p.dataset.paragraph = `第 ${number} 段${continued ? '（續）' : ''}`;
        if (continued) p.classList.add('continued-reading');
        if (number === reader.startParagraph && !format.offset) p.classList.add('reading-start');
      }
      if (format.offset) p.classList.add('is-continuation');
      if (format.stanza) p.classList.add('manual-stanza');
      let cursor = 0;
      for (const [start, end] of format.scripture) {
        const from = Math.max(0, start - format.offset);
        const to = Math.min(paragraph.length, end - format.offset);
        if (from >= to) continue;
        p.append(paragraph.slice(cursor, from));
        const scripture = document.createElement('span');
        scripture.className = 'manual-scripture';
        const passage = paragraph.slice(from, to);
        const source = passage.match(/—[^—。！？「」]{1,24}\d$/);
        if (source) {
          const cite = document.createElement('cite');
          cite.textContent = source[0];
          scripture.append(passage.slice(0, source.index), cite);
        } else scripture.textContent = passage;
        p.appendChild(scripture);
        cursor = to;
      }
      p.append(paragraph.slice(cursor));
    } else if (page.stops?.length) {
      let cursor = 0;
      for (const stop of page.stops) {
        if (stop.paragraph !== index + 1 || joins[stop.nextSlot]) continue;
        const cue = document.createElement('span');
        cue.className = 'utmost-stop';
        cue.textContent = paragraph.slice(stop.start, stop.end);
        p.append(paragraph.slice(cursor, stop.start), cue);
        cursor = stop.end;
      }
      p.append(paragraph.slice(cursor));
    } else p.textContent = paragraph;
    body.appendChild(p);
  });
  sheet.appendChild(body);
  return sheet;
}

function renderFlowPageContent(page) {
  const content = $('flowContent');
  content.replaceChildren();
  content.removeAttribute('data-fit-mode');
  const normalizedPage = page && typeof page === 'object' ? page : textPage(page);
  if (normalizedPage.type === 'scripture') content.appendChild(createScripturePageElement(normalizedPage));
  else if (normalizedPage.type === 'utmost') content.appendChild(createUtmostPageElement(normalizedPage));
  else content.textContent = normalizedPage.text || '';
}

function flowContentOverflows() {
  const content = $('flowContent');
  return content.scrollHeight > content.clientHeight + 2 || content.scrollWidth > content.clientWidth + 2;
}

function scripturePageFits(verses, pageContext = null) {
  $('flowScreen').style.setProperty('--flow-font-scale', '1');
  renderFlowPageContent({ type: 'scripture', ...(pageContext || {}), verses });
  return !flowContentOverflows();
}

function scriptureSentenceTokens(text) {
  return String(text || '').match(/[^。！？!?；;，,：:\n]+(?:[。！？!?；;，,：:]+|$)|\n+/g) || [String(text || '')];
}

function largestFittingVersePrefix(verse, text, continuation, fits = scripturePageFits, pageContext = null) {
  const chars = Array.from(text);
  let low = 1;
  let high = chars.length;
  let best = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = chars.slice(0, mid).join('').trim();
    const candidateFits = candidate && fits(
      [{ ...verse, text: candidate, continuation, startsChapter: verse.startsChapter && !continuation }],
      pageContext
    );
    if (candidateFits) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return chars.slice(0, Math.max(best, 1)).join('');
}

function splitOversizedScriptureVerse(verse, fits = scripturePageFits, pageContext = null) {
  if (fits([verse], pageContext)) return [verse];
  const parts = [];
  let remaining = String(verse.text || '').trim();
  let continuation = Boolean(verse.continuation);

  while (remaining) {
    if (fits(
      [{ ...verse, text: remaining, continuation, startsChapter: verse.startsChapter && parts.length === 0 }],
      pageContext
    )) {
      parts.push({ ...verse, text: remaining, continuation, startsChapter: verse.startsChapter && parts.length === 0 });
      break;
    }

    let rawPrefix = '';
    for (const token of scriptureSentenceTokens(remaining)) {
      const candidateRaw = rawPrefix + token;
      const candidate = candidateRaw.trim();
      if (!candidate || fits(
        [{ ...verse, text: candidate, continuation, startsChapter: verse.startsChapter && parts.length === 0 }],
        pageContext
      )) {
        rawPrefix = candidateRaw;
      } else {
        break;
      }
    }
    if (!rawPrefix.trim()) rawPrefix = largestFittingVersePrefix(verse, remaining, continuation, fits, pageContext);

    const chunk = rawPrefix;
    parts.push({
      ...verse,
      text: chunk,
      continuation,
      startsChapter: verse.startsChapter && parts.length === 0
    });
    remaining = remaining.slice(rawPrefix.length);
    continuation = true;
  }
  return parts;
}

function logicalVerseCount(verses) {
  return new Set(verses.map((verse) => verse.key)).size;
}

function buildScripturePagesByFit(verses, fits = scripturePageFits, segments = []) {
  const sourceVerses = Array.isArray(verses) ? verses : [];
  const sourceSegments = Array.isArray(segments) ? segments.filter((segment) => (
    segment && segment.start && segment.end && segment.label
  )) : [];
  const compareLocation = (verse, location) => {
    const chapterDifference = Number(verse.chapter) - Number(location.chapter);
    return chapterDifference || (Number(verse.number) - Number(location.verse));
  };
  const segmentGroups = sourceSegments.map((segment) => sourceVerses.filter((verse) => (
    compareLocation(verse, segment.start) >= 0 && compareLocation(verse, segment.end) <= 0
  )));
  const assignedKeys = segmentGroups.flat().map((verse) => verse.key);
  const segmentationIsComplete = sourceSegments.length > 0 &&
    segmentGroups.every((group) => group.length > 0) &&
    assignedKeys.length === sourceVerses.length &&
    new Set(assignedKeys).size === new Set(sourceVerses.map((verse) => verse.key)).size;
  const readerCount = segmentationIsComplete ? sourceSegments.length : 0;
  const annotatedVerses = segmentationIsComplete
    ? sourceVerses.map((verse) => {
        const segmentIndex = sourceSegments.findIndex((segment) => (
          compareLocation(verse, segment.start) >= 0 && compareLocation(verse, segment.end) <= 0
        ));
        const segment = sourceSegments[segmentIndex];
        return {
          ...verse,
          readerIndex: segmentIndex + 1,
          readerCount,
          segmentLabel: segment.label,
          startsReaderSegment: compareLocation(verse, segment.start) === 0
        };
      })
    : sourceVerses;
  const expanded = annotatedVerses.flatMap((verse) => splitOversizedScriptureVerse(verse, fits));
  const pages = [];
  let current = [];

  expanded.forEach((verse) => {
    const candidate = [...current, verse];
    if (!current.length || fits(candidate)) {
      current = candidate;
      return;
    }
    pages.push({ type: 'scripture', verses: current });
    current = [verse];
  });
  if (current.length) pages.push({ type: 'scripture', verses: current });

  pages.forEach((page) => {
    const markers = [];
    let previousReader = null;
    (page.verses || []).forEach((verse, verseIndex) => {
      if (!verse.readerIndex || (verseIndex > 0 && verse.readerIndex === previousReader)) {
        previousReader = verse.readerIndex || previousReader;
        return;
      }
      const continuation = verseIndex === 0 && (!verse.startsReaderSegment || verse.continuation);
      markers.push({
        readerIndex: verse.readerIndex,
        verseKey: verse.key,
        continuation,
        label: `${verse.segmentLabel}${continuation ? '（續）' : ''}`
      });
      previousReader = verse.readerIndex;
    });
    page.readerCount = readerCount;
    page.readerMarkers = markers;
    page.readerLabel = markers[0] ? markers[0].label : '';
  });
  return pages.length ? pages : [{ type: 'scripture', verses: [] }];
}

function currentScriptureSegments(ref = currentRefPayload()) {
  try {
    const shared = window.AssignmentShared;
    return shared && typeof shared.scriptureSegments === 'function'
      ? shared.scriptureSegments(ref, window.BIBLE)
      : [];
  } catch {
    return [];
  }
}

function handleReadingPointerActivity(detail) {
  const surface = $('flowScreen');
  if (
    !isReadingFlowStep() ||
    !surface ||
    surface.classList.contains('hidden') ||
    surface.dataset.step !== flowStep
  ) return false;
  if (!shouldRevealFlowFooterFromPointer(detail)) return false;
  revealFlowFooter();
  scheduleFlowFooterHide();
  return true;
}

function handleWindowPointerActivity(detail) {
  if (handleReadingPointerActivity(detail)) return true;
  if (!isMainCover()) return false;
  if (!shouldRevealCoverToolbarFromPointer(detail)) return false;
  showToolbar();
  return true;
}

function setFlowButtonLabel(buttonId, label) {
  const button = $(buttonId);
  if (!button) return;
  const text = String(label || '');
  const labelElement = typeof button.querySelector === 'function'
    ? button.querySelector('.flow-btn-label')
    : null;
  if (labelElement) labelElement.textContent = text;
  else button.textContent = text;
  if (typeof button.setAttribute === 'function') {
    button.setAttribute('aria-label', text);
    button.setAttribute('title', text);
  }
}

function updateFlowPageProgress() {
  const info = $('flowPageInfo');
  if (!info) return;
  const total = Math.max(flowPages.length, 1);
  const current = Math.min(Math.max(flowPageIndex + 1, 1), total);
  const percentage = (current / total) * 100;
  info.textContent = `${current} / ${total}`;
  if (info.style && typeof info.style.setProperty === 'function') {
    info.style.setProperty('--flow-page-progress', `${percentage}%`);
  }
  if (typeof info.setAttribute === 'function') {
    const section = flowStep === 'utmost' ? (flowPages[flowPageIndex]?.label || '竭誠獻上') : '經文';
    const page = flowPages[flowPageIndex];
    const reader = flowStep === 'scripture' && page && page.readerLabel ? `，${page.readerLabel}` : '';
    info.setAttribute('aria-label', `${section}${reader}，第 ${current} 頁，共 ${total} 頁`);
  }
}

function renderFlowPage(options) {
  options = options || {};
  const revealFooter = options && options.revealFooter !== false;
  resetUtmostFinishConfirmation();
  const page = flowPages[flowPageIndex] || textPage('');
  flowPageRenderToken++;
  $('flowScreen').style.setProperty('--flow-font-scale', String(flowPageScales[flowPageIndex] || 1));
  renderFlowPageContent(page);
  updateFlowPageProgress();
  sendStage();
  $('flowPrevPage').disabled = flowPageIndex <= 0 && flowStep !== 'scripture' && flowStep !== 'utmost';
  const isLastPage = flowPageIndex >= flowPages.length - 1;
  const isLastStep = flowStep === FLOW_ORDER[FLOW_ORDER.length - 1];
  const nextLabel = isLastPage && isLastStep ? '閱讀完畢' : (isLastPage ? materialLabel() : '下一頁');
  const prevLabel = flowPageIndex > 0 ? '上一頁' : (flowStep === 'utmost' ? '回到經文' : '返回敬拜');
  setFlowButtonLabel('flowPrevPage', prevLabel);
  setFlowButtonLabel('flowNextPage', nextLabel);
  $('flowNextPage').disabled = false;
  if (revealFooter) revealFlowFooterBrieflyAfterPageRender();
}

function setFlowContent({ eyebrow, title, meta, pages, scales, revealFooter, pageIndex = 0 }) {
  $('flowEyebrow').textContent = eyebrow;
  $('flowTitle').textContent = title;
  $('flowMeta').textContent = meta || '';
  flowPages = Array.isArray(pages) && pages.length ? pages : [textPage('')];
  flowPageScales = scales || flowPages.map(() => 1);
  flowPageIndex = Math.min(Math.max(0, pageIndex), flowPages.length - 1);
  setFlowVisible(true);
  renderFlowPage({ revealFooter });
}

async function fitCurrentFlowPageToScreen(
  minScale = UTMOST_MIN_REGULAR_SCALE,
  navigationToken = flowNavigationToken,
  pageRenderToken = flowPageRenderToken
) {
  try {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
  } catch { /* 使用後備字型繼續排版。 */ }
  if (navigationToken !== flowNavigationToken || pageRenderToken !== flowPageRenderToken) return false;
  await nextPaint();
  if (navigationToken !== flowNavigationToken || pageRenderToken !== flowPageRenderToken) return false;
  await nextPaint();
  if (navigationToken !== flowNavigationToken || pageRenderToken !== flowPageRenderToken) return false;

  const content = $('flowContent');
  const page = flowPages[flowPageIndex];
  if (!page || page.type !== 'utmost') return true;
  const sheet = content.querySelector('.utmost-sheet');
  if (!sheet) return true;

  page.regularScale = 1;
  page.extremeScale = 1;
  sheet.style.removeProperty('transform');
  sheet.style.removeProperty('transform-origin');
  sheet.style.removeProperty('--utmost-scale');
  sheet.classList.remove('is-extreme');
  content.removeAttribute('data-fit-mode');

  let scale = 1;
  sheet.style.setProperty('--utmost-scale', String(scale));
  while (scale > minScale && flowContentOverflows()) {
    scale = Math.max(minScale, scale - 0.02);
    sheet.style.setProperty('--utmost-scale', scale.toFixed(2));
  }
  page.regularScale = scale;

  if (flowContentOverflows()) {
    sheet.classList.add('is-extreme');
    const contentStyle = getComputedStyle(content);
    const paddingLeft = Number.parseFloat(contentStyle.paddingLeft) || 0;
    const paddingRight = Number.parseFloat(contentStyle.paddingRight) || 0;
    const paddingTop = Number.parseFloat(contentStyle.paddingTop) || 0;
    const paddingBottom = Number.parseFloat(contentStyle.paddingBottom) || 0;
    const innerWidth = Math.max(1, content.clientWidth - paddingLeft - paddingRight);
    const innerHeight = Math.max(1, content.clientHeight - paddingTop - paddingBottom);
    const sheetWidth = Math.max(1, sheet.scrollWidth);
    const sheetHeight = Math.max(1, sheet.scrollHeight);
    if (flowContentOverflows()) {
      let transformScale = Math.max(0.0001, Math.min(1, innerWidth / sheetWidth, innerHeight / sheetHeight) * 0.995);
      sheet.style.transformOrigin = 'top center';
      for (let attempt = 0; attempt < 4; attempt++) {
        sheet.style.transform = `scale(${transformScale})`;
        const contentRect = content.getBoundingClientRect();
        const sheetRect = sheet.getBoundingClientRect();
        const availableBottom = contentRect.bottom - paddingBottom;
        const availableRight = contentRect.right - paddingRight;
        const availableLeft = contentRect.left + paddingLeft;
        const heightCorrection = sheetRect.bottom > availableBottom + 0.5
          ? Math.max(0.0001, (availableBottom - sheetRect.top) / Math.max(1, sheetRect.height))
          : 1;
        const widthCorrection = sheetRect.right > availableRight + 0.5 || sheetRect.left < availableLeft - 0.5
          ? Math.max(0.0001, innerWidth / Math.max(1, sheetRect.width))
          : 1;
        const correction = Math.min(heightCorrection, widthCorrection);
        if (correction >= 1) break;
        transformScale = Math.max(0.0001, transformScale * correction * 0.995);
      }
      page.extremeScale = transformScale;
      content.dataset.fitMode = 'extreme';
    }
  }
  return navigationToken === flowNavigationToken && pageRenderToken === flowPageRenderToken;
}

async function waitForFlowLayout(navigationToken) {
  try {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
  } catch { /* 使用後備字型繼續排版。 */ }
  if (navigationToken !== flowNavigationToken) return false;
  const screen = $('flowScreen');
  let lastWidth = -1;
  let lastHeight = -1;
  let stableFrames = 0;
  for (let frame = 0; frame < 30; frame++) {
    await nextPaint();
    if (navigationToken !== flowNavigationToken) return false;
    if (!screen || screen.classList.contains('hidden')) {
      if (frame >= 1) break;
      continue;
    }
    const width = screen.clientWidth;
    const height = screen.clientHeight;
    if (Math.abs(width - lastWidth) < 0.5 && Math.abs(height - lastHeight) < 0.5) stableFrames++;
    else stableFrames = 0;
    lastWidth = width;
    lastHeight = height;
    if (frame >= 4 && stableFrames >= 3) break;
  }
  return navigationToken === flowNavigationToken;
}

function scriptureRefKey(ref = currentRefPayload()) {
  return [ref.book, ref.startCh, ref.startV, ref.endCh, ref.endV].join(':');
}

function scriptureIsCurrent() {
  return !cfg.scheduleEnabled || cfg.scriptureDateKey === appDateKey();
}

function invalidateScriptureData() {
  cachedBible = null;
  cachedBibleKey = '';
  scriptureRequest = null;
  scriptureRequestToken++;
  lastDailyRefreshOkDateKey = '';
}

function readingKey(step) {
  const date = appDateKey();
  if (step === 'scripture') return `${date}/${scriptureRefKey()}`;
  const units = cachedUtmost?.entries?.map(entry => entry.id).join(',') || '';
  return `${date}/${cachedUtmost?.label || '竭誠獻上'}/${units}`;
}

function readingContent(data) {
  return JSON.stringify([data.ok, data.title, data.body, data.date, data.verse, data.label, data.entries]);
}

async function ensureScriptureData(forceRefresh = false) {
  if (!scriptureIsCurrent()) {
    return { ok: false, title: `${systemDateMD()} 經文待更新`, body: '尚未取得這一天的讀經進度，請確認排程後更新。' };
  }
  const ref = currentRefPayload();
  const key = readingKey('scripture');
  if (!forceRefresh && cachedBible && cachedBible.ok && cachedBibleKey === key) return cachedBible;
  if (scriptureRequest && scriptureRequest.key === key) return scriptureRequest.promise;

  const requestToken = scriptureRequestToken;
  const promise = (async () => {
    let result;
    try { result = await window.api.biblePassage(ref); }
    catch (e) { result = { ok: false, error: e.message }; }
    if (requestToken !== scriptureRequestToken || key !== readingKey('scripture') || !scriptureIsCurrent()) {
      return ensureScriptureData();
    }
    scriptureRefreshFailed = !result || !result.ok || !!result.stale;
    if (!result?.ok && cachedBible && cachedBible.ok && cachedBibleKey === key) {
      cachedBible = { ...cachedBible, stale: true };
      return cachedBible;
    }
    cachedBible = result?.ok ? result : {
      ok: false,
      title: formatScriptureShort(),
      body: '目前無法抓取經文，請稍後再試。\n\n' + ((result && result.error) || '')
    };
    cachedBibleKey = key;
    return cachedBible;
  })();
  scriptureRequest = { key, promise };
  try { return await promise; }
  finally {
    if (scriptureRequest && scriptureRequest.promise === promise) scriptureRequest = null;
  }
}

function acceptDevotional(result, dateKey) {
  utmostRefreshFailed = !result?.ok || !!result.stale;
  if (!result?.ok && !result?.label && cachedUtmost?.ok && cachedUtmostDateKey === dateKey)
    result = { ...cachedUtmost, stale: true };
  const oldLabel = materialLabel();
  cachedUtmost = result?.ok ? result : {
    ok: false, date: systemDateChinese(), label: result?.label || '靈修教材', plannedKeys: result?.plannedKeys,
    title: '教材暫時無法顯示', verse: '', body: '目前無法抓取教材。\n\n' + (result?.error || '請稍後再試。')
  };
  cachedUtmostDateKey = dateKey;
  const preview = $('materialPreview');
  if (preview) {
    const status = cachedUtmost.ok ? (!cachedUtmost.rest && !cachedUtmost.entries?.[0]?.id && cachedUtmost.title) : result?.error;
    const duplicate = plainBookTitle(cachedUtmost.label) === plainBookTitle(status);
    preview.textContent = [coverMaterial(), !duplicate && status, result?.stale ? '沿用本日內容' : ''].filter(Boolean).join('・');
  }
  applyCover(null);
  if (oldLabel !== materialLabel() || cachedUtmost.rest) {
    if (flowStep === 'scripture' && flowPageIndex === flowPages.length - 1) setFlowButtonLabel('flowNextPage', materialLabel());
  }
  sendStage();
  return cachedUtmost;
}

function cachedRest() {
  return cachedUtmostDateKey === appDateKey() && !!cachedUtmost?.rest;
}

async function receiveDevotional(result) {
  const dateKey = appDateKey();
  if (result.dateKey && result.dateKey !== dateKey) return;
  const data = acceptDevotional(result, dateKey);
  if (flowStep === 'utmost' && !flowTransitioning && !flowLoading && displayedReading.content !== readingContent(data)) {
    await showUtmostFlow(flowNavigationToken, { data, revealFooter: false });
  }
}

async function ensureUtmostData(forceRefresh = false) {
  const dateKey = appDateKey();
  if (!forceRefresh && cachedUtmost && cachedUtmost.ok && cachedUtmostDateKey === dateKey) return cachedUtmost;
  if (utmostRequest && utmostRequest.dateKey === dateKey) return utmostRequest.promise;
  const promise = (async () => {
    let result;
    try { result = await window.api.utmostToday(); }
    catch (e) { result = { ok: false, error: e.message }; }
    if (dateKey !== appDateKey()) return ensureUtmostData();
    if (result?.dateKey && result.dateKey !== dateKey) result = { ok: false, error: '靈修日期已變更，請更新內容' };
    return acceptDevotional(result, dateKey);
  })();
  utmostRequest = { dateKey, promise };
  try { return await promise; }
  finally {
    if (utmostRequest && utmostRequest.promise === promise) utmostRequest = null;
  }
}

async function refreshDailyReadingData(options = {}) {
  const forceRefresh = options && options.forceRefresh === true;
  while (dailyRefreshInFlight) {
    if (!forceRefresh) return dailyRefreshInFlight;
    await dailyRefreshInFlight.catch(() => {});
  }
  dailyRefreshInFlight = (async () => {
    const dateKey = appDateKey();
    applyCover(null);
    let scheduleOk = true;
    if (cfg.scheduleEnabled && cfg.scheduleUrl) {
      try { scheduleOk = await applySchedule(false, forceRefresh); }
      catch { scheduleOk = false; }
    }
    const scriptureKey = readingKey('scripture');
    const currentSchedule = scriptureIsCurrent();
    const results = await Promise.allSettled([
      ensureScriptureData(forceRefresh || scriptureRefreshFailed),
      ensureUtmostData(forceRefresh || utmostRefreshFailed)
    ]);
    if (dateKey !== appDateKey() || scriptureKey !== readingKey('scripture') || currentSchedule !== scriptureIsCurrent()) return false;
    const ok = scheduleOk && !scriptureRefreshFailed && !utmostRefreshFailed &&
      results.every((result) => result.status === 'fulfilled' && result.value && result.value.ok);
    lastDailyRefreshDateKey = dateKey;
    lastDailyRefreshOkDateKey = ok ? dateKey : '';
    if (isReadingFlowStep(flowStep)) {
      const result = results[flowStep === 'scripture' ? 0 : 1];
      const sameReading = displayedReading.key === readingKey(flowStep);
      if (result.status === 'fulfilled' && (!sameReading || displayedReading.content !== readingContent(result.value))) {
        if (flowLoading || flowTransitioning) {
          lastDailyRefreshOkDateKey = '';
          return ok;
        }
        const options = { data: result.value, pageIndex: sameReading ? flowPageIndex : 0, revealFooter: false };
        if (flowStep === 'scripture') await showScriptureFlow(flowNavigationToken, options);
        else await showUtmostFlow(flowNavigationToken, options);
      }
    }
    return ok;
  })();
  try { return await dailyRefreshInFlight; }
  finally { dailyRefreshInFlight = null; sendStage(); }
}

function needsDailyReadingRefresh(now = new Date()) {
  const dateKey = appDateKey(now);
  if (dateKey !== lastDailyRefreshDateKey) return true;
  return lastDailyRefreshOkDateKey !== dateKey;
}

function refreshDailyReadingDataIfNeeded() {
  if (!cfg || !needsDailyReadingRefresh()) return Promise.resolve(false);
  return refreshDailyReadingData();
}

function scheduleDailyReadingRefresh() {
  // Align with the selected wall-clock minute.
  setTimeout(() => {
    handleDailyReadingLifecycleWake();
    scheduleDailyReadingRefresh();
  }, 60000 - (Date.now() % 60000));
}

async function handleDailyReadingLifecycleWake() {
  if (cfg && !settingsTrial) syncSongDay();
  if (cfg && (cachedUtmostDateKey !== appDateKey() || !scriptureIsCurrent())) applyCover(null);
  try { await window.api.clearExpiredScheduleCache(); } catch {}
  refreshDailyReadingDataIfNeeded().catch(() => {});
}

async function showScriptureFlow(navigationToken, options) {
  options = options || {};
  if (flowLoading) return;
  flowLoading = true;
  if (!options.data) setFlowContent({ eyebrow: '', title: '載入中...', meta: '', pages: [textPage('正在抓取今天的經文內容...')] });
  try {
    const data = options.data || await ensureScriptureData();
    if (navigationToken !== flowNavigationToken) return false;
    const key = readingKey('scripture');
    const title = data.ok ? formatScriptureBookTitle() : data.title;
    $('flowTitle').textContent = title;
    if (!await waitForFlowLayout(navigationToken)) return false;
    if (key !== readingKey('scripture') || (data.ok && !scriptureIsCurrent()) ||
        (scriptureIsCurrent() && cachedBibleKey === key && cachedBible !== data)) {
      flowLoading = false;
      return await showScriptureFlow(navigationToken, { revealFooter: options.revealFooter });
    }
    const verses = parseScriptureVerses(data.body || '', currentRefPayload());
    const pages = buildScripturePagesByFit(verses, scripturePageFits, currentScriptureSegments());
    if (navigationToken !== flowNavigationToken) return false;
    flowLoading = false;
    setFlowContent({
      eyebrow: '',
      title,
      meta: '',
      pages,
      pageIndex: options.pageIndex,
      revealFooter: options.revealFooter
    });
    displayedReading = { key, content: readingContent(data) };
    return true;
  } finally {
    if (navigationToken === flowNavigationToken) flowLoading = false;
  }
}

async function showUtmostFlow(navigationToken, options) {
  options = options || {};
  if (flowLoading) return;
  hideFlowFooterImmediately();
  flowLoading = true;
  $('flowScreen').dataset.step = 'utmost';
  if (!options.data) setFlowContent({
    eyebrow: '',
    title: '',
    meta: '',
    pages: [createUtmostPage({ label: '靈修教材', title: '載入中…', verse: '', body: '正在讀取今天的教材…' })]
  });
  try {
    const data = options.data || await ensureUtmostData();
    if (navigationToken !== flowNavigationToken) return false;
    if (data.entries?.some(entry => entry.id)) {
      const fonts = ['TW-Kai', 'SHSans-Bold', 'SHSans-Heavy'].map(
        font => document.fonts.load('16px "' + font + '"', '經文'));
      if (/[a-z]/i.test(data.body || '')) fonts.push(document.fonts.load('700 16px "Manual-Latin"', 'A'));
      await Promise.allSettled(fonts);
    }
    if (data.ok && !data.entries && document.fonts) {
      await Promise.allSettled(['SHSans-Bold', 'SHSans-Heavy'].map(font => document.fonts.load(`18px "${font}"`, '竭誠')));
      if (navigationToken !== flowNavigationToken) return false;
    }
    if (data.entries && !await waitForFlowLayout(navigationToken)) return false;
    $('flowScreen').dataset.material = data.label || '竭誠獻上';
    let pages;
    try {
      pages = buildMaterialPages(data);
      if (data.ok && !data.entries) {
        // Measure before notifying the host, so it never briefly shows the final
        // page controls or the wrong reader during a refresh.
        setFlowVisible(true);
        if ($('flowContent').clientHeight) {
          renderFlowPageContent(pages[0]);
          if (flowContentOverflows()) pages = paginateDevotional(pages[0]);
        }
      }
    }
    catch (error) {
      pages = [createUtmostPage({ label: data.label, title: '無法排版', body: error.message })];
    }
    flowLoading = false;
    setFlowContent({ eyebrow: '', title: '', meta: '', pages, pageIndex: options.pageIndex, revealFooter: options.revealFooter });
    displayedReading = { key: readingKey('utmost'), content: readingContent(data) };
    const pageRenderToken = flowPageRenderToken;
    if (!await waitForFlowLayout(navigationToken) || pageRenderToken !== flowPageRenderToken) return false;
    if (data.entries || pages.length > 1) return true;
    return await fitCurrentFlowPageToScreen(UTMOST_MIN_REGULAR_SCALE, navigationToken, pageRenderToken);
  } finally {
    if (navigationToken === flowNavigationToken) flowLoading = false;
  }
}

function showEndScreen() {
  hideFlowFooterImmediately();
  flowStep = 'end';
  $('flowScreen').dataset.step = 'end';
  setFlowContent({
    eyebrow: '',
    title: '',
    meta: '',
    pages: ['今天的流程完成了']
  });
}

async function goFlowStep(step, options) {
  options = options || {};
  if (flowTransitioning) return false;
  resetUtmostFinishConfirmation();
  if (flowStep === 'cover' && step !== 'cover') {
    if (cachedRest() && !trialEdge) { toast('這一天暫停聚會'); return false; }
    flowReachedUtmost = false;
  }
  setLiveStep(step);
  if (isReadingFlowStep(flowStep) || isReadingFlowStep(step)) hideFlowFooterImmediately();
  const navigationToken = ++flowNavigationToken;
  flowTransitioning = true;
  try {
    if (step !== 'worship' && worshipActive) stopWorshipPlayback();
    if (step === 'cover') {
      flowStep = 'cover';
      setFlowVisible(false);
      await window.api.setWindowMode('wide');
      if (navigationToken !== flowNavigationToken) return false;
      showToolbar();
      resumeMusicOnCover();
      return true;
    }
    if (step === 'worship') {
      pauseMusicForFlow();
      flowStep = 'worship';
      setFlowVisible(false);
      await window.api.setWindowMode('wide');
      if (navigationToken !== flowNavigationToken) return false;
      return await startWorship();
    }
    flowStep = step;
    pauseMusicForFlow();
    if (step === 'utmost') flowReachedUtmost = true;
    $('toolbar').classList.remove('show');
    $('worshipControls').classList.remove('show');
    $('flowScreen').dataset.step = step;
    await window.api.setWindowMode(step === 'scripture' || step === 'utmost' ? 'mobile' : 'wide');
    if (navigationToken !== flowNavigationToken) return false;
    updateFlowDisplayScale();
    if (!await waitForFlowLayout(navigationToken)) return false;
    if (step === 'scripture') return await showScriptureFlow(navigationToken, options);
    if (step === 'utmost') return await showUtmostFlow(navigationToken, options);
    return true;
  } finally {
    if (navigationToken === flowNavigationToken) flowTransitioning = false;
  }
}

async function returnToMainCover() {
  const wasTrial = settingsTrial;
  resetUtmostFinishConfirmation();
  hideFlowFooterImmediately();
  const navigationToken = ++flowNavigationToken;
  flowTransitioning = true;
  flowLoading = false;
  if (worshipActive) stopWorshipPlayback();
  flowStep = 'cover';
  setLiveStep('cover');
  setFlowVisible(false);
  try { await window.api.setWindowMode('wide'); }
  finally {
    if (navigationToken === flowNavigationToken) {
      flowTransitioning = false;
      showToolbar();
      if (!wasTrial || musicResumeOnCover) resumeMusicOnCover();
    }
  }
}

function nextFlowStep(source = 'button') {
  if (flowTransitioning) return;
  const idx = FLOW_ORDER.indexOf(flowStep);
  if (idx >= FLOW_ORDER.length - 1) return;
  goFlowStep(FLOW_ORDER[Math.min(idx + 1, FLOW_ORDER.length - 1)] || 'cover', { revealFooter: source !== 'keyboard' && source !== 'host' });
}

function prevFlowStep() {
  if (flowTransitioning) return;
  const idx = FLOW_ORDER.indexOf(flowStep);
  goFlowStep(FLOW_ORDER[Math.max(idx - 1, 0)] || 'cover');
}

function isUtmostFinalPage() {
  return flowStep === 'utmost' &&
    !$('flowScreen').classList.contains('hidden') &&
    flowPageIndex >= flowPages.length - 1;
}

function resetUtmostFinishConfirmation() {
  const wasArmed = utmostFinishConfirmUntil > Date.now();
  if (utmostFinishConfirmTimer) clearTimeout(utmostFinishConfirmTimer);
  utmostFinishConfirmTimer = null;
  utmostFinishConfirmUntil = 0;
  utmostFinishConfirmCount = 0;
  utmostFinishConfirmSource = '';
  if (isUtmostFinalPage()) setFlowButtonLabel('flowNextPage', '閱讀完畢');
  return wasArmed;
}

function requestUtmostFinishConfirmation(source = 'right') {
  if (source !== 'right') { resetUtmostFinishConfirmation(); return false; }
  const now = Date.now();
  if (utmostFinishConfirmUntil <= now || utmostFinishConfirmSource !== source) resetUtmostFinishConfirmation();
  utmostFinishConfirmCount++;
  utmostFinishConfirmSource = source;
  if (utmostFinishConfirmCount >= 3) {
    resetUtmostFinishConfirmation();
    return true;
  }
  if (!utmostFinishConfirmUntil) utmostFinishConfirmUntil = now + UTMOST_FINISH_CONFIRM_MS;
  setFlowButtonLabel('flowNextPage', `→ 再按 ${3 - utmostFinishConfirmCount} 下`);
  revealFlowFooter();
  scheduleFlowFooterHide();
  toast(`結束並關閉軟體：右方向鍵再按 ${3 - utmostFinishConfirmCount} 下`, 3000);
  if (utmostFinishConfirmTimer) clearTimeout(utmostFinishConfirmTimer);
  utmostFinishConfirmTimer = setTimeout(() => {
    resetUtmostFinishConfirmation();
  }, Math.max(0, utmostFinishConfirmUntil - now));
  return false;
}

function requestFlowReturnToCover(source = 'button') {
  if (source === 'escape' || source === 'home') {
    resetUtmostFinishConfirmation();
    returnToMainCover();
    return true;
  }
  if (isUtmostFinalPage()) {
    if (source !== 'right') {
      revealFlowFooter();
      scheduleFlowFooterHide();
      resetUtmostFinishConfirmation();
      toast(source === 'host' ? '已到教材最後一頁' : '按 Esc 返回主畫面，或連按三下右方向鍵關閉軟體', 3000);
      return false;
    }
    if (!requestUtmostFinishConfirmation(source)) return false;
    flowTransitioning = true;
    window.api.quitApp().catch((error) => {
      flowTransitioning = false;
      toast('無法關閉軟體：' + error.message, 3000);
    });
    return true;
  }
  returnToMainCover();
  return true;
}

function nextFlowPageOrStep(source = 'button') {
  if (flowTransitioning) return;
  if (flowStep === 'end') {
    return;
  }
  if ($('flowScreen').classList.contains('hidden')) { nextFlowStep(source); return; }
  if (flowPageIndex < flowPages.length - 1) {
    flowPageIndex++;
    renderFlowPage({ revealFooter: source !== 'keyboard' && source !== 'right' && source !== 'host' });
  } else {
    if (flowStep === FLOW_ORDER[FLOW_ORDER.length - 1]) {
      requestFlowReturnToCover(source);
      return;
    }
    nextFlowStep(source);
  }
}

function prevFlowPageOrStep(source = 'button') {
  if (flowTransitioning) return;
  if (resetUtmostFinishConfirmation()) {
    revealFlowFooter();
    scheduleFlowFooterHide();
    return;
  }
  if ($('flowScreen').classList.contains('hidden')) { prevFlowStep(); return; }
  if (flowPageIndex > 0) {
    flowPageIndex--;
    renderFlowPage({ revealFooter: source !== 'keyboard' && source !== 'host' });
  } else if (flowStep === 'utmost') {
    goFlowStep('scripture').then((ok) => {
      if (!ok || flowStep !== 'scripture') return;
      flowPageIndex = Math.max(flowPages.length - 1, 0);
      renderFlowPage({ revealFooter: source !== 'keyboard' && source !== 'host' });
    });
  } else if (flowStep === 'scripture') {
    goFlowStep('worship');
  }
}

// ---------- 敬拜影片 ----------
async function startWorship() {
  const song = editorSong();
  if (!song.worshipUrl) {
    flowStep = 'cover';
    trialEdge = '';
    setLiveStep('cover');
    toast('請先設定敬拜影片 YouTube 連結');
    openSettings('media');
    $('inWorshipUrl').focus();
    resumeMusicOnCover();
    return false;
  }
  worshipPlaybackSettings = { ...song, day: songDay };
  worshipRangePreview = false;
  worshipMarkerPreview = null;
  renderWorshipTimeline();
  const requestedUrl = song.worshipUrl;
  const requestedQuality = cfg.videoQuality;
  const requestToken = ++worshipRequestToken;
  const layer = $('worshipLayer');
  worshipActive = true;
  publishWorshipPlayback();
  $('toolbar').classList.remove('show');
  $('wSeek').value = '0';
  $('wCur').textContent = '0:00';
  $('wDur').textContent = '0:00';
  layer.classList.remove('hidden');
  $('worshipLoading').textContent = '敬拜影片載入中…';
  $('worshipLoading').classList.remove('hidden');
  $('btnWorship').classList.add('hidden');
  $('btnBack').classList.remove('hidden');
  setWorshipReturnButton(flowStep === 'worship');
  setWorshipPlayState(false);
  showToolbar();

  pauseMusicForFlow();

  const r = await prepareVideo();
  if (requestToken !== worshipRequestToken || !worshipActive) return false;
  if (!r || songDay !== worshipPlaybackSettings.day || editorSong().worshipUrl !== requestedUrl || cfg.videoQuality !== requestedQuality) {
    await backToCover();
    return false;
  }
  if (!r.ok) {
    await backToCover();
    openSettings('media');
    $('retryVideo').scrollIntoView({ block: 'nearest' });
    return false;
  }
  playWorshipVideo(r.visualPath || r.path, r.audioPath || r.path, false, requestToken);
  return true;
}

function loadWorshipMetadata(video, src) {
  if (worshipMetadataCancel) worshipMetadataCancel();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener('loadedmetadata', ready);
      video.removeEventListener('error', failed);
      worshipMetadataCancel = null;
    };
    const ready = () => { cleanup(); resolve(); };
    const failed = () => { cleanup(); reject(new Error('無法讀取敬拜影片')); };
    const timer = setTimeout(failed, 20000);
    worshipMetadataCancel = () => { cleanup(); reject(new Error('已取消播放')); };
    video.addEventListener('loadedmetadata', ready, { once: true });
    video.addEventListener('error', failed, { once: true });
    video.src = src;
    video.load();
  });
}

function stopWorshipEnvelope() {
  if (worshipEnvelopeTimer) clearInterval(worshipEnvelopeTimer);
  worshipEnvelopeTimer = null;
}

function applyWorshipEnvelope(force = false) {
  const video = $('worshipVideo');
  if (!worshipActive || !activeWorshipRange || worshipFadeTimer || worshipSeeking || worshipMarkerDrag || worshipMarkerPreview) return;
  worshipEnvelopeVolume = worshipRangePreview ? 1 : window.WorshipShared.envelopeVolume(video.currentTime, activeWorshipRange);
  video.volume = worshipEnvelopeVolume;
  if (USE_NATIVE_MAC_AUDIO && (force || Math.abs(lastNativeEnvelopeVolume - worshipEnvelopeVolume) >= .01)) {
    lastNativeEnvelopeVolume = worshipEnvelopeVolume;
    sendNativeAudio('worship', 'volume', { volume: worshipEnvelopeVolume });
  }
  if (trialEdge && !video.paused && video.currentTime >= trialEnd) return stopTrial();
  if (!video.paused && video.currentTime >= activeWorshipRange.end && !worshipRangePreview) finishWorshipPlayback(video);
}

function finishWorshipPlayback(video) {
  if (trialEdge) { if (video.currentTime >= trialEnd) stopTrial(); return; }
  if (!worshipActive || !activeWorshipRange || !worshipPlaybackDesired || worshipRangeFinished || worshipSeeking || worshipMarkerDrag) return;
  if (worshipMarkerPreview || video.seeking || video.currentTime < activeWorshipRange.end) return;
  worshipRangeFinished = true;
  worshipTransportToken++;
  setWorshipPlaybackDesired(false);
  video.pause();
  stopNativeWorshipAudio();
  setWorshipPlayState(false);
  if (!worshipRangePreview) backToCover({ nextAfterWorship: true });
}

// Wait for metadata before seeking, then start native audio at the same clip position.
function playWorshipVideo(src, audioSrc, retried, requestToken = worshipRequestToken) {
  cancelWorshipFade();
  stopWorshipEnvelope();
  activeWorshipRange = null;
  worshipRangeFinished = false;
  const video = $('worshipVideo');
  currentWorshipAudioSrc = normalizeMediaUrl(audioSrc);
  if (worshipPlayRetryTimer) clearTimeout(worshipPlayRetryTimer);
  worshipPlayRetryTimer = null;
  setWorshipPlaybackDesired(false);
  video.pause();
  stopNativeWorshipAudio();
  video.muted = USE_NATIVE_MAC_AUDIO;
  const transportToken = worshipTransportToken;
  const isCurrent = () => requestToken === worshipRequestToken && transportToken === worshipTransportToken && worshipActive;
  return loadWorshipMetadata(video, src).then(async () => {
    if (!isCurrent()) return;
    activeWorshipRange = window.WorshipShared.playbackRange(worshipPlaybackSettings || cfg, video.duration);
    renderWorshipTimeline();
    if (trialEdge) return listenTrial(trialEdge);
    video.currentTime = activeWorshipRange.start;
    worshipEnvelopeVolume = window.WorshipShared.envelopeVolume(activeWorshipRange.start, activeWorshipRange);
    video.volume = worshipEnvelopeVolume;
    lastNativeEnvelopeVolume = worshipEnvelopeVolume;
    worshipEnvelopeTimer = setInterval(applyWorshipEnvelope, 50);
    setWorshipPlaybackDesired(true);
    const [, nativeResult] = await Promise.all([video.play(), loadNativeWorshipAudio(activeWorshipRange.start, true)]);
    if (!isCurrent()) return;
    if (!nativeResult.ok) throw new Error(nativeResult.error || 'macOS 原生音訊播放器無法啟動');
    $('worshipLoading').classList.add('hidden');
  }).catch((error) => {
    if (!isCurrent()) return;
    setWorshipPlaybackDesired(false);
    video.pause();
    setWorshipPlayState(false);
    stopNativeWorshipAudio();
    if (!retried) {
      worshipPlayRetryTimer = setTimeout(() => {
        if (isCurrent()) playWorshipVideo(src, audioSrc, true, requestToken);
      }, 300);
      return;
    }
    $('worshipLoading').textContent = `${error.message}；請檢查起訖時間或按播放鍵重試`;
    $('worshipLoading').classList.remove('hidden');
    showToolbar();
  });
}

async function loadNativeWorshipAudio(position = 0, autoplay = true) {
  if (!USE_NATIVE_MAC_AUDIO) return { ok: true, native: false };
  if (!currentWorshipAudioSrc) return { ok: false, error: '找不到敬拜音訊檔案' };
  const pendingPosition = Math.max(0, Number(position) || 0);
  const transportToken = worshipTransportToken;
  worshipNativeAudioLoadInFlightPosition = pendingPosition;
  try {
    const result = await nativeAudioCommand('worship', 'load', {
      source: currentWorshipAudioSrc,
      loop: false,
      autoplay,
      position,
      volume: activeWorshipRange && !worshipRangePreview ? window.WorshipShared.envelopeVolume(position, activeWorshipRange) : 1
    });
    if (result && result.ok && transportToken === worshipTransportToken) markWorshipNativeAudioLoaded(position);
    return result;
  } finally {
    if (worshipNativeAudioLoadInFlightPosition === pendingPosition) {
      worshipNativeAudioLoadInFlightPosition = null;
    }
  }
}

function cancelWorshipFade() {
  if (worshipFadeTimer) clearInterval(worshipFadeTimer);
  worshipFadeTimer = null;
  if (!activeWorshipRange) $('worshipVideo').volume = 1;
  applyWorshipEnvelope(true);
}

function fadeOutWorship(video) {
  if (worshipFadeTimer) return;
  setWorshipPlaybackDesired(false);
  setWorshipPlayState(false);
  const start = USE_NATIVE_MAC_AUDIO ? worshipEnvelopeVolume : video.volume;
  const startedAt = Date.now();
  worshipFadeTimer = setInterval(() => {
    const progress = Math.min(1, (Date.now() - startedAt) / 1000);
    const volume = Math.max(0, start * (1 - progress));
    if (USE_NATIVE_MAC_AUDIO) sendNativeAudio('worship', 'volume', { volume });
    else video.volume = volume;
    if (progress >= 1) {
      clearInterval(worshipFadeTimer);
      worshipFadeTimer = null;
      video.pause();
      stopNativeWorshipAudio();
      video.volume = 1;
    }
  }, 40);
}

function stopTrial() {
  const edge = trialEdge;
  trialEdge = '';
  pauseForWorshipRangeEdit();
  worshipMarkerPreview = edge;
  setWorshipPlayState(false);
  renderWorshipTimeline();
  showToolbar();
}

async function listenTrial(edge) {
  if (!activeWorshipRange || worshipMarkerDrag) return;
  const video = $('worshipVideo');
  pauseForWorshipRangeEdit();
  trialEdge = edge;
  const { start, end } = activeWorshipRange;
  trialEnd = edge === 'in' ? Math.min(end, start + 5) : end;
  worshipMarkerPreview = null;
  worshipRangePreview = false;
  video.currentTime = edge === 'in' ? start : Math.max(start, end - 10);
  renderWorshipTimeline();
  try { await resumeWorshipPlayback(video); }
  catch (error) { stopTrial(); toast('試聽失敗，' + error.message); }
}

async function toggleWorshipPlayback() {
  if (trialEdge && activeWorshipRange) { stopTrial(); return; }
  const video = $('worshipVideo');
  if (worshipMarkerDrag || !worshipActive || worshipMetadataCancel || !currentWorshipAudioSrc) return;
  resetWorshipSeekState();
  if (!video.paused && !worshipFadeTimer) {
    fadeOutWorship(video);
    return;
  }
  const transportToken = worshipTransportToken;
  try {
    if (settingsTrial) {
      if (worshipPlaybackSettings?.day && worshipPlaybackSettings.day !== appDateKey()) { toast('其他日期僅供試聽，請先返回當堂'); return; }
      if (cachedRest()) { toast('這一天暫停聚會'); return; }
      settingsTrial = false;
      $('trialBanner').hidden = true;
      setLiveStep('worship');
      worshipMarkerPreview = 'in';
    }
    await resumeWorshipPlayback(video);
    if (transportToken === worshipTransportToken) $('worshipLoading').classList.add('hidden');
  } catch (error) {
    if (transportToken !== worshipTransportToken) return;
    $('worshipLoading').textContent = '播放失敗，請稍後再試';
    $('worshipLoading').classList.remove('hidden');
    toast('影片播放失敗：' + error.message, 3200);
  }
}

async function resumeWorshipPlayback(video) {
  cancelWorshipFade();
  if (!activeWorshipRange && Number.isFinite(video.duration)) activeWorshipRange = window.WorshipShared.playbackRange(worshipPlaybackSettings || cfg, video.duration);
  const fromMarker = worshipMarkerPreview;
  worshipMarkerPreview = null;
  if (activeWorshipRange && (fromMarker || video.currentTime >= video.duration || !worshipRangePreview &&
      (video.currentTime >= activeWorshipRange.end || video.currentTime < activeWorshipRange.start))) {
    video.currentTime = activeWorshipRange.start;
    worshipRangePreview = false;
    renderWorshipTimeline();
  }
  worshipRangeFinished = false;
  applyWorshipEnvelope(true);
  if (!worshipEnvelopeTimer) worshipEnvelopeTimer = setInterval(applyWorshipEnvelope, 50);
  const transportToken = worshipTransportToken;
  setWorshipPlaybackDesired(true);
  try {
    await video.play();
    if (transportToken !== worshipTransportToken) return;
    const nativeResult = await loadNativeWorshipAudio(video.currentTime || 0, true);
    if (!nativeResult.ok) throw new Error(nativeResult.error || 'macOS 原生音訊播放器無法播放');
  } catch (error) {
    if (transportToken !== worshipTransportToken) return;
    setWorshipPlaybackDesired(false);
    video.pause();
    stopNativeWorshipAudio();
    throw error;
  }
}

function stopWorshipPlayback() {
  settingsTrial = false;
  $('trialBanner').hidden = true;
  trialEdge = '';
  worshipMarkerDrag = null;
  worshipMarkerPreview = null;
  worshipRangePreview = false;
  stopWorshipEnvelope();
  if (worshipMetadataCancel) worshipMetadataCancel();
  activeWorshipRange = null;
  worshipPlaybackSettings = null;
  cancelWorshipFade();
  worshipRequestToken++;
  setWorshipPlaybackDesired(false);
  resetWorshipSeekState();
  if (worshipPlayRetryTimer) clearTimeout(worshipPlayRetryTimer);
  worshipPlayRetryTimer = null;
  const video = $('worshipVideo');
  video.pause();
  stopNativeWorshipAudio();
  currentWorshipAudioSrc = '';
  video.removeAttribute('src');
  video.load();
  worshipControlsHovered = false;
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = null;
  worshipActive = false;
  publishWorshipPlayback();
  $('worshipControls').classList.remove('show');
  $('wBackTop').classList.remove('show');
  $('worshipLayer').classList.add('hidden');
  $('worshipLoading').classList.add('hidden');
  $('btnBack').classList.add('hidden');
  $('btnWorship').classList.add('hidden');
  setWorshipPlayState(false);
}

function showScriptureTransitionSurface() {
  hideFlowFooterImmediately();
  $('toolbar').classList.remove('show');
  $('worshipControls').classList.remove('show');
  $('flowScreen').dataset.step = 'scripture';
  updateFlowDisplayScale();
  setFlowContent({
    eyebrow: '',
    title: formatScriptureBookTitle(),
    meta: '',
    pages: [textPage('正在準備今日經文…')]
  });
}

async function backToCover(options) {
  options = options || {};
  const shouldContinueToScripture = flowStep === 'worship' && options.nextAfterWorship;
  if (shouldContinueToScripture) {
    // Prepare the reading surface underneath the worship layer first. Hiding
    // the video then reveals Scripture instead of briefly exposing the cover toolbar.
    showScriptureTransitionSurface();
    stopWorshipPlayback();
    flowNavigationToken++;
    flowTransitioning = false;
    flowLoading = false;
    await goFlowStep('scripture');
  } else {
    await returnToMainCover();
  }
}

function isEditableFlowNavigationTarget(target) {
  const tag = target && target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'VIDEO') return true;
  if (target && target.isContentEditable) return true;
  return !!(
    target &&
    typeof target.closest === 'function' &&
    target.closest('[contenteditable="true"], [role="textbox"], [role="slider"]')
  );
}

function isWorshipSeekTarget(target) {
  return Boolean(
    target &&
    (
      target.id === 'wSeek' ||
      (typeof target.closest === 'function' && target.closest('#wSeek'))
    )
  );
}

function resetFlowWheelGesture() {
  if (flowWheelResetTimer) clearTimeout(flowWheelResetTimer);
  flowWheelResetTimer = null;
  flowWheelDelta = 0;
  flowWheelGestureLocked = false;
}

function normalizedFlowWheelDelta(value, deltaMode) {
  const delta = Number(value) || 0;
  if (deltaMode === 1) return delta * 16;
  if (deltaMode === 2) return delta * Math.max(Number(window.innerHeight) || 0, 1);
  return delta;
}

function handleFlowWheelNavigation(event) {
  if (!event || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  if (flowStep !== 'scripture' && flowStep !== 'utmost') return false;
  if (
    $('flowScreen').classList.contains('hidden') ||
    !$('settingsPanel').classList.contains('hidden') ||
    worshipActive ||
    isEditableFlowNavigationTarget(event.target)
  ) return false;

  const deltaMode = Number(event.deltaMode) || 0;
  const deltaY = normalizedFlowWheelDelta(event.deltaY, deltaMode);
  const deltaX = normalizedFlowWheelDelta(event.deltaX, deltaMode);
  if (!deltaY || Math.abs(deltaY) <= Math.abs(deltaX)) return false;

  event.preventDefault();
  if (flowWheelResetTimer) clearTimeout(flowWheelResetTimer);
  flowWheelResetTimer = setTimeout(resetFlowWheelGesture, FLOW_WHEEL_IDLE_MS);
  if (flowTransitioning || flowLoading) {
    flowWheelGestureLocked = true;
    flowWheelDelta = 0;
    return true;
  }
  if (flowWheelGestureLocked) return true;
  if (flowWheelDelta && Math.sign(flowWheelDelta) !== Math.sign(deltaY)) flowWheelDelta = 0;
  flowWheelDelta += deltaY;
  if (Math.abs(flowWheelDelta) < FLOW_WHEEL_THRESHOLD) return true;

  const forwards = flowWheelDelta > 0;
  flowWheelDelta = 0;
  flowWheelGestureLocked = true;
  if (forwards) nextFlowPageOrStep('wheel');
  else prevFlowPageOrStep();
  return true;
}

function handleHostReadingArrow(key) {
  if (!['ArrowLeft', 'ArrowRight'].includes(key)) return false;
  return handleFlowArrowNavigation({ key, preventDefault() {} }, 'host');
}

function handleFlowArrowNavigation(event, source = 'keyboard') {
  if (!event || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return false;
  if (
    event.repeat ||
    event.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  ) return false;
  if (source === 'host' && (worshipActive || (flowStep !== 'scripture' && flowStep !== 'utmost') || $('flowScreen').classList.contains('hidden'))) return false;
  if (
    !$('settingsPanel').classList.contains('hidden') ||
    flowTransitioning ||
    flowLoading
  ) return false;
  if (event.key === 'ArrowRight' && flowStep === 'cover' && !worshipActive && $('flowScreen').classList.contains('hidden')) {
    if (isEditableFlowNavigationTarget(event.target)) return false;
    event.preventDefault();
    nextFlowStep();
    return true;
  }
  if (event.key === 'ArrowRight' && worshipActive) {
    if (trialEdge || settingsTrial || worshipMarkerDrag || isEditableFlowNavigationTarget(event.target)) return false;
    event.preventDefault();
    backToCover({ nextAfterWorship: true });
    return true;
  }
  if (flowStep !== 'scripture' && flowStep !== 'utmost') return false;
  if (
    $('flowScreen').classList.contains('hidden') ||
    worshipActive ||
    isEditableFlowNavigationTarget(event.target)
  ) return false;

  event.preventDefault();
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    nextFlowPageOrStep(source === 'host' ? 'host' : flowStep === 'utmost' && event.key === 'ArrowRight' ? 'right' : 'keyboard');
  } else if ((source === 'host' || cfg.preventLeftArrowWorship !== false) && flowStep === 'scripture' && flowPageIndex <= 0) {
    return true;
  } else {
    prevFlowPageOrStep(source);
  }
  return true;
}

function handleSpacePlaybackToggle(event) {
  if (!event || event.code !== 'Space' || (!worshipActive && flowStep !== 'cover')) return false;
  if (!$('settingsPanel').classList.contains('hidden')) return false;
  const tag = event.target && event.target.tagName;
  if (tag === 'BUTTON' && event.target.matches?.(':focus-visible') && event.target.getAttribute('role') !== 'slider') return false;
  if (!worshipActive && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')) return false;
  if (worshipActive && tag && (tag === 'TEXTAREA' || tag === 'SELECT')) return false;
  if (worshipActive && tag === 'INPUT' && !isWorshipSeekTarget(event.target)) return false;

  event.preventDefault();
  if (event.repeat || worshipMarkerDrag) return true;
  if (worshipActive) toggleWorshipPlayback();
  else toggleMusicPlayPause();
  return true;
}

function handleEscapeNavigation(event) {
  if (!event || event.key !== 'Escape' || event.repeat || event.isComposing) return false;
  if (trialEdge && activeWorshipRange) { event.preventDefault(); stopTrial(); return true; }
  if (worshipMarkerDrag) {
    event.preventDefault();
    cancelWorshipMarkerDrag();
    return true;
  }
  if (!$('settingsPanel').classList.contains('hidden')) {
    closeSettings();
    return true;
  }
  if (worshipActive || flowStep !== 'cover' || !$('flowScreen').classList.contains('hidden')) {
    event.preventDefault();
    requestFlowReturnToCover('escape');
    return true;
  }
  return false;
}

// ---------- 背景圖片 ----------
async function useImagePath(srcPath) {
  if (!srcPath) return false;
  try {
    const r = await window.api.saveBackground(srcPath);
    if (!r || !r.url) throw new Error((r && r.error) || '無法儲存背景圖片');
    cfg.backgroundFile = r.fileName;
    cfg.photoFrame = null;
    setBackground(r.url);
    toast('背景已更新');
    return true;
  } catch (error) {
    toast('背景更新失敗：' + String(error && error.message || error), 3600);
    return false;
  }
}

function isSupportedImageFile(file) {
  if (!file) return false;
  const mime = String(file.type || '').toLowerCase();
  const name = String(file.name || '');
  return mime.startsWith('image/') || /\.(?:bmp|gif|jpe?g|png|webp)$/i.test(name);
}

function setupDragDrop() {
  const canvas = $('canvas');
  window.addEventListener('dragover', (e) => {
    if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    canvas.classList.add('dragging');
  });
  window.addEventListener('dragleave', (e) => {
    if (e.relatedTarget === null) canvas.classList.remove('dragging');
  });
  window.addEventListener('drop', async (e) => {
    if (!Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    canvas.classList.remove('dragging');
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;
    if (!isSupportedImageFile(file)) { toast('請拖入圖片檔'); return; }
    const p = window.api.pathForFile(file);
    if (p) await useImagePath(p);
    else toast('無法讀取圖片');
  });
}

function windowDragPoint(event) {
  return { x: Number(event && event.screenX), y: Number(event && event.screenY) };
}

function isCoverWindowDragBlockedTarget(target) {
  return Boolean(target && typeof target.closest === 'function' && target.closest(
    'button, input, select, textarea, a, .toolbar, .settings, .settings-backdrop, .update-banner, .flow-screen, .worship-layer'
  ));
}

function shouldStartCoverWindowDrag(event) {
  return window.api.platform === 'win32' &&
    isMainCover() &&
    event &&
    event.button === 0 &&
    !isCoverWindowDragBlockedTarget(event.target);
}

function setupWindowsCoverWindowDrag() {
  const canvas = $('canvas');
  if (!canvas || window.api.platform !== 'win32') return;
  let dragPointerId = null;

  function finish(event) {
    if (dragPointerId === null || (event && event.pointerId !== dragPointerId)) return;
    const pointerId = dragPointerId;
    dragPointerId = null;
    try {
      if (typeof canvas.hasPointerCapture === 'function' && canvas.hasPointerCapture(pointerId)) {
        canvas.releasePointerCapture(pointerId);
      }
    } catch {}
    window.api.endWindowDrag();
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (!shouldStartCoverWindowDrag(event)) return;
    dragPointerId = event.pointerId;
    try { canvas.setPointerCapture(event.pointerId); } catch {}
    window.api.startWindowDrag(windowDragPoint(event));
    event.preventDefault();
  });
  canvas.addEventListener('pointermove', (event) => {
    if (dragPointerId === null || event.pointerId !== dragPointerId) return;
    if (event.buttons !== undefined && !(event.buttons & 1)) {
      finish(event);
      return;
    }
    window.api.moveWindowDrag(windowDragPoint(event));
    event.preventDefault();
  });
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', finish);
  canvas.addEventListener('lostpointercapture', finish);
}

// ---------- 自動顯示與隱藏工具列 ----------
let hideTimer = null;
let mainToolbarHovered = false;
let worshipControlsHovered = false;
const MAIN_TOOLBAR_HIDE_MS = 1000;
const WORSHIP_CONTROLS_HIDE_MS = 1000;

function pointerCoordinate(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function coverToolbarHotzoneHeight(viewportHeight = window.innerHeight) {
  const height = Math.max(1, Number(viewportHeight) || 1);
  return Math.max(
    MAIN_TOOLBAR_HOTZONE_MIN,
    Math.min(MAIN_TOOLBAR_HOTZONE_MAX, height * MAIN_TOOLBAR_HOTZONE_RATIO)
  );
}

function shouldRevealCoverToolbarFromPointer(event) {
  const toolbar = $('toolbar');
  const target = event && event.target;
  if (toolbar && target && typeof toolbar.contains === 'function' && toolbar.contains(target)) return true;
  const viewportHeight = Math.max(1, Number((event && event.height) || window.innerHeight) || 1);
  const pointerY = pointerCoordinate(event && (event.clientY ?? event.y), viewportHeight + 1);
  return pointerY >= viewportHeight - coverToolbarHotzoneHeight(viewportHeight);
}

function showToolbar() {
  if (!worshipActive && !$('flowScreen').classList.contains('hidden')) {
    $('toolbar').classList.remove('show');
    $('worshipControls').classList.remove('show');
    $('wBackTop').classList.remove('show');
    clearTimeout(hideTimer);
    return;
  }
  const bar = worshipActive ? $('worshipControls') : $('toolbar');
  bar.classList.add('show');
  if (worshipActive) $('wBackTop').classList.add('show');
  clearTimeout(hideTimer);
  hideTimer = null;
  hideTimer = setTimeout(() => {
    hideTimer = null;
    if (!$('settingsPanel').classList.contains('hidden')) return;
    if (!worshipActive && (mainToolbarHovered || cfg?.pinToolbar)) return;
    if (worshipActive && (worshipControlsHovered || worshipMarkerDrag)) return;
    $('toolbar').classList.remove('show');
    $('worshipControls').classList.remove('show');
    $('wBackTop').classList.remove('show');
  }, worshipActive ? WORSHIP_CONTROLS_HIDE_MS : MAIN_TOOLBAR_HIDE_MS);
}

function handleToolbarPointerMove(event) {
  if (!worshipActive) {
    if (shouldRevealCoverToolbarFromPointer(event)) showToolbar();
    return;
  }
  const controls = $('worshipControls');
  const hotzone = $('worshipHotzone');
  const back = $('wBackTop');
  const backHotzone = $('worshipBackHotzone');
  const target = event && event.target;
  if (
    target &&
    ((controls && controls.contains(target)) ||
      (hotzone && hotzone.contains(target)) ||
      (back && back.contains(target)) ||
      (backHotzone && backHotzone.contains(target)))
  ) showToolbar();
}

function fmtTime(s) {
  if (!isFinite(s) || s < 0) return '0:00';
  s = Math.floor(s);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function setWorshipPlayState(isPlaying) {
  const btn = $('wPlay');
  btn.classList.toggle('playing', !!isPlaying);
  btn.title = isPlaying ? '暫停' : '播放';
  btn.setAttribute('aria-label', isPlaying ? '暫停' : '播放');
}

function setWorshipReturnButton(nextToScripture) {
  const btn = $('wReturn');
  btn.classList.toggle('next-to-scripture', !!nextToScripture);
  btn.title = nextToScripture ? '前往經文' : '回到封面';
  btn.innerHTML = nextToScripture
    ? '<span>前往今日經文</span>'
    : '<span>回封面</span>';
}

function resetWorshipSeekState() {
  worshipTransportToken++;
  clearWorshipSeekPreview();
  worshipSeeking = false;
  worshipSeekResumeAfterCommit = false;
}

function clearWorshipSeekPreview() {
  if (worshipSeekPreviewTimer) clearTimeout(worshipSeekPreviewTimer);
  worshipSeekPreviewTimer = null;
  worshipSeekPreviewPosition = null;
}

async function recoverWorshipPlayback(reason = '') {
  clearWorshipPlaybackRecovery();
  if (!USE_NATIVE_MAC_AUDIO || !worshipActive || !worshipPlaybackDesired || worshipSeeking || !currentWorshipAudioSrc) return false;
  if (worshipPlaybackRecoveryInFlight) return true;
  worshipPlaybackRecoveryInFlight = true;
  const recoveryToken = worshipTransportToken;
  try {
    const video = $('worshipVideo');
    if (!video || video.ended) return false;
    if (video.paused) await video.play();
    if (
      recoveryToken !== worshipTransportToken ||
      !worshipActive ||
      !worshipPlaybackDesired ||
      worshipSeeking
    ) return false;
    const position = Math.max(0, Number(video.currentTime) || 0);
    if (!recentlyLoadedWorshipNativeAudio(position)) {
      const nativeResult = await loadNativeWorshipAudio(position, true);
      if (!nativeResult.ok) throw new Error(nativeResult.error || 'macOS 原生音訊播放器無法播放');
    }
    if (recoveryToken !== worshipTransportToken || !worshipPlaybackDesired) return false;
    if (reason && window && window.console && typeof window.console.debug === 'function') {
      window.console.debug('[worship-audio] recovered playback after ' + reason);
    }
    $('worshipLoading').classList.add('hidden');
    setWorshipPlayState(true);
    return true;
  } catch {
    return false;
  } finally {
    worshipPlaybackRecoveryInFlight = false;
  }
}

function scheduleWorshipPlaybackRecovery(reason = '') {
  if (!USE_NATIVE_MAC_AUDIO || !worshipActive || !worshipPlaybackDesired || worshipSeeking) return false;
  if (worshipPlaybackRecoveryTimer || worshipPlaybackRecoveryInFlight) return true;
  worshipPlaybackRecoveryTimer = setTimeout(() => {
    recoverWorshipPlayback(reason).catch(() => {});
  }, WORSHIP_PLAYBACK_RECOVERY_DELAY_MS);
  return true;
}

function handleWorshipPlaybackLifecycleWake() {
  return scheduleWorshipPlaybackRecovery('lifecycle');
}

function renderWorshipTimeline() {
  const video = $('worshipVideo');
  const duration = video.duration;
  const ready = !!activeWorshipRange && Number.isFinite(duration) && duration > 0;
  $('wSeek').disabled = !ready;
  const range = ready ? activeWorshipRange : { start: 0, end: 0 };
  for (const [id, time] of [['wMarkIn', range.start], ['wMarkOut', range.end]]) {
    const marker = $(id);
    marker.disabled = !ready || duration < 1;
    const isIn = id === 'wMarkIn';
    marker.classList.toggle('previewing', worshipMarkerPreview === (isIn ? 'in' : 'out'));
    marker.style.left = `${ready ? time / duration * 100 : isIn ? 0 : 100}%`;
    marker.setAttribute('aria-valuemin', String(ready && !isIn ? Math.min(range.start + 1, duration) : 0));
    const maximum = isIn ? Math.max(range.start, Math.floor(range.end - 1)) : duration;
    marker.setAttribute('aria-valuemax', String(ready ? maximum : 0));
    marker.setAttribute('aria-valuenow', String(time));
    marker.setAttribute('aria-valuetext', fmtTime(time));
    marker.title = `${isIn ? '起點 IN' : '終點 OUT'} ${fmtTime(time)}・拖曳或用方向鍵微調`;
  }
  $('wRangeSelection').style.left = `${ready ? range.start / duration * 100 : 0}%`;
  $('wRangeSelection').style.width = `${ready ? (range.end - range.start) / duration * 100 : 100}%`;
  $('wRangeLabel').textContent = ready ? `播放範圍 ${fmtTime(range.start)} – ${fmtTime(range.end)}` : '播放範圍載入中…';
  $('wSeek').setAttribute('aria-valuetext', ready ? fmtTime(video.currentTime) : '尚未載入');
  for (const id of ['wTryIn', 'wTryOut']) {
    $(id).disabled = !ready;
    $(id).setAttribute('aria-pressed', String(trialEdge === (id === 'wTryIn' ? 'in' : 'out')));
  }
  if (settingsTrial) {
    $('trialBanner').hidden = false;
    const other = worshipPlaybackSettings?.day && worshipPlaybackSettings.day !== appDateKey();
    const trialStatus = trialEdge ? (trialEdge === 'in' ? '試聽開頭' : '試聽結尾') + ' · 結束後暫停'
      : other ? `${worshipPlaybackSettings.day} 試聽已暫停 · 請返回設定` : '試聽已暫停 · 按播放從起點正式開始';
    if ($('trialStatus').textContent !== trialStatus) $('trialStatus').textContent = trialStatus;
    $('wReturn').disabled = !!trialEdge || !!other || cachedRest();
  } else $('wReturn').disabled = false;
  const hint = trialEdge ? '試聽中' : worshipMarkerPreview
    ? (worshipMarkerDrag ? '拖曳預覽 · Esc 取消' : '已暫停 · 從 IN 播放')
    : worshipRangePreview ? '範圍外預覽' : '播完進入經文';
  if ($('wPreviewHint').textContent !== hint) $('wPreviewHint').textContent = hint;
  publishWorshipPlayback();
}

function publishWorshipPlayback() {
  const video = $('worshipVideo');
  const marker = activeWorshipRange && worshipMarkerPreview;
  const position = marker ? (marker === 'in' ? activeWorshipRange.start : activeWorshipRange.end) : video.currentTime;
  window.api.publishWorshipPlayback({
    active: worshipActive,
    position: Number.isFinite(position) ? position : null,
    duration: Number.isFinite(video.duration) ? video.duration : null,
    end: trialEdge && trialEnd ? trialEnd : activeWorshipRange ? activeWorshipRange.end : null,
    ...(marker && { marker }),
    paused: video.paused || video.seeking || video.readyState < 3,
    ...(trialEdge && { trial: trialEdge }),
    preview: worshipRangePreview || !!trialEdge
  });
}

function pauseForWorshipRangeEdit() {
  trialEdge = '';
  setWorshipPlaybackDesired(false);
  $('worshipVideo').pause();
  stopNativeWorshipAudio();
  cancelWorshipFade();
  resetWorshipSeekState();
  $('worshipLoading').classList.add('hidden');
}

function saveWorshipRange() {
  const { worshipStartSeconds, worshipEndSeconds } = worshipPlaybackSettings;
  if (worshipPlaybackSettings.day && worshipPlaybackSettings.day !== songDay) return;
  if (!sameWorshipUrl(editorSong().worshipUrl, worshipPlaybackSettings.worshipUrl)) return;
  Object.assign(editorSong(), { worshipStartSeconds, worshipEndSeconds });
  saveSongDraft();
  fillWorshipTime('worshipStart', worshipStartSeconds || null);
  fillWorshipTime('worshipEnd', worshipEndSeconds);
  window.api.setConfig({ ...cfg }).catch((error) => toast('播放範圍儲存失敗：' + error.message, 3000));
}

function showWorshipEditPosition(video, position) {
  if (video.currentTime !== position) video.currentTime = position;
  $('wCur').textContent = fmtTime(position);
  $('wSeek').value = String(position / video.duration * 1000);
  renderWorshipTimeline();
}

function setWorshipMarker(edge, position) {
  const video = $('worshipVideo');
  const next = window.WorshipShared.moveMarker(worshipPlaybackSettings, video.duration, edge, position);
  if (!next) return;
  if (worshipMarkerPreview === edge && next.worshipStartSeconds === worshipPlaybackSettings.worshipStartSeconds &&
      next.worshipEndSeconds === worshipPlaybackSettings.worshipEndSeconds) return;
  worshipMarkerPreview = edge;
  Object.assign(worshipPlaybackSettings, next);
  activeWorshipRange = window.WorshipShared.playbackRange(worshipPlaybackSettings, video.duration);
  worshipRangeFinished = false;
  worshipRangePreview = false;
  showWorshipEditPosition(video, edge === 'in' ? activeWorshipRange.start : activeWorshipRange.end);
}

function cancelWorshipMarkerDrag() {
  if (!worshipMarkerDrag) return;
  const { id, pointerId, settings, position, preview, previousMarker } = worshipMarkerDrag;
  worshipMarkerDrag = null;
  worshipMarkerPreview = previousMarker;
  const marker = $(id);
  if (marker.hasPointerCapture(pointerId)) marker.releasePointerCapture(pointerId);
  const video = $('worshipVideo');
  worshipPlaybackSettings = settings;
  activeWorshipRange = window.WorshipShared.playbackRange(settings, video.duration);
  worshipRangePreview = preview;
  showWorshipEditPosition(video, position);
  showToolbar();
}

function setupWorshipRangeEditing() {
  const video = $('worshipVideo');
  const track = $('wTimelineTrack');
  const canEdit = () => worshipActive && activeWorshipRange && video.duration >= 1 &&
    !worshipMarkerDrag && (!worshipPlaybackSettings.day || worshipPlaybackSettings.day === songDay) &&
    sameWorshipUrl(editorSong().worshipUrl, worshipPlaybackSettings.worshipUrl);
  for (const [id, edge] of [['wMarkIn', 'in'], ['wMarkOut', 'out']]) {
    const marker = $(id);
    const ownsDrag = (event) => worshipMarkerDrag?.id === id && worshipMarkerDrag.pointerId === event.pointerId;
    const markerTime = () => edge === 'in' ? activeWorshipRange.start : activeWorshipRange.end;
    const dragTo = (event) => {
      const { startX, startTime, trackWidth } = worshipMarkerDrag;
      const secondsMoved = (event.clientX - startX) / trackWidth * video.duration;
      setWorshipMarker(edge, startTime + secondsMoved);
    };
    marker.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !canEdit()) return;
      const trackWidth = track.getBoundingClientRect().width;
      if (!trackWidth) return;
      event.preventDefault();
      event.stopPropagation();
      worshipMarkerDrag = {
        id, pointerId: event.pointerId, settings: { ...worshipPlaybackSettings },
        position: video.currentTime, preview: worshipRangePreview, previousMarker: worshipMarkerPreview,
        startX: event.clientX, startTime: markerTime(), trackWidth
      };
      worshipMarkerPreview = edge;
      pauseForWorshipRangeEdit();
      try { marker.setPointerCapture(event.pointerId); }
      catch { cancelWorshipMarkerDrag(); return; }
      marker.focus();
      worshipRangePreview = false;
      showWorshipEditPosition(video, markerTime());
    });
    marker.addEventListener('pointermove', (event) => {
      if (ownsDrag(event)) dragTo(event);
    });
    marker.addEventListener('pointerup', (event) => {
      if (!ownsDrag(event)) return;
      dragTo(event);
      worshipMarkerDrag = null;
      if (marker.hasPointerCapture(event.pointerId)) marker.releasePointerCapture(event.pointerId);
      renderWorshipTimeline();
      saveWorshipRange();
      showToolbar();
    });
    const cancelDrag = (event) => {
      if (ownsDrag(event)) cancelWorshipMarkerDrag();
    };
    marker.addEventListener('pointercancel', cancelDrag);
    marker.addEventListener('lostpointercapture', cancelDrag);
    marker.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!canEdit()) return;
      pauseForWorshipRangeEdit();
      const direction = ['ArrowLeft', 'ArrowDown'].includes(event.key) ? -1 : 1;
      const position = event.key === 'Home' ? 0 : event.key === 'End' ? video.duration : Math.ceil(markerTime()) + direction * (event.shiftKey ? 5 : 1);
      setWorshipMarker(edge, position);
      saveWorshipRange();
    });
  }
  window.addEventListener('blur', cancelWorshipMarkerDrag);
  window.addEventListener('keydown', (event) => {
    if (!canEdit() || event.repeat || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || !$('settingsPanel').classList.contains('hidden')) return;
    const key = event.key.toLowerCase();
    if (key !== 'i' && key !== 'o') return;
    const timelineTarget = ['wSeek', 'wMarkIn', 'wMarkOut'].includes(event.target?.id);
    if (!timelineTarget && isEditableFlowNavigationTarget(event.target)) return;
    event.preventDefault();
    pauseForWorshipRangeEdit();
    setWorshipMarker(key === 'i' ? 'in' : 'out', video.currentTime);
    saveWorshipRange();
    showToolbar();
    toast(`${key === 'i' ? '起點' : '終點'}設為 ${fmtTime(key === 'i' ? activeWorshipRange.start : activeWorshipRange.end)}，已暫停`, 2200);
  });
}

function worshipSeekPosition(video, seek) {
  if (!video || !seek || !video.duration || !Number.isFinite(video.duration)) return null;
  const ratio = Math.max(0, Math.min(1000, Number.parseFloat(seek.value) || 0)) / 1000;
  return ratio * video.duration;
}

function beginWorshipSeek(video) {
  if (trialEdge) stopTrial();
  if (!worshipActive || worshipMarkerDrag || !video) return false;
  worshipTransportToken++;
  if (worshipFadeTimer) {
    video.pause();
    stopNativeWorshipAudio();
    cancelWorshipFade();
  }
  worshipSeeking = true;
  worshipSeekResumeAfterCommit = worshipSeekResumeAfterCommit || !video.paused;
  return true;
}

async function runWorshipSeekPreview() {
  worshipSeekPreviewTimer = null;
  if (
    !USE_NATIVE_MAC_AUDIO ||
    worshipSeekPreviewInFlight ||
    !worshipSeeking ||
    !worshipSeekResumeAfterCommit ||
    worshipSeekPreviewPosition === null
  ) return false;
  const position = worshipSeekPreviewPosition;
  worshipSeekPreviewInFlight = true;
  try {
    const nativeResult = await loadNativeWorshipAudio(position, true);
    if (!nativeResult.ok) throw new Error(nativeResult.error || 'macOS 原生音訊播放器無法播放');
    return true;
  } catch {
    return false;
  } finally {
    worshipSeekPreviewInFlight = false;
    if (
      worshipSeeking &&
      worshipSeekResumeAfterCommit &&
      worshipSeekPreviewPosition !== null &&
      Math.abs(worshipSeekPreviewPosition - position) > 0.25
    ) {
      worshipSeekPreviewTimer = setTimeout(runWorshipSeekPreview, WORSHIP_SEEK_PREVIEW_MS);
    }
  }
}

function scheduleWorshipSeekPreview(position) {
  if (!USE_NATIVE_MAC_AUDIO || !worshipSeekResumeAfterCommit || position === null) return false;
  worshipSeekPreviewPosition = position;
  if (worshipSeekPreviewTimer || worshipSeekPreviewInFlight) return true;
  worshipSeekPreviewTimer = setTimeout(runWorshipSeekPreview, WORSHIP_SEEK_PREVIEW_MS);
  return true;
}

function updateWorshipSeek(video, seek) {
  const position = worshipSeekPosition(video, seek);
  if (position === null || !beginWorshipSeek(video)) return false;
  worshipMarkerPreview = null;
  worshipRangePreview = !!activeWorshipRange && (position < activeWorshipRange.start || position >= activeWorshipRange.end);
  video.currentTime = position;
  renderWorshipTimeline();
  $('wCur').textContent = fmtTime(position);
  scheduleWorshipSeekPreview(position);
  return true;
}

async function commitWorshipSeek(video, seek) {
  if (worshipMarkerDrag) return false;
  const position = worshipSeekPosition(video, seek);
  if (position === null) {
    resetWorshipSeekState();
    return false;
  }
  const atEnd = position >= video.duration;
  worshipMarkerPreview = null;
  const shouldResume = !atEnd && (worshipSeekResumeAfterCommit || !video.paused);
  const commitToken = ++worshipTransportToken;
  clearWorshipSeekPreview();
  worshipSeeking = true;
  worshipSeekResumeAfterCommit = shouldResume;
  setWorshipPlaybackDesired(shouldResume);
  try {
    worshipRangePreview = !!activeWorshipRange && (position < activeWorshipRange.start || position >= activeWorshipRange.end);
    video.currentTime = position;
    renderWorshipTimeline();
    $('wCur').textContent = fmtTime(position);
    if (USE_NATIVE_MAC_AUDIO) {
      if (shouldResume) {
        const nativeResult = await loadNativeWorshipAudio(position, true);
        if (!nativeResult.ok) throw new Error(nativeResult.error || 'macOS 原生音訊播放器無法播放');
      } else {
        stopNativeWorshipAudio();
      }
    }
    if (commitToken !== worshipTransportToken) return false;
    if (atEnd || video.ended) {
      // play() at EOF would restart the whole file after a delayed native seek.
      video.pause();
      if (shouldResume) {
        setWorshipPlaybackDesired(false);
        stopNativeWorshipAudio();
      }
    } else if (shouldResume && video.paused) {
      await video.play();
    }
    if (commitToken === worshipTransportToken) {
      $('worshipLoading').classList.add('hidden');
      setWorshipPlayState(shouldResume && !video.paused);
    }
    return true;
  } catch (error) {
    if (commitToken !== worshipTransportToken) return false;
    setWorshipPlaybackDesired(false);
    video.pause();
    stopNativeWorshipAudio();
    setWorshipPlayState(false);
    throw error;
  } finally {
    if (commitToken === worshipTransportToken) {
      worshipSeeking = false;
      worshipSeekResumeAfterCommit = false;
    }
  }
}

function setupWorshipControls() {
  $('editTrial').onclick = async () => {
    if (!settingsTrial) return;
    await backToCover();
    openSettings('media');
    $('tryIn').focus({ preventScroll: true });
  };
  for (const edge of ['In', 'Out']) {
    $('wTry' + edge).onclick = () => listenTrial(edge.toLowerCase());
    $('try' + edge).onclick = () => {
      collectSongSettings();
      if (!editorSong().worshipUrl) { $('inWorshipUrl').focus(); toast('請先填寫影片連結'); return; }
      if (songDay !== activeSongDay && (worshipActive || liveDate)) { toast('聚會中不能試聽其他日期'); return; }
      if ($('settingsSaveHint').classList.contains('has-error') || flowTransitioning) return;
      closeSettings();
      if (worshipActive) { listenTrial(edge.toLowerCase()); return; }
      settingsTrial = true;
      trialEdge = edge.toLowerCase();
      goFlowStep('worship');
    };
  }
  const v = $('worshipVideo');
  const seek = $('wSeek');
  const controls = $('worshipControls');
  const back = $('wBackTop');
  for (const event of ['timeupdate', 'play', 'pause', 'seeking', 'seeked', 'waiting', 'playing', 'loadedmetadata', 'emptied']) {
    v.addEventListener(event, publishWorshipPlayback);
  }
  v.addEventListener('loadedmetadata', () => { $('wDur').textContent = fmtTime(v.duration); renderWorshipTimeline(); });
  v.addEventListener('timeupdate', () => {
    if (worshipMarkerPreview) return;
    seek.setAttribute('aria-valuetext', fmtTime(v.currentTime));
    if (v.duration > 0 && !worshipSeeking) seek.value = String(Math.max(0, Math.min(1000, v.currentTime / v.duration * 1000)));
    applyWorshipEnvelope();
    $('wCur').textContent = fmtTime(v.currentTime);
  });
  v.addEventListener('play', () => {
    setWorshipPlayState(true);
    if (worshipPlaybackDesired) scheduleWorshipPlaybackRecovery('video-play');
  });
  v.addEventListener('playing', () => {
    $('worshipLoading').classList.add('hidden');
    if (worshipPlaybackDesired) scheduleWorshipPlaybackRecovery('video-playing');
  });
  v.addEventListener('pause', () => {
    if (worshipSeeking && worshipSeekResumeAfterCommit) {
      setWorshipPlayState(true);
      return;
    }
    if (USE_NATIVE_MAC_AUDIO && worshipPlaybackDesired && worshipActive) {
      setWorshipPlayState(true);
      scheduleWorshipPlaybackRecovery('video-pause');
      return;
    }
    setWorshipPlayState(false);
    if (USE_NATIVE_MAC_AUDIO) stopNativeWorshipAudio();
    else sendNativeAudio('worship', 'pause');
  });
  v.addEventListener('error', () => {
    if (!worshipActive) return;
    setWorshipPlaybackDesired(false);
    stopNativeWorshipAudio();
    setWorshipPlayState(false);
    $('worshipLoading').textContent = '影片播放失敗，請返回後再試一次';
    $('worshipLoading').classList.remove('hidden');
    showToolbar();
  });
  v.addEventListener('ended', () => {
    if (v.ended) finishWorshipPlayback(v);
  });
  seek.addEventListener('pointerdown', () => { beginWorshipSeek(v); });
  seek.addEventListener('keydown', (event) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
      beginWorshipSeek(v);
    }
  });
  seek.addEventListener('input', () => {
    updateWorshipSeek(v, seek);
  });
  let seekFinishPromise = null;
  let seekFinishValue = '';
  let seekFinishToken = 0;
  const finishSeek = () => {
    if (!worshipSeeking || worshipMarkerDrag) return;
    const requestedValue = String(seek.value);
    if (seekFinishPromise && seekFinishValue === requestedValue && seekFinishToken === worshipTransportToken) return seekFinishPromise;
    seekFinishValue = requestedValue;
    const task = commitWorshipSeek(v, seek).catch((e) => {
      $('worshipLoading').textContent = '播放失敗，請稍後再試';
      $('worshipLoading').classList.remove('hidden');
      toast('影片播放失敗：' + e.message, 3200);
    });
    seekFinishPromise = task;
    seekFinishToken = worshipTransportToken;
    task.finally(() => {
      if (seekFinishPromise === task) seekFinishPromise = null;
    });
    return task;
  };
  seek.addEventListener('change', finishSeek);
  seek.addEventListener('pointerup', finishSeek);
  seek.addEventListener('pointercancel', finishSeek);
  seek.addEventListener('blur', finishSeek);
  seek.addEventListener('keyup', (event) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) {
      finishSeek();
    }
  });
  $('wPlay').addEventListener('click', () => toggleWorshipPlayback());
  back.addEventListener('click', () => { if (!worshipMarkerDrag) backToCover(); });
  $('wReturn').addEventListener('click', () => { if (!worshipMarkerDrag) backToCover({ nextAfterWorship: true }); });
  const holdWorshipChrome = () => {
    worshipControlsHovered = true;
    clearTimeout(hideTimer);
    hideTimer = null;
    if (worshipActive) {
      controls.classList.add('show');
      back.classList.add('show');
    }
  };
  const releaseWorshipChrome = () => {
    worshipControlsHovered = false;
    if (worshipActive) showToolbar();
  };
  controls.addEventListener('pointerenter', holdWorshipChrome);
  controls.addEventListener('pointerleave', releaseWorshipChrome);
  back.addEventListener('pointerenter', holdWorshipChrome);
  back.addEventListener('pointerleave', releaseWorshipChrome);
}

function setupMainToolbarHoverLifecycle() {
  const toolbar = $('toolbar');
  if (!toolbar) return;
  toolbar.addEventListener('pointerenter', () => {
    mainToolbarHovered = true;
    clearTimeout(hideTimer);
    hideTimer = null;
    if (!worshipActive && isMainCover()) toolbar.classList.add('show');
  });
  toolbar.addEventListener('pointerleave', () => {
    mainToolbarHovered = false;
    if (!worshipActive && isMainCover()) showToolbar();
  });
}

// ---------- 設定面板 ----------
function isSettingsOutsideTarget(target) {
  const panel = $('settingsPanel');
  if (!panel || panel.classList.contains('hidden') || !target) return false;
  if (panel.contains(target)) return false;
  return !(typeof target.closest === 'function' && target.closest('#btnSettings'));
}

function shouldDismissSettingsFromPointer(pointerStartedOutside, releaseTarget) {
  return Boolean(pointerStartedOutside && isSettingsOutsideTarget(releaseTarget));
}

function settingsTextSelectionAnchor(field) {
  const start = Math.max(0, Number(field && field.selectionStart) || 0);
  const end = Math.max(start, Number(field && field.selectionEnd) || start);
  return field && field.selectionDirection === 'backward' ? end : start;
}

function extendSettingsTextSelectionToBoundary(field, anchor, clientX) {
  if (!field || typeof field.setSelectionRange !== 'function') return false;
  const rect = field.getBoundingClientRect();
  let focus = null;
  if (clientX <= rect.left) focus = 0;
  else if (clientX >= rect.right) focus = String(field.value || '').length;
  if (focus === null) return false;
  const safeAnchor = Math.max(0, Math.min(String(field.value || '').length, Number(anchor) || 0));
  field.setSelectionRange(
    Math.min(safeAnchor, focus),
    Math.max(safeAnchor, focus),
    focus < safeAnchor ? 'backward' : 'forward'
  );
  return true;
}

function setupSettingsTextSelection() {
  const panel = $('settingsPanel');
  if (!panel) return;
  let drag = null;

  const finishDrag = (event) => {
    if (!drag || (event && event.pointerId !== drag.pointerId)) return;
    const current = drag;
    drag = null;
    try {
      if (
        typeof current.field.hasPointerCapture === 'function' &&
        current.field.hasPointerCapture(current.pointerId)
      ) current.field.releasePointerCapture(current.pointerId);
    } catch { /* Pointer capture may already have ended outside the window. */ }
  };

  panel.addEventListener('pointerdown', (event) => {
    const target = event.target;
    const field = target && typeof target.closest === 'function'
      ? target.closest('input[type="text"], textarea')
      : null;
    if (!field || event.button !== 0) return;
    drag = { field, pointerId: event.pointerId, anchor: null };
    try { field.setPointerCapture(event.pointerId); }
    catch { /* Native selection remains available if capture is unsupported. */ }
    setTimeout(() => {
      if (drag && drag.field === field && drag.pointerId === event.pointerId) {
        drag.anchor = settingsTextSelectionAnchor(field);
      }
    }, 0);
  });

  panel.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId || !(event.buttons & 1)) return;
    if (drag.anchor === null) drag.anchor = settingsTextSelectionAnchor(drag.field);
    extendSettingsTextSelectionToBoundary(drag.field, drag.anchor, event.clientX);
  });
  panel.addEventListener('pointerup', finishDrag);
  panel.addEventListener('pointercancel', finishDrag);
  panel.addEventListener('lostpointercapture', finishDrag);
}

const settingsTabScroll = new Map();

function selectSettingsTab(name, focus = false) {
  const tabs = [...document.querySelectorAll('[data-settings-tab]')];
  const next = tabs.find((tab) => tab.dataset.settingsTab === name);
  if (!next) return;
  const current = tabs.find((tab) => tab.getAttribute('aria-selected') === 'true');
  const body = $('settingsPanel').querySelector('.settings-body');
  if (current !== next) {
    if (current) settingsTabScroll.set(current.dataset.settingsTab, body.scrollTop);
    for (const tab of tabs) {
      const selected = tab === next;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      $(tab.getAttribute('aria-controls')).hidden = !selected;
    }
    body.scrollTop = settingsTabScroll.get(name) || 0;
  } else if (!focus) {
    body.scrollTop = 0;
  }
  $('dailyLink').hidden = name !== 'media';
  if (focus) next.focus();
}

function setupSettingsTabs() {
  const tabs = [...document.querySelectorAll('[data-settings-tab]')];
  const narrow = matchMedia('(max-width: 1000px), (max-height: 560px)');
  const orientation = () => tabs[0].parentElement.setAttribute('aria-orientation', narrow.matches ? 'horizontal' : 'vertical');
  narrow.addEventListener('change', orientation);
  orientation();
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => selectSettingsTab(tab.dataset.settingsTab));
    tab.addEventListener('keydown', (event) => {
      let nextIndex;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (index + 1) % tabs.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = tabs.length - 1;
      else return;
      event.preventDefault();
      event.stopPropagation();
      selectSettingsTab(tabs[nextIndex].dataset.settingsTab, true);
    });
  });
}

function applyLocalTheme() {
  let theme = 'plum';
  try { theme = localStorage.getItem('hostTheme') || theme; } catch { /* Storage unavailable. */ }
  for (const el of document.querySelectorAll('#dateText, .overlay-bottom, #settingsPanel')) el.dataset.theme = theme;
}

let settingsOpener = null;

function openSettings(tab) {
  syncSongDay();
  applyLocalTheme();
  if ($('settingsPanel').classList.contains('hidden')) {
    settingsOpener = document.activeElement === document.body ? $('btnSettings') : document.activeElement;
  }
  settingsPointerStartedOutside = false;
  fillSettings();
  $('songs').dispatchEvent(new Event('refresh-songs'));
  updateRangeTracks();
  $('settingsSaveHint').classList.remove('has-error');
  $('settingsSaveHint').textContent = $('retrySave').hidden ? '自動儲存至本機' : '儲存失敗';
  refreshYtDlpStatus();
  $('settingsPanel').classList.remove('hidden');
  if (typeof tab === 'string') selectSettingsTab(tab);
  $('settingsBackdrop').classList.remove('hidden');
  $('toolbar').classList.add('show');
  for (const id of ['canvas', 'toolbar']) $(id).inert = true;
  $('settingsPanel').querySelector('[aria-selected="true"]').focus({ preventScroll: true });
  prefillManualWorshipTitle().catch((error) => console.warn('無法讀取敬拜歌名：', error));
}
function closeSettings() {
  if ($('settingsPanel').classList.contains('hidden')) return;
  clearTimeout(ytDlpStatusPollTimer);
  ytDlpStatusPollTimer = null;
  settingsPointerStartedOutside = false;
  $('settingsPanel').classList.add('hidden');
  $('settingsBackdrop').classList.add('hidden');
  for (const id of ['canvas', 'toolbar']) $(id).inert = false;
  settingsOpener?.focus({ preventScroll: true });
  settingsOpener = null;
  if ($('settingsSaveHint').classList.contains('has-error')) toast('無效的敬拜時間未儲存，沿用上次有效設定。', 3500);
  showToolbar();
}

let ytDlpStatusPollTimer = null;
async function refreshYtDlpStatus(check = false) {
  clearTimeout(ytDlpStatusPollTimer);
  ytDlpStatusPollTimer = null;
  try {
    const status = await window.api.ytDlpStatus(check);
    $('ytDlpVersion').textContent = `目前版本：${status.current || '無法讀取'}${status.latest ? `・最新：${status.latest}` : ''}`;
    const checked = status.checkedAt ? `（${new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(status.checkedAt))} 檢查）` : '';
    $('ytDlpStatus').textContent = status.updating ? '下載工具正在背景檢查或更新中…'
      : status.error ? `無法確認更新狀態：${status.error}`
      : !status.current || !status.latest ? '等待自動檢查結果；如需重試，可展開下方手動操作'
      : status.current === status.latest ? `已是最新版本 ${checked}` : `有新版可用，自動更新尚未完成；可展開下方操作重試 ${checked}`;
    if (status.updating && !$('settingsPanel').classList.contains('hidden')) {
      ytDlpStatusPollTimer = setTimeout(() => refreshYtDlpStatus(), 2000);
    }
  } catch (error) { $('ytDlpStatus').textContent = `版本讀取失敗：${error.message}`; }
}

function setupYtDlpStatus() {
  for (const [id, update] of [['btnYtDlpCheck', false], ['btnYtDlpUpdate', true]]) {
    $(id).addEventListener('click', async () => {
      $('btnYtDlpCheck').disabled = true;
      $('btnYtDlpUpdate').disabled = true;
      $('ytDlpStatus').textContent = update ? '正在更新下載工具…' : '正在檢查最新版本…';
      try {
        if (update) {
          const result = await window.api.updateYtDlp();
          await refreshYtDlpStatus();
          if (result.error || result.reason) $('ytDlpStatus').textContent = `更新未完成：${result.error || result.reason}`;
        } else await refreshYtDlpStatus(true);
      } catch (error) { $('ytDlpStatus').textContent = `檢查或更新失敗：${error.message}`; }
      finally { $('btnYtDlpCheck').disabled = false; $('btnYtDlpUpdate').disabled = false; }
    });
  }
}

// ---------- 媒體快取 ----------
function fmtBytes(b) {
  if (!b) return '0 MB';
  const mb = b / 1048576;
  return mb >= 1024 ? (mb / 1024).toFixed(2) + ' GB' : mb.toFixed(0) + ' MB';
}
async function refreshCacheSize() {
  const b = await window.api.cacheSize();
  $('cacheSize').textContent = fmtBytes(b);
}
function setupCache() {
  refreshCacheSize();
  $('btnCleanCache').addEventListener('click', async () => {
    if (!window.confirm('清除目前未使用的媒體快取？再次播放時需要重新下載。')) return;
    $('cacheMsg').textContent = '清理中…';
    const r = await window.api.cleanCache(0); // 0 表示清除所有未使用的快取。
    $('cacheMsg').textContent = `已移除 ${r.removed} 個檔案，釋放 ${fmtBytes(r.freed)}`;
    refreshCacheSize();
  });
}

async function init() {
  window.api.onReadingJoins?.(plan => {
    if (readingPlan?.date === plan.date && String(readingPlan?.joins) === String(plan.joins)) return;
    readingPlan = plan;
    const page = flowPages[flowPageIndex];
    if (flowStep === 'utmost' && !flowLoading && page?.type === 'utmost') renderFlowPageContent(page);
  });
  // 依平台套用原生風格字型與外觀。
  document.body.classList.add(window.api.platform === 'darwin' ? 'plat-mac' : 'plat-win');
  updateFlowDisplayScale();
  const { cfg: loaded, backgroundUrl } = await window.api.getConfig();
  cfg = loaded;
  applyLocalTheme();
  setupSession();
  setupCoverUpdates();
  window.api.onDevotional?.(receiveDevotional);
  cfg.fillMode = 'cover';
  const scriptureConfigChanged = normalizeScriptureConfig();
  applyCover(backgroundUrl);
  if (scriptureConfigChanged) {
    try { await window.api.setConfig(cfg); }
    catch (e) { console.warn('無法儲存校正後的經文範圍：', e); }
  }

  // 主工具列。
  $('btnSettings').addEventListener('click', () => {
    const hidden = $('settingsPanel').classList.contains('hidden');
    if (hidden) openSettings(); else closeSettings();
  });
  $('btnCloseSettings').addEventListener('click', closeSettings);
  $('btnMusic').addEventListener('click', toggleMusic);
  $('btnWorship').addEventListener('click', startWorship);
  $('btnBack').addEventListener('click', backToCover);
  $('btnFlowNext').addEventListener('click', nextFlowStep);
  $('flowPrevPage').addEventListener('click', (e) => { e.stopPropagation(); prevFlowPageOrStep(); });
  $('flowNextPage').addEventListener('click', (e) => { e.stopPropagation(); nextFlowPageOrStep('button'); });
  $('flowNextPage').addEventListener('keydown', (event) => {
    if (event.repeat && (event.key === 'Enter' || event.code === 'Space')) event.preventDefault();
  });
  $('flowHomeButton').addEventListener('click', (e) => { e.stopPropagation(); requestFlowReturnToCover('home'); });
  $('flowScreen').addEventListener('click', () => {
    if (flowStep === 'end') returnToMainCover();
  });
  setupMainToolbarHoverLifecycle();
  setupFlowFooterReveal();
  setupSettingsTextSelection();
  setupSettingsTabs();
  setupPhotoPreview();
  window.api.onWindowPointerActivity(handleWindowPointerActivity);
  window.api.onHostReadingArrow(handleHostReadingArrow);
  $('btnMin').addEventListener('click', () => window.api.minimizeWindow());
  $('btnClose').addEventListener('click', () => window.api.closeWindow());
  $('btnPasteMusic').addEventListener('click', () => pasteInto('inMusicUrl'));
  $('btnPasteWorship').addEventListener('click', () => pasteInto('inWorshipUrl'));
  $('inWorshipUrl').addEventListener('input', () => {
    manualWorshipTitleRequestToken++;
    resetWorshipRangeForUrl();
    prepareWorshipTitleDraft($('inWorshipTitle'), $('inWorshipUrl').value);
  });
  $('inWorshipUrl').addEventListener('change', () => {
    resetWorshipRangeForUrl();
    prepareWorshipTitleDraft($('inWorshipTitle'), $('inWorshipUrl').value);
  });
  $('btnScheduleNow').addEventListener('click', async event => {
    const button = event.currentTarget;
    if (button.hasAttribute('aria-busy')) return;
    const label = button.querySelector('span');
    button.setAttribute('aria-busy', 'true');
    label.textContent = '正在更新…';
    try {
      const ok = await refreshDailyReadingData({ forceRefresh: true });
      const message = ok ? '經文與靈修分享已更新' : utmostRefreshFailed
        ? '更新失敗，請查看靈修分享的提示。' : '靈修分享已更新，讀經進度待確認。';
      toast(message, ok ? 2600 : 3600);
    } catch {
      toast('更新失敗，請稍後再試。', 3600);
    } finally {
      button.removeAttribute('aria-busy');
      label.textContent = '立即更新進度';
    }
  });
  $('btnZoom').addEventListener('click', () => {
    const launchUrl = zoomLaunchUrl(cfg.zoomUrl);
    if (launchUrl) {
      window.api.openHostConsole();
      window.api.openExternal(launchUrl);
    }
    else { toast('請設定有效的 Zoom 連結'); openSettings(); }
  });
  $('btnHost').addEventListener('click', () => window.api.openHostConsole());
  $('btnPickImage').addEventListener('click', async () => {
    const p = await window.api.pickImage();
    if (p) await useImagePath(p);
  });

  ['dateAuto','dateDay','inReading','coverMaterialAuto','inMusicUrl','inWorshipUrl','inWorshipTitle','worshipStartMinutes','worshipStartSeconds','worshipEndMinutes','worshipEndSeconds','worshipFadeIn','worshipFadeOut','musicVolume','autoPlayMusic','preventLeftArrowWorship',
   'cacheKeepDays','scheduleEnabled','inScheduleUrl']
    .forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('input', onSettingsChanged);
      el.addEventListener('change', onSettingsChanged);
    });
  $('dateMonth').addEventListener('change', () => {
    syncDateDayOptions(+$('dateDay').value);
    onSettingsChanged();
  });

  // 網址輸入完成後更新媒體來源。
  $('inMusicUrl').addEventListener('change', () => {
    collectSettings();
    stopMusicImmediately();
    musicResumeOnCover = false;
    if (cfg.musicUrl) prefetch('audio');
  });
  $('inWorshipUrl').addEventListener('change', async () => {
    collectSongSettings();
    prefetch('video');
    await prefillManualWorshipTitle();
  });

  // 媒體下載進度。
  window.api.onMediaProgress(update => {
    handleMediaProgress(update);
    if (update.kind === 'video' && videoJob && sameWorshipUrl(update.url, editorSong().worshipUrl) &&
        (update.quality == null || Number(update.quality) === Number(cfg.videoQuality))) {
      $('videoStatus').textContent = mediaProgressLabel('video', update.percent, update.phase, '下載', update);
    }
  });

  setupDragDrop();
  setupWindowsCoverWindowDrag();
  setupWorshipControls();
  setupWorshipRangeEditing();
  window.api.appVersion().then(version => { $('appVer').textContent = version || '—'; }).catch(() => {});
  setupYtDlpStatus();
  setupCache();

  // 經文範圍選單。
  fillBookSelect();
  $('bkBook').addEventListener('change', () => onScriptureChange('book'));
  $('bkStartCh').addEventListener('change', () => onScriptureChange('startCh'));
  $('bkStartV').addEventListener('change', () => onScriptureChange('startV'));
  $('bkEndCh').addEventListener('change', () => onScriptureChange('endCh'));
  $('bkEndV').addEventListener('change', () => onScriptureChange('endV'));

  // 只有從設定面板外開始、也在外面結束的完整點擊才關閉面板。
  // 從輸入框拖曳選取文字後在面板外放開，不應被誤判成外部點擊。
  document.addEventListener('pointerdown', (e) => {
    settingsPointerStartedOutside = isSettingsOutsideTarget(e.target);
  }, true);
  document.addEventListener('click', (e) => {
    const shouldClose = shouldDismissSettingsFromPointer(settingsPointerStartedOutside, e.target);
    settingsPointerStartedOutside = false;
    if (shouldClose) closeSettings();
  });

  // 滑鼠、滾輪與 Escape 鍵導覽。
  window.addEventListener('mousemove', handleToolbarPointerMove);
  window.addEventListener('resize', updateFlowDisplayScale);
  window.addEventListener('resize', updatePhotoPreview);
  window.addEventListener('wheel', handleFlowWheelNavigation, { passive: false });
  window.addEventListener('keydown', handleFlowArrowNavigation);
  window.addEventListener('keydown', handleEscapeNavigation);
  window.addEventListener('focus', handleWorshipPlaybackLifecycleWake);
  window.addEventListener('focus', handleDailyReadingLifecycleWake);
  window.addEventListener('blur', resetUtmostFinishConfirmation);
  window.addEventListener('pageshow', handleWorshipPlaybackLifecycleWake);
  window.addEventListener('pageshow', handleDailyReadingLifecycleWake);
  document.addEventListener('visibilitychange', handleWorshipPlaybackLifecycleWake);
  document.addEventListener('visibilitychange', handleDailyReadingLifecycleWake);

  // 空白鍵切換目前可見媒體的播放狀態。
  window.addEventListener('keydown', handleSpacePlaybackToggle);
  showToolbar();

  // 自動日期每分鐘校正一次。
  setInterval(() => { if (cfg.dateAuto) $('dateText').textContent = systemDateMD(); }, 60000);

  // 啟動後準備背景音樂，並延後預抓敬拜影片以減少啟動負載。
  if (cfg.autoPlayMusic && cfg.musicUrl) resolveAndPlayMusic();
  else prefetch('audio');
  setTimeout(() => prefetch('video'), 8000);

  // 啟動後更新每日內容，依設定時間自動切到隔天，失敗時每分鐘重試。
  setTimeout(() => refreshDailyReadingData().catch(() => {}), 1500);
  scheduleDailyReadingRefresh();

  // 公告複製。
  $('btnAnnounce').addEventListener('click', copyAnnounce);
}

window.addEventListener('DOMContentLoaded', init);
