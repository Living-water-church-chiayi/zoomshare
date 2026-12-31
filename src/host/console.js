'use strict';

let projection = null;
let lastPage = '';
let readingSlot = 0;
const undoPicks = [];
const redoPicks = [];
let readerDrag = null;
let serviceKind = 'scripture';
let joinSelection = null;

function pendingRange() {
  if (!joinSelection?.length) return null;
  return readingRange(currentUtmostSegments, Math.min(...joinSelection), Math.max(...joinSelection));
}

function selectForReading(index) {
  const range = joinSelection.length ? [joinSelection[0], index] : [index];
  const from = Math.min(...range), to = Math.max(...range);
  if (currentUtmostSegments.slice(from, to + 1).some((part, i) => !part.active || selected.utmost[from + i])) {
    joinSelection = joinSelection.slice(0, 1);
    renderState(currentState);
    $('pickHint').textContent = '請選相鄰的空段，已安排的段落會保留';
    return;
  }
  joinSelection = range;
  renderState(currentState);
}

function stopJoining() {
  if (!joinSelection) return;
  joinSelection = null;
  $('joinPick').setAttribute('aria-pressed', 'false');
  $('pickHint').textContent = '';
}

function showService(kind) {
  if (kind !== serviceKind) cancelReaderDrag();
  if (kind !== serviceKind && joinSelection) $('joinPick').click();
  serviceKind = kind;
  for (const item of ['scripture','utmost']) {
    const visible = kind === item;
    $(item + 'Group').hidden = !visible;
    $(item === 'scripture' ? 'showScripture' : 'showUtmost').setAttribute('aria-pressed', String(visible));
  }
  const live = projection?.date === taipeiDateKey() && projection.step === kind && projection.page > 0 && !projection.rest;
  $('consoleView').classList.toggle('article-focus', live);
  $('serviceProgress').textContent = kind === 'scripture' ? '經文分段' : (live && $('readingUnit').textContent) || '朗讀分段';
  $('joinPick').hidden = kind !== 'utmost' || !currentUtmostSegments[1]?.active;
  const canJoin = currentUtmostSegments.some((part, i) => i > 0 && part.active && !selected.utmost[i - 1] && !selected.utmost[i]);
  $('joinPick').disabled = !canJoin && !joinSelection;
  $('joinPick').title = canJoin ? '選擇相鄰的空段，交給同一人連讀' : '需要至少兩個相鄰的空段';
}

function clearEdits() {
  stopJoining();
  cancelReaderDrag();
  undoPicks.length = redoPicks.length = 0;
  $('pickHint').textContent = '';
}

function pickSnapshot() {
  return structuredClone({ selected, activeSlots, serviceKind });
}

function rememberPick() {
  stopJoining();
  $('pickHint').textContent = '';
  undoPicks.push(pickSnapshot());
  if (undoPicks.length > 100) undoPicks.shift();
  redoPicks.length = 0;
}

function restorePick(from, to) {
  if (!from.length || projection?.rest) return;
  cancelReaderDrag();
  stopJoining();
  const entry = from.pop();
  to.push({ ...pickSnapshot(), serviceKind: entry.serviceKind });
  ({ selected, activeSlots } = entry);
  $('pickHint').textContent = '';
  showService(entry.serviceKind);
  renderState(currentState);
  saveAssignments();
}

function readerRange(kind, index) {
  if (!selected[kind][index]) return null;
  if (kind === 'scripture') return { index, last: index };
  return readingRuns(currentUtmostSegments, readingJoins(selected.utmost))
    .find(range => index >= range.index && index <= range.last);
}

function exchangeReaders(kind, source, target) {
  const a = readerRange(kind, source), b = readerRange(kind, target);
  const values = selected[kind];
  if (!a || !b || values[source] === values[target] || joinSelection) return;
  // Exchange the names on two complete runs, keeping the original breaks intact.
  const next = values.slice();
  next.fill(values[source], b.index, b.last + 1);
  next.fill(values[target], a.index, a.last + 1);
  if (kind === 'utmost') {
    const joins = readingJoins(values);
    if (readingJoins(next).some((joined, i) => joined !== joins[i])) {
      $('pickHint').textContent = '對調後同一人會接連兩段，已保留原來的分段。';
      return;
    }
  }
  rememberPick();
  selected[kind] = next;
  renderState(currentState);
  saveAssignments();
}

