'use strict';

let projection = null;
let lastPage = '';
let readingSlot = 0;
let previousPick = null;
let swapping = false;
let swapFirst = null;
let prepKey = '';
let stageRoster;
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
  if (kind !== serviceKind && swapping) $('swapPick').click();
  if (kind !== serviceKind && joinSelection) $('joinPick').click();
  serviceKind = kind;
  for (const item of ['scripture','utmost']) {
    const visible = kind === item;
    $(item + 'Group').hidden = !visible;
    $(item === 'scripture' ? 'showScripture' : 'showUtmost').setAttribute('aria-pressed', String(visible));
  }
  const live = kind === 'utmost' && projection?.date === taipeiDateKey() && projection.step === 'utmost' && projection.page > 0 && !projection.rest;
  $('consoleView').classList.toggle('article-focus', live);
  $('serviceProgress').textContent = kind === 'scripture' ? '經文分段' : (live && $('readingUnit').textContent) || '朗讀分段';
  $('joinPick').hidden = kind !== 'utmost' || !currentUtmostSegments[1]?.active;
  const canJoin = currentUtmostSegments.some((part, i) => i > 0 && part.active && !selected.utmost[i - 1] && !selected.utmost[i]);
  $('joinPick').disabled = !canJoin && !joinSelection;
  $('joinPick').title = canJoin ? '選擇相鄰的空段，交給同一人連讀' : '需要至少兩個相鄰的空段';
}

function clearEdits() {
  stopJoining();
  previousPick = null;
  swapping = false;
  swapFirst = null;
  $('swapPick').setAttribute('aria-pressed', 'false');
  $('pickHint').textContent = '';
}

function rememberPick() {
  clearEdits();
  previousPick = structuredClone({ selected, activeSlots });
}

