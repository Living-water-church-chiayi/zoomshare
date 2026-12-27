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

function showService(kind) {
  if (kind !== serviceKind && swapping) $('swapPick').click();
  serviceKind = kind;
  for (const item of ['scripture','utmost']) {
    const visible = kind === item;
    $(item + 'Group').hidden = !visible;
    $(item === 'scripture' ? 'showScripture' : 'showUtmost').setAttribute('aria-pressed', String(visible));
  }
  $('serviceProgress').textContent = kind === 'scripture' ? '經文分段' : '朗讀分段';
}

function clearEdits() {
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
  $('swapPick').onclick = () => {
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
    projection = stage;
    if (stage.preparationTime) DevotionalDate.configure(stage.preparationTime);
    DevotionalDate.lock(stage.locked);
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
  const order = [];
  for (const kind of ['scripture', 'utmost']) {
    const segments = kind === 'scripture' ? currentScriptureSegments : currentUtmostSegments;
    const slots = segments.flatMap((s, i) => s.active === false ? [] : [selected[kind][i]]);
    $(kind + 'Count').textContent = slots.length ? `${slots.filter(Boolean).length} / ${slots.length}` : '';
    if (selected[kind].some(Boolean)) order.push((kind === 'scripture' ? '經文 ' : $('utmostServiceTitle').textContent + ' ') +
      selected[kind].map((id, i) => id ? name(kind, i) : '＿').join(' → '));
  }
  showService(serviceKind);
  $('orderSummary').textContent = rest ? '' : order.join('\n');
  const kind = stage?.step;
  const reading = ['scripture','utmost'].includes(kind) && stage.page > 0 && !rest;
  $('stageReopen').hidden = !stage?.recover;
  $('stageReader').hidden = !reading;
  if (!reading) { lastPage = ''; return; }
  const segments = kind === 'scripture' ? currentScriptureSegments : currentUtmostSegments;
  const slots = segments.map((segment, i) => {
    if (segment.active === false) return -1;
    if (kind === 'scripture') return stage.readers.includes(i + 1) ? i : -1;
    if (stage.paragraphs.length && !stage.paragraphs.some(n => n >= segment.startParagraph && n <= segment.endParagraph)) return -1;
    return i;
  }).filter(i => i >= 0);
  const page = stage.date + '/' + kind + '/' + stage.page;
  if (page !== lastPage || !slots.includes(readingSlot)) readingSlot = slots[0];
  lastPage = page;
  const book = $('utmostServiceTitle').textContent;
  $('stagePage').textContent = (kind === 'scripture' ? '經文' : book) + ' · 第 ' + stage.page + ' / ' + stage.pages + ' 頁';
  const choices = $('stageChoices');
  choices.replaceChildren();
  for (const i of slots) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = segments[i].label + ' ' + name(kind, i);
    button.setAttribute('aria-pressed', String(i === readingSlot));
    button.onclick = () => { readingSlot = i; renderConsole(stageRoster); choices.children[slots.indexOf(i)]?.focus({ preventScroll: true }); };
    choices.append(button);
  }
  const current = segments[readingSlot];
  const next = segments.findIndex((segment, i) => i > readingSlot && segment.active !== false);
  const continues = current && stage.page < stage.pages && (kind === 'scripture'
    ? stage.nextReader === readingSlot + 1
    : stage.nextParagraph >= current.startParagraph && stage.nextParagraph <= current.endParagraph);
  let after;
  if (continues) {
    after = '下一頁續讀';
  } else if (next >= 0 && slots.includes(next)) {
    after = selected[kind][next] ? '接著由 ' + name(kind, next) + ' 朗讀' : '下一段待安排';
  } else if (next >= 0) {
    after = '接著讀 ' + segments[next].label + ' · ' + name(kind, next);
  } else if (kind === 'scripture') {
    after = '接著讀' + book + ' · ' + name('utmost', 0);
  } else {
    after = stage.page === stage.pages ? '最後一頁' : '下一頁續讀';
  }
  $('stageNext').textContent = current ? after : '等待分段';
  $('stageFinish').hidden = kind !== 'utmost' || stage.page !== stage.pages;
}