function cancelReaderDrag() {
  if (!readerDrag) return;
  clearTimeout(readerDrag.timer);
  readerDrag.badge?.remove();
  for (const el of document.querySelectorAll('.swap-source, .swap-target')) el.classList.remove('swap-source', 'swap-target');
  readerDrag = null;
}

function setupReaderDrag(grid) {
  const mark = (range, className) => {
    for (const card of grid.children) {
      const i = Number(card.dataset.index);
      card.classList.toggle(className, !!range && i >= range.index && i <= range.last);
    }
  };
  function move(event) {
    const drag = readerDrag;
    if (!drag || drag.id !== event.pointerId || drag.grid !== grid) return;
    const { clientX: x, clientY: y } = event;
    if (!drag.badge) {
      if (event.type === 'pointermove' && Math.hypot(x - drag.x, y - drag.y) < 6) return;
      if (!grid.hasPointerCapture(drag.id)) return cancelReaderDrag();
      drag.badge = document.createElement('div');
      drag.badge.className = 'dragged-name';
      drag.badge.textContent = drag.name;
      drag.badge.setAttribute('aria-hidden', 'true');
      $('consoleView').append(drag.badge);
      mark(readerRange(drag.kind, drag.index), 'swap-source');
    }
    drag.badge.style.left = `${Math.max(0, Math.min(x - drag.badge.offsetWidth / 2, innerWidth - drag.badge.offsetWidth))}px`;
    drag.badge.style.top = `${Math.max(0, y - drag.badge.offsetHeight - 10)}px`;
    const card = document.elementFromPoint(x, y)?.closest('.reading-card');
    const target = card?.parentElement === grid ? Number(card.dataset.index) : -1;
    drag.target = selected[drag.kind][target] !== drag.member ? target : -1;
    mark(readerRange(drag.kind, drag.target), 'swap-target');
  }
  grid.addEventListener('pointerdown', event => {
    const button = event.target.closest('.reading-pick.can-swap');
    if (!button || !event.isPrimary || event.button !== 0 || joinSelection) return;
    const card = button.closest('.reading-card');
    const kind = card.dataset.kind, index = Number(card.dataset.index);
    cancelReaderDrag();
    readerDrag = { grid, kind, index, member: selected[kind][index], name: button.textContent,
      id: event.pointerId, x: event.clientX, y: event.clientY, target: -1 };
    grid.setPointerCapture(event.pointerId);
    readerDrag.timer = setTimeout(() => { if (readerDrag && !readerDrag.badge) move(event); }, 350);
  });
  grid.addEventListener('pointermove', move);
  grid.addEventListener('pointerup', event => {
    const drag = readerDrag;
    if (drag?.grid !== grid || drag.id !== event.pointerId) return;
    if (drag.badge) move(event);
    cancelReaderDrag();
    if (drag.member !== selected[drag.kind][drag.index]) return;
    if (drag.badge) exchangeReaders(drag.kind, drag.index, drag.target);
    // Capture sends the native click to the grid. Forward a normal tap to the name.
    else grid.querySelector(`[data-index="${drag.index}"] .reading-pick`)?.click();
  });
  grid.addEventListener('lostpointercapture', () => { if (readerDrag?.grid === grid) cancelReaderDrag(); });
  grid.addEventListener('keydown', event => {
    if (!event.altKey || !['ArrowUp','ArrowDown'].includes(event.key) || !event.target.matches('.can-swap')) return;
    event.preventDefault();
    const { kind, index } = event.target.closest('.reading-card').dataset;
    const range = readerRange(kind, Number(index));
    const target = event.key === 'ArrowUp' ? range.index - 1 : range.last + 1;
    exchangeReaders(kind, Number(index), target);
    grid.querySelector(`[data-index="${target}"] .can-swap`)?.focus();
  });
}