function swapCard(card) {
  if (!swapping) return false;
  const kind = card.dataset.kind;
  const i = Number(card.dataset.index);
  if (!selected[kind][i] || (swapFirst && swapFirst.kind !== kind)) {
    $('pickHint').textContent = '請選同一項目中已安排的兩位同工';
    return true;
  }
  if (!swapFirst) {
    swapFirst = { kind, i };
    const segments = kind === 'scripture' ? currentScriptureSegments : currentUtmostSegments;
    $('pickHint').textContent = '已選 ' + segments[i].label + '，再點另一個分段';
    return true;
  }
  const j = swapFirst.i;
  if (i === j) return true;
  rememberPick();
  const values = selected[kind];
  [values[i], values[j]] = [values[j], values[i]];
  renderState(currentState);
  saveAssignments();
  return true;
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

function setupConsole() {
  $('showScripture').onclick = () => showService('scripture');
  $('showUtmost').onclick = () => showService('utmost');
  // Account for live cues and updates when tabbing through a short window.
  new ResizeObserver(([entry]) => {
    document.documentElement.style.scrollPaddingTop = `${entry.target.offsetHeight + 8}px`;
  }).observe(document.querySelector('.host-clock-bar'));
  setupDisplayOption('hostTheme', value => { document.documentElement.dataset.theme = value; });
  setupDisplayOption('hostSize', updateHostDisplayScale);
  $('joinPick').onclick = () => {
    if (swapping) $('swapPick').click();
    if (joinSelection) stopJoining();
    else {
      joinSelection = [];
      $('joinPick').setAttribute('aria-pressed', 'true');
    }
    renderState(currentState);
  };
  $('swapPick').onclick = () => {
    if (joinSelection) $('joinPick').click();
    swapping = !swapping;
    swapFirst = null;
    $('swapPick').setAttribute('aria-pressed', String(swapping));
    $('pickHint').textContent = swapping ? '依序點選同一項目中的兩個分段，或再按對調取消' : '';
  };
  $('undoPick').onclick = () => {
    if (!previousPick) return;
    ({ selected, activeSlots } = previousPick);
    clearEdits();
    renderState(currentState);
    saveAssignments();
  };
  $('prepRetry').onclick = () => {
    window.hostApi.stageAction('retry');
    $('refreshButton').click();
  };
  $('stageFinish').onclick = () => window.hostApi.stageAction('finish');
  $('stageReopen').onclick = () => window.hostApi.stageAction('reopen');
  function receive(stage) {
    if (!stage) return;
    const previous = currentHostDateKey;
    const startingReading = stage.step === 'utmost' && stage.page && (!projection?.page || projection.step !== 'utmost');
    projection = stage;
    if (stage.preparationTime) DevotionalDate.configure(stage.preparationTime);
    DevotionalDate.lock(stage.locked);
    if (startingReading && stage.date === taipeiDateKey()) showService('utmost');
    if (currentState) renderState(currentState);
    if (previous && previous !== taipeiDateKey()) refreshHostDailyData().catch(() => {});
  }
  window.hostApi.onStage(receive);
  window.hostApi.stage().then(stage => { if (!projection) receive(stage); }).catch(() => {});
}

function renderPreparation(stage) {
  const state = currentState;
  const day = taipeiDateKey();
  const label = DevotionalDate.dayLabel();
  $('hostDay').textContent = (stage?.locked ? '聚會中' : label === '今天' ? '今天' : '預備聚會') + ' · ' + day.slice(5).replace('-', '/');
  $('hostDay').title = day;
  if (!stage || stage.date !== day) {
    $('prepSummary').textContent = '等待更新 ' + day + ' 的內容';
    $('prepList').replaceChildren();
    return;
  }
  const sharing = state.utmostSharing;
  const sharer = sharing?.date === day && sharing.found && sharing.sharer;
  const checks = [
    ['經文', stage.scripture || '尚未取得', !!stage.scripture],
    ['敬拜', [stage.title, stage.video].filter(Boolean).join(' · '), stage.video === '已備妥'],
    ['朗讀', stage.material?.replace(/^(自訂|靈修)教材・?/, '') || '尚未取得', !!stage.material],
    ['分享', sharer || '尚未排定', !!sharer],
    ['名單', (state.roster?.length || 0) + ' 人', !!state.roster?.length]
  ];
  if (stage.stale.length || state.stale || stage.scheduleError) {
    const time = stage.stale.find(Boolean) || state.fetchedAt;
    checks.push(['離線資料', time ? new Date(time).toLocaleString('zh-TW', {timeZone:'Asia/Taipei'}) : '請重新檢查', false]);
  }
  for (const warning of stage.warnings) checks.push(['未來七天', warning, false]);
  const issues = checks.filter(item => !item[2]);
  const key = day + '/' + issues.map(item => item[0]).join('/') + stage.rest + !!stage.locked;
  const prep = $('prep');
  if (key !== prepKey) prep.open = !stage.locked && !stage.rest && !!issues.length;
  prepKey = key;
  prep.classList.toggle('attention', !stage.rest && issues.length > 0);
  $('prepSummary').textContent = stage.rest ? stage.material : issues.length ? issues.length + ' 項待確認' : '✓ 預備完成';
  $('prepRetry').disabled = !!stage.locked;
  $('prepList').replaceChildren();
  if (!stage.rest) for (const [name, value, ok] of [...issues, ...checks.filter(item => item[2])]) {
    const row = document.createElement('div');
    row.classList.toggle('attention', !ok);
    row.textContent = (ok ? '✓ ' : '！') + name + '　' + value;
    $('prepList').append(row);
  }
}

function renderConsole(derived) {
  stageRoster = derived;
  const stage = projection?.date === taipeiDateKey() ? projection : null;
  renderPreparation(stage);
  const rest = !!stage?.rest;
  for (const group of document.querySelectorAll('.service-group, .host-actions')) group.classList.toggle('hidden', rest);
  $('undoPick').disabled = !previousPick;
  const name = (kind, i) => derived.membersById.get(selected[kind][i])?.name || '待安排';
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
  $('orderSummary').textContent = rest || !selected.scripture.some(Boolean) ? '' : '經文 ' +
    selected.scripture.map((id, i) => id ? name('scripture', i) : '＿').join(' → ');
  const kind = stage?.step;
  const reading = ['scripture','utmost'].includes(kind) && stage.page > 0 && !rest;
  const onArticle = reading && kind === 'utmost';
  $('consoleView').classList.toggle('reading-live', onArticle);
  $('stageChoices').hidden = onArticle;
  $('stageNext').hidden = onArticle;
  $('stageReopen').hidden = !stage?.recover;
  $('stageReader').hidden = !reading;
  if (!reading) { lastPage = ''; return; }
  const segments = kind === 'scripture' ? currentScriptureSegments : runs;
  const readerName = i => name(kind, segments[i].index ?? i);
  const slots = segments.map((segment, i) => {
    if (segment.active === false) return -1;
    if (kind === 'scripture') return stage.readers.includes(i + 1) ? i : -1;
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
  $('stagePage').textContent = (kind === 'scripture' ? '經文 · ' : '投影中 · ') + '第 ' + stage.page + ' / ' + stage.pages + ' 頁';
  const choices = $('stageChoices');
  choices.replaceChildren();
  for (const i of onArticle ? [] : slots) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = segments[i].label + ' ' + readerName(i);
    button.setAttribute('aria-pressed', String(i === currentIndex));
    button.onclick = () => { readingSlot = slotOf(i); renderConsole(stageRoster); choices.children[slots.indexOf(i)]?.focus({ preventScroll: true }); };
    choices.append(button);
  }
  const current = segments[currentIndex];
  const next = segments.findIndex((segment, i) => i > currentIndex && segment.active !== false);
  const continues = current && stage.page < stage.pages && (kind === 'scripture'
    ? stage.nextReader === readingSlot + 1
    : stage.nextParagraph >= current.startParagraph && stage.nextParagraph <= current.endParagraph);
  const nextKind = next >= 0 ? kind : kind === 'scripture' ? 'utmost' : null;
  const nextSlot = next >= 0 ? slotOf(next) : 0;
  const nextId = nextKind && selected[nextKind][nextSlot];
  const handoff = current && !continues && selected[kind][readingSlot] && nextId && nextId !== selected[kind][readingSlot];
  const notice = $('stageNext');
  notice.textContent = '';
  notice.removeAttribute('aria-label');
  // Mark the existing name rather than repeating it in a separate line.
  const nextButton = onArticle
    ? $('utmostAssignments').querySelector(`[data-index="${nextSlot}"] .reading-pick`)
    : choices.children[slots.indexOf(next)];
  if (handoff && nextButton) {
    nextButton.classList.add('reading-handoff');
    nextButton.setAttribute('aria-description', '接續朗讀');
  } else if (!onArticle && handoff) {
    notice.textContent = '→ ' + name(nextKind, nextSlot);
    notice.setAttribute('aria-label', `接續朗讀，${name(nextKind, nextSlot)}`);
  } else if (!onArticle && continues) {
    notice.textContent = '續讀';
    notice.setAttribute('aria-label', '下一頁續讀');
  }
  if (onArticle) {
    // A reader's assigned range can span multiple projection pages.
    const cards = [...$('utmostAssignments').children];
    const visible = cards.filter(card => {
      const part = currentUtmostSegments[Number(card.dataset.index)];
      return part.active && (!stage.paragraphs.length || stage.paragraphs.some(n => n >= part.startParagraph && n <= part.endParagraph));
    });
    const activeCards = visible.filter(card => current && Number(card.dataset.index) >= current.index && Number(card.dataset.index) <= current.last);
    for (const card of activeCards) card.setAttribute('aria-current', 'step');
    if (activeCards.length && continues) {
      const button = activeCards.at(-1).querySelector('.reading-pick');
      button.classList.add('reading-continues');
      button.setAttribute('aria-description', '下一頁續讀');
    }
  }
  $('stageFinish').hidden = kind !== 'utmost' || stage.page !== stage.pages;
}