function setupDisplayOption(id, apply) {
  const select = $(id);
  try {
    const saved = localStorage.getItem(id);
    if (Array.from(select.options).some(option => option.value === saved)) select.value = saved;
  } catch { /* Use the default when local preferences are unavailable. */ }
  apply(select.value);
  select.onchange = () => {
    apply(select.value);
    try { localStorage.setItem(id, select.value); } catch { /* Keep the change for this session. */ }
  };
}

function setupCandidateList(kind) {
  const list = $(kind + 'EligibleList');
  const group = $(kind + 'Group');
  const more = $('moreCandidates');
  const count = group.querySelector('.candidate-count');
  const grid = $(kind + 'Assignments');
  let lastSlot, lastHeight;
  function below() {
    if (list.scrollHeight - list.clientHeight - list.scrollTop <= 1) return [];
    const bottom = list.getBoundingClientRect().bottom;
    return [...list.children].filter(item => item.getBoundingClientRect().bottom > bottom + 1);
  }
  function updateHint() {
    if (group.hidden) return;
    const remaining = below().length;
    more.hidden = !remaining;
    const hint = `下方還有 ${remaining} 位`;
    if (remaining && more.textContent !== hint) more.textContent = hint;
  }
  function fit() {
    if (!list.clientWidth) return;
    const total = list.querySelectorAll('.candidate-button').length;
    const label = total ? `${total} 位` : '';
    if (count.textContent !== label) count.textContent = label;
    // Use the list's normal position in the document, so scrolling down to
    // settings doesn't expand the list and push those controls out of reach.
    const top = list.getBoundingClientRect().top;
    const budget = innerHeight - (top + window.scrollY) - $('hostMore').offsetHeight - 12 + grid.offsetHeight;
    // Three columns, up to three complete rows. Measure wrapped names at the
    // selected type size before dividing space between the two lists.
    const bottoms = [...list.children].map(item => item.getBoundingClientRect().bottom - top + list.scrollTop + 3);
    const minimum = Math.ceil(bottoms[Math.min(8, bottoms.length - 1)] || 0);
    const cap = Math.max(36, Math.floor(budget - minimum));
    const gridTop = grid.getBoundingClientRect().top;
    const ends = [...grid.children].map(card => card.getBoundingClientRect().bottom - gridTop + grid.scrollTop);
    const heightLimit = Math.ceil(ends.findLast(end => end <= cap) || cap);
    grid.style.maxHeight = heightLimit + 'px';
    const slot = grid.querySelector('.active');
    if (slot && (slot.dataset.index !== lastSlot || heightLimit !== lastHeight)) {
      const box = grid.getBoundingClientRect();
      const rect = slot.getBoundingClientRect();
      if (rect.bottom > box.bottom) grid.scrollTop += rect.bottom - box.bottom;
      else if (rect.top < box.top) grid.scrollTop += rect.top - box.top;
    }
    lastSlot = slot?.dataset.index;
    lastHeight = heightLimit;
    const limit = Math.max(minimum, budget - grid.offsetHeight);
    let height = 0;
    for (const bottom of bottoms) {
      if (bottom > limit) break;
      height = bottom;
    }
    list.style.setProperty('--list-height', `${Math.ceil(height || limit)}px`);
    more.setAttribute('aria-controls', list.id);
    more.onclick = showNext;
    updateHint();
  }
  function showNext() {
    const next = below()[0];
    if (!next) return;
    list.scrollTop += next.getBoundingClientRect().top - list.getBoundingClientRect().top - 3;
    if (!next.disabled) next.focus({ preventScroll: true });
    updateHint();
  }
  list.addEventListener('scroll', updateHint, { passive: true });
  const observer = new ResizeObserver(fit);
  for (const node of document.querySelectorAll('.host-clock-bar, .host-actions, #notice, #pickHint')) observer.observe(node);
  observer.observe(group.querySelector('.assignment-group h3'));
  observer.observe(group.querySelector('.eligible-group h3'));
  const changes = new MutationObserver(fit);
  changes.observe(list, { childList: true });
  changes.observe(grid, { childList: true });
  window.addEventListener('resize', fit);
}

function setupHostOptions() {
  const toggle = $('hostMore');
  const panel = $('hostOptions');
  function expand(open) {
    toggle.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
    if (open) panel.scrollIntoView({ block: 'nearest' });
    else panel.querySelectorAll('details[open]').forEach(details => { details.open = false; });
  }
  toggle.onclick = () => expand(panel.hidden);
  for (const details of panel.querySelectorAll('details')) {
    details.addEventListener('toggle', () => {
      if (details.open) details.scrollIntoView({ block: 'nearest' });
    });
  }
  $('consoleView').addEventListener('keydown', event => {
    if (panel.hidden || event.key !== 'Escape' || event.defaultPrevented ||
        (event.target !== toggle && !panel.contains(event.target))) return;
    expand(false);
    toggle.focus();
  });
}

function setupConsole() {
  setupHostOptions();
  for (const kind of ['scripture', 'utmost']) setupCandidateList(kind);
  $('showScripture').onclick = () => showService('scripture');
  $('showUtmost').onclick = () => showService('utmost');
  // Account for live cues and updates when tabbing through a short window.
  new ResizeObserver(([entry]) => {
    document.documentElement.style.scrollPaddingTop = `${entry.target.offsetHeight + 8}px`;
    document.documentElement.style.setProperty('--clock-height', `${entry.target.offsetHeight}px`);
  }).observe(document.querySelector('.host-clock-bar'));
  setupDisplayOption('hostTheme', value => { document.documentElement.dataset.theme = value; });
  setupDisplayOption('hostSize', updateHostDisplayScale);
  for (const grid of document.querySelectorAll('.assignment-grid')) setupReaderDrag(grid);
  window.addEventListener('blur', cancelReaderDrag);
  $('joinPick').onclick = () => {
    cancelReaderDrag();
    if (joinSelection) stopJoining();
    else {
      joinSelection = [];
      $('joinPick').setAttribute('aria-pressed', 'true');
    }
    renderState(currentState);
  };
  const mac = window.hostApi.platform === 'darwin';
  $('undoPick').title = mac ? '復原 (⌘Z)' : '復原 (Ctrl+Z)';
  $('redoPick').title = mac ? '重做 (⇧⌘Z)' : '重做 (Ctrl+Shift+Z 或 Ctrl+Y)';
  $('undoPick').onclick = () => restorePick(undoPicks, redoPicks);
  $('redoPick').onclick = () => restorePick(redoPicks, undoPicks);
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') cancelReaderDrag();
    if (event.defaultPrevented || event.isComposing || event.altKey || !(event.metaKey || event.ctrlKey) ||
        $('consoleView').classList.contains('hidden') || event.target.isContentEditable ||
        event.target.closest?.('input, textarea, select, [role="textbox"]')) return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && !(key === 'y' && event.ctrlKey && !event.shiftKey)) return;
    event.preventDefault();
    $(event.shiftKey || key === 'y' ? 'redoPick' : 'undoPick').click();
  });
  $('stageReopen').onclick = () => window.hostApi.stageAction('reopen');
  function receive(stage) {
    if (!stage) return;
    const previous = currentHostDateKey;
    const startingReading = ['scripture','utmost'].includes(stage.step) && stage.page && (!projection?.page || projection.step !== stage.step);
    projection = stage;
    if (stage.preparationTime) DevotionalDate.configure(stage.preparationTime);
    DevotionalDate.lock(stage.locked);
    if (startingReading && stage.date === taipeiDateKey()) showService(stage.step);
    if (currentState) renderState(currentState);
    if (previous && previous !== taipeiDateKey()) refreshHostDailyData().catch(() => {});
  }
  window.hostApi.onStage(receive);
  window.hostApi.stage().then(stage => { if (!projection) receive(stage); }).catch(() => {});
}

function renderHostDay(stage) {
  const day = taipeiDateKey();
  const label = DevotionalDate.dayLabel();
  $('hostDay').textContent = (stage?.locked ? '聚會中' : label === '今天' ? '今天' : '預備聚會') + ' · ' + day.slice(5).replace('-', '/');
  $('hostDay').title = day;
}

function slotOnPage(stage, index) {
  if (stage.step === 'scripture' || stage.readers?.length) return stage.readers.includes(index + 1);
  const part = currentUtmostSegments[index];
  return part.active && (!stage.paragraphs.length || stage.paragraphs.some(n => n >= part.startParagraph && n <= part.endParagraph));
}

function renderConsole() {
  const stage = projection?.date === taipeiDateKey() ? projection : null;
  renderHostDay(stage);
  const rest = !!stage?.rest;
  for (const group of document.querySelectorAll('.service-group, .host-actions')) group.classList.toggle('hidden', rest);
  $('undoPick').disabled = !undoPicks.length || rest;
  $('redoPick').disabled = !redoPicks.length || rest;
  const runs = readingRuns(currentUtmostSegments, readingJoins(selected.utmost));
  if (joinSelection) {
    const range = pendingRange();
    $('pickHint').textContent = !range ? '點選連讀的起點和終點，再選同工'
      : range.index === range.last ? '再點一段，選到的範圍會一起安排' : '已選好連讀範圍，請點一個姓名';
  }
  for (const kind of ['scripture', 'utmost']) {
    const segments = kind === 'scripture' ? currentScriptureSegments : currentUtmostSegments;
    const slots = segments.flatMap((s, i) => s.active === false ? [] : [selected[kind][i]]);
    $(kind + 'Count').textContent = slots.length ? `${slots.filter(Boolean).length} / ${slots.length}` : '';
  }
  showService(serviceKind);
  const kind = stage?.step;
  const reading = ['scripture','utmost'].includes(kind) && stage.page > 0 && !rest;
  $('stageReopen').hidden = !stage?.recover;
  if (!reading) { lastPage = ''; return; }
  const segments = kind === 'scripture' ? currentScriptureSegments : runs;
  const slots = segments.map((segment, i) => {
    if (segment.active === false) return -1;
    if (kind === 'scripture') return slotOnPage(stage, i) ? i : -1;
    if (stage.readers?.length) return stage.readers.some(n => n > segment.index && n <= segment.last + 1) ? i : -1;
    if (stage.paragraphs.length && !stage.paragraphs.some(n => n >= segment.startParagraph && n <= segment.endParagraph)) return -1;
    return i;
  }).filter(i => i >= 0);
  const page = stage.date + '/' + kind + '/' + stage.page;
  // Remember the original slot, not the position of a button that can disappear on undo.
  const slotOf = i => segments[i].index ?? i;
  const active = page === lastPage ? slots.find(i => readingSlot >= slotOf(i) && readingSlot <= (segments[i].last ?? i)) : undefined;
  const currentIndex = active ?? slots[0];
  if (currentIndex !== undefined) readingSlot = slotOf(currentIndex);
  lastPage = page;
  const current = segments[currentIndex];
  const continues = current && stage.page < stage.pages && (stage.nextReader
    ? stage.nextReader > readingSlot && stage.nextReader <= (current.last ?? readingSlot) + 1
    : stage.nextParagraph >= current.startParagraph && stage.nextParagraph <= current.endParagraph);
  if (current) {
    const cards = $(kind + 'Assignments');
    const activeCards = [...cards.children].filter(card => {
      const i = Number(card.dataset.index);
      return i >= readingSlot && i <= (current.last ?? readingSlot) && slotOnPage(stage, i);
    });
    for (const card of activeCards) card.setAttribute('aria-current', 'step');
    if (activeCards.length && continues) {
      const button = activeCards.at(-1).querySelector('.reading-pick');
      button.classList.add('reading-continues');
      button.setAttribute('aria-description', '下一頁續讀');
    }
  }
}

