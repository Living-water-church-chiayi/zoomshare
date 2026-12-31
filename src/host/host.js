'use strict';

const $ = (id) => document.getElementById(id);
const { buildRosterMatcher, deriveRosterPresence, matchRosterMemberIds, readingCandidates, compareReadingPriority, defaultFullTimeMemberIds } = window.PresenceShared;
const { normalizeAssignment, scriptureSegments, utmostParagraphSegments, manualParagraphSegments, utmostReadingSegments,
  readingJoins, readingRange, readingRuns } = window.AssignmentShared;

let currentState = null;
let currentMeetingUuid = '';
let selected = { scripture: [], utmost: [] };
let activeSlots = { scripture: 0, utmost: 0 };
let currentScriptureSegments = [];
let currentUtmostSegments = utmostParagraphSegments('', 4);
let materialName = '竭誠獻上';
let materialError = '';
let currentScriptureConfig = null;
let assignmentsHydrated = false;
let previousOnlineMemberIds = new Set();
let currentHostDateKey = '';
let hostRefreshPromise = null;
const HOST_LAYOUT_WIDTH = 460;
const HOST_LAYOUT_HEIGHT = 760;
const HOST_DISPLAY_SCALE_MIN = 0.76;

function updateHostDisplayScale() {
  const viewportWidth = Math.max(1, Number(window.innerWidth) || HOST_LAYOUT_WIDTH);
  const viewportHeight = Math.max(1, Number(window.innerHeight) || HOST_LAYOUT_HEIGHT);
  const scale = Math.max(
    HOST_DISPLAY_SCALE_MIN,
    Math.min(1, Math.min(viewportWidth / HOST_LAYOUT_WIDTH, viewportHeight / HOST_LAYOUT_HEIGHT))
  );
  document.documentElement.style.setProperty('--host-display-scale', (scale * Number($('hostSize')?.value || 1)).toFixed(6));
  return scale;
}

function setHidden(element, hidden) {
  element.classList.toggle('hidden', hidden);
}

function connectionPresentation(connection) {
  if (connection === 'connected') return { text: '已連線', className: 'connected' };
  if (connection === 'connecting') return { text: '連線中', className: '' };
  if (connection === 'error') return { text: '需要處理', className: 'error' };
  return { text: '目前離線', className: 'error' };
}

function showNotice(message) {
  const notice = $('notice');
  notice.textContent = message;
  setHidden(notice, !message);
}

function formatShortDate(value) {
  const match = String(value || '').match(/^\d{4}-(\d{2})-(\d{2})$/);
  return match ? `${Number(match[1])} 月 ${Number(match[2])} 日` : String(value || '');
}

function taipeiDateKey(now = new Date()) {
  return DevotionalDate.dateKey(now);
}

function resetDailyAssignments() {
  clearEdits();
  selected = { scripture: [], utmost: [] };
  activeSlots = { scripture: 0, utmost: 0 };
  assignmentsHydrated = false;
  previousOnlineMemberIds = new Set();
}

function ensureCurrentHostDate() {
  const today = taipeiDateKey();
  if (currentHostDateKey && currentHostDateKey !== today) {
    resetDailyAssignments();
    currentUtmostSegments = utmostParagraphSegments('');
    setReadingTitle(null);
    materialError = '';
  }
  currentHostDateKey = today;
  return today;
}

function friendlySyncError(value) {
  const message = String(value || '').trim();
  if (/unauthorized/i.test(message)) return '雲端服務名單授權失效；今日排班仍會另外更新。';
  return message;
}

function validScriptureConfig(value) {
  if (!value || typeof value !== 'object') return null;
  const config = {
    date: String(value.date || ''),
    scheduleEnabled: value.scheduleEnabled !== false,
    book: String(value.book || '').trim(),
    startCh: Number(value.startCh),
    startV: Number(value.startV),
    endCh: Number(value.endCh),
    endV: Number(value.endV)
  };
  if (!config.book || ![config.startCh, config.startV, config.endCh, config.endV].every(Number.isInteger)) return null;
  if (config.startCh < 1 || config.startV < 1 || config.endCh < config.startCh) return null;
  return config;
}

function scriptureReference(value) {
  const row = value && value.row ? value.row : value;
  if (!row || !row.book) return '';
  const end = Number(row.startCh) === Number(row.endCh) ? String(row.endV) : `${row.endCh}:${row.endV}`;
  return `${row.book} ${row.startCh}:${row.startV}–${end}`;
}

function scriptureSegmentSummary(segments) {
  return segments.length && segments.every((segment) => segment.count > 0)
    ? `${segments.length} 人較合適`
    : '無法確認分段・請更新今日進度';
}

function readingStatsForSelection(state, today) {
  const stats = state.assignmentStats?.date === today ? state.assignmentStats : {};
  // Replace the saved picks with the ones on screen. Like the service, count
  // a person once per role, even when they read several consecutive passages.
  const counted = state.localTrial ? {} : stats.countedAssignment ?? stats.currentAssignment;
  const changes = new Map();
  for (const kind of ['scripture', 'utmost']) {
    for (const id of new Set(counted?.[kind])) if (id) changes.set(id, (changes.get(id) || 0) - 1);
    for (const id of new Set(selected[kind])) if (id) changes.set(id, (changes.get(id) || 0) + 1);
  }
  return memberId => {
    const member = stats.memberStats?.[memberId];
    return {
      readYesterday: !!member?.readYesterday,
      totalCount: Math.max(0, (member?.totalCount || 0) + (changes.get(String(memberId)) || 0))
    };
  };
}

function sharingLabels(name) {
  return String(name).split(/[、,，/／+＋&＆]|(?:\s*[及和]\s*)/).map(value => value.trim()).filter(Boolean);
}

function todaySharerMemberIds() {
  const sharing = currentState && currentState.utmostSharing;
  if (!sharing || sharing.date !== taipeiDateKey() || !sharing.found || !sharing.sharer) return new Set();
  const matcher = buildRosterMatcher(currentState.roster || []);
  const memberIds = new Set();
  for (const memberId of matchRosterMemberIds(matcher, sharing.sharer)) memberIds.add(String(memberId));
  for (const label of sharingLabels(sharing.sharer)) {
    for (const memberId of matchRosterMemberIds(matcher, label)) memberIds.add(String(memberId));
  }
  return memberIds;
}

function hostRoster(state) {
  const defaults = defaultFullTimeMemberIds(state.roster || []);
  return (state.roster || []).map((member) => ({
    ...member,
    isFullTime: defaults.has(String(member.memberId))
  }));
}

function eligibleCandidates(kind, derived) {
  return readingCandidates(kind, derived, todaySharerMemberIds(), selected.scripture.filter(Boolean));
}

function pruneExcludedSelections() {
  const excluded = todaySharerMemberIds();
  let changed = false;
  for (const kind of ['scripture', 'utmost']) selected[kind] = selected[kind].map((id) => {
    if (!excluded.has(id)) return id;
    changed = true;
    return '';
  });
  return changed;
}

function updateHostClock() {
  const now = new Date();
  const clock = $('hostClock');
  clock.dateTime = now.toISOString();
  clock.textContent = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).format(now);
}

function renderWorshipCountdown(state) {
  const panel = $('hostWorshipCountdown');
  setHidden(panel, !state || !state.active);
  if (!state || !state.active) return;
  panel.dataset.tone = state.tone;
  const seconds = state.marker ? state.markerSeconds : state.remainingSeconds;
  $('hostWorshipRemaining').textContent = seconds === null ? '準備中' : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  if (state.marker) {
    $('hostWorshipLabel').textContent = state.marker === 'in' ? '起點預覽 IN' : '終點預覽 OUT';
    $('hostWorshipHint').textContent = '已暫停，播放時從起點開始';
    return;
  }
  if (state.trial) {
    $('hostWorshipLabel').textContent = state.trial === 'in' ? '試聽開頭' : '試聽結尾';
    $('hostWorshipHint').textContent = '結束後自動暫停';
    return;
  }
  $('hostWorshipLabel').textContent = state.paused && seconds !== null ? '敬拜倒數・已暫停' : '敬拜倒數';
  $('hostWorshipHint').textContent = state.preview ? '範圍外預覽・至設定出點' : '至設定出點';
}

function updateAssignmentSegments(scriptureSource) {
  currentScriptureSegments = scriptureSegments(scriptureSource, window.BIBLE);
  if (!currentScriptureSegments.length) {
    const slotCount = Math.max(1, normalizeAssignment(selected).scripture.length);
    currentScriptureSegments = Array.from({ length: slotCount }, () => ({ label: '今日經文範圍待確認', count: 0, active: true }));
  }
  selected.scripture = currentScriptureSegments.map((_segment, index) => String(selected.scripture[index] || ''));
  selected.utmost = currentUtmostSegments.map((_segment, index) => String(selected.utmost[index] || ''));
  if (activeSlots.scripture >= selected.scripture.length) activeSlots.scripture = 0;
  if (activeSlots.utmost >= selected.utmost.length ||
      (currentUtmostSegments[0]?.active &&
       !currentUtmostSegments[activeSlots.utmost]?.active)) activeSlots.utmost = 0;
}

function hydrateAssignments(state) {
  if (assignmentsHydrated || !state || !state.assignmentStats) return;
  if (state.assignmentStats.date !== taipeiDateKey()) return;
  const saved = state.assignmentStats.currentAssignment || {};
  selected.scripture = Array.isArray(saved.scripture) ? saved.scripture.slice() : [];
  selected.utmost = Array.isArray(saved.utmost) ? saved.utmost.slice() : [];
  assignmentsHydrated = true;
}

function renderTodaySharing(state, derived) {
  const sharing = state.utmostSharing || {};
  const today = taipeiDateKey();
  let name = sharing.sharer;
  let note = '';
  let offline = false;
  let missing = false;
  if (sharing.date !== today) {
    name = '排班資料尚未更新';
    note = sharing.date ? `目前資料：${formatShortDate(sharing.date)}` : '';
  } else if (!sharing.found || !name) {
    name = sharing.error ? '排班表暫時讀取失敗' : '今天沒有排定分享者';
    if (sharing.next?.date > today) note = `下一次：${formatShortDate(sharing.next.date)}・${sharing.next.sharer}`;
  } else if (!state.stale && !sharing.error && state.connection === 'connected' && state.snapshot?.status === 'active') {
    // Reuse the roster's Zoom aliases and shared accounts, regardless of reading eligibility.
    const ids = [...todaySharerMemberIds()];
    const online = new Set(derived.onlineMembers.map(member => String(member.memberId)));
    const absent = ids.filter(id => !online.has(id));
    missing = absent.length > 0;
    // Do not mark a whole group absent if only some names could be matched.
    const complete = ids.length >= sharingLabels(name).length || ids.some(id => {
      const member = derived.membersById.get(id);
      return [member.name, ...(member.aliases || [])].includes(name);
    });
    offline = missing && absent.length === ids.length && complete;
    if (missing) note = offline ? '不在線' : absent.map(id => derived.membersById.get(id).name).join('、') + '不在線';
  }
  const person = $('todaySharingName');
  const hint = $('todaySharingNext');
  person.classList.toggle('offline', offline);
  hint.classList.toggle('offline', missing);
  // Avoid re-announcing a steady status on every Zoom roster refresh.
  if (person.textContent !== name) person.textContent = name;
  if (hint.textContent !== note) hint.textContent = note;
}

function renderAssignmentCards(kind, segments, derived) {
  const { assignmentStats } = derived;
  const container = $(kind === 'scripture' ? 'scriptureAssignments' : 'utmostAssignments');
  const focused = container.contains(document.activeElement) ? document.activeElement : null;
  const focusedIndex = focused?.closest('.assignment-card')?.dataset.index;
  const action = ['.clear-assignment', '.replace-reader'].find(selector => focused?.matches(selector));
  container.replaceChildren();
  const values = selected[kind];
  const joining = kind === 'utmost' && joinSelection;
  const pending = joining && pendingRange();
  segments.forEach((segment, index) => {
    const memberId = String(values[index] || '');
    // Keep a saved name accessible for clearing if the article has changed.
    if (kind === 'utmost' && segments[0]?.active && !segment.active && !memberId) return;
    const member = memberId ? derived.membersById.get(memberId) : null;
    const online = member && derived.onlineMembers.some((item) => String(item.memberId) === memberId);
    const card = document.createElement('article');
    card.className = 'assignment-card';
    card.dataset.kind = kind;
    card.dataset.index = String(index);
    const active = joining ? !!pending && index >= pending.index && index <= pending.last : activeSlots[kind] === index;
    const trigger = document.createElement('button');
    trigger.tabIndex = 0;
    trigger.setAttribute('role', 'button');
    trigger.setAttribute('aria-pressed', String(active));
    card.addEventListener('keydown', event => {
      if (event.target !== trigger || !['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      card.click();
      const current = container.querySelector(`[data-index="${index}"]`);
      (current?.querySelector('.reading-pick') || current)?.focus({ preventScroll: true });
    });
    if (active) card.classList.add('active');
    if (member && !online) {
      card.classList.add('offline');
      const replacement = eligibleCandidates(kind, derived)
        .filter(item => !selected[kind].includes(String(item.memberId)) && !assignmentStats(String(item.memberId)).readYesterday)
        .sort((a,b) => compareReadingPriority(a,b,assignmentStats))[0];
      if (replacement && segment.active !== false && !joining) {
        const replace = document.createElement('button');
        replace.type = 'button';
        replace.className = 'replace-reader';
        replace.textContent = '換成 ' + replacement.name;
        replace.setAttribute('aria-label', `將${segment.label}改派給${replacement.name}`);
        replace.onclick = event => {
          event.stopPropagation();
          activeSlots[kind] = index;
          renderEligibleList(kind, derived);
          const target = [...$(kind + 'EligibleList').children].find(el => el.dataset.memberId === String(replacement.memberId));
          target?.click();
        };
        card.append(replace);
      }
    }
    if (segment.active === false) card.classList.add('reserve');

    const range = document.createElement('span');
    range.className = 'reader-scope';
    range.textContent = segment.label;
    const name = document.createElement('strong');
    name.textContent = member ? member.name : !active ? '待安排' : joining ? '已選取' : '請選同工';
    const details = document.createElement('small');
    if (member && !online) details.textContent = '已離線，重新加入後會自動恢復';
    card.classList.add('reading-card');
    trigger.type = 'button';
    trigger.className = 'reading-pick';
    if (memberId && !joining && segment.active !== false) {
      trigger.classList.add('can-swap');
      trigger.title = '拖曳人名對調，或按 Alt 加上、下方向鍵';
      trigger.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
    }
    const size = kind === 'scripture' ? (segment.count ? `${segment.count} 節` : '')
      : Number.isFinite(segment.characters) ? `${segment.characters} 字` : '';
    trigger.setAttribute('aria-label', [segment.label, size, name.textContent].filter(Boolean).join('，'));
    trigger.append(name);
    card.append(range, trigger);
    if (size) {
      const amount = document.createElement('span');
      amount.className = 'assignment-amount';
      amount.textContent = size;
      card.append(amount);
    }
    card.appendChild(details);

    if (member && !joining) {
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'clear-assignment';
      clear.dataset.clearKind = kind;
      clear.dataset.clearIndex = String(index);
      clear.textContent = '清除';
      clear.setAttribute('aria-label', `清除${segment.label}的安排：${member.name}`);
      card.appendChild(clear);
    }
    container.appendChild(card);
    if (card.dataset.index === focusedIndex) {
      const control = action && card.querySelector(action);
      (control || trigger).focus({ preventScroll: true });
    }
  });
}

function renderEligibleList(kind, derived) {
  const { assignmentStats } = derived;
  const container = $(kind === 'scripture' ? 'scriptureEligibleList' : 'utmostEligibleList');
  const target = $(kind === 'scripture' ? 'scriptureTargetSummary' : 'utmostTargetSummary');
  const segments = kind === 'scripture' ? currentScriptureSegments : currentUtmostSegments;
  const segment = segments[activeSlots[kind]] || { label: '此名額' };
  const joining = kind === 'utmost' && joinSelection;
  const range = joining && pendingRange();
  const ready = range && range.index !== range.last;
  target.textContent = `${selected[kind][activeSlots[kind]] ? '改派' : '安排'} ${segment.label}`;
  if (joining) target.textContent = !ready ? '請先選連續兩段以上'
    : `連讀 ${range.label}${Number.isFinite(range.characters) ? ` · ${range.characters} 字` : ''}`;
  const runs = kind === 'utmost' ? readingRuns(segments, readingJoins(selected.utmost)) : [];
  const candidates = eligibleCandidates(kind, derived);
  if (!candidates.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = currentState.snapshot.status === 'active' ? '目前沒有可安排的人在線' : '等待 Zoom 會議開始';
    container.replaceChildren(empty);
    return;
  }
  const sorted = [...candidates].sort((left, right) => compareReadingPriority(left, right, assignmentStats));
  const buttons = [];
  for (const member of sorted) {
    const memberId = String(member.memberId);
    const stats = assignmentStats(memberId);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'candidate-button';
    button.dataset.memberId = memberId;
    button.dataset.kind = kind;
    const assignedIndex = selected[kind].indexOf(memberId);
    const selectedHere = !joining && selected[kind][activeSlots[kind]] === memberId;
    const selectedAnywhere = assignedIndex >= 0;
    if (selectedAnywhere) button.classList.add('selected');
    if (selectedHere) button.classList.add('selected-here');
    button.setAttribute('aria-pressed', String(selectedAnywhere));
    if (stats.readYesterday && !selectedAnywhere) {
      button.disabled = true;
      button.classList.add('recently-read');
    }
    if (joining && !ready) button.disabled = true;
    const name = document.createElement('strong');
    name.textContent = member.name;
    const details = document.createElement('small');
    if (selectedAnywhere) {
      const status = document.createElement('span');
      status.className = 'reader-info';
      status.textContent = `已安排・本週閱讀 ${stats.totalCount} 次`;
      const ranges = runs.filter(run => selected[kind][run.index] === memberId).map(run => run.label);
      details.append(ranges.join('、') || segments[assignedIndex]?.label || '已安排', status);
    } else details.textContent = stats.readYesterday ? '昨天已讀' : `本週 ${stats.totalCount} 次`;
    button.title = `${member.name} · 本週閱讀 ${stats.totalCount} 次`;
    button.append(name, details);
    buttons.push(button);
  }
  // Projection and Zoom events can arrive between pointer down and click.
  // Leave an unchanged list in place, including its scroll position and focus.
  if (buttons.length === container.children.length && buttons.every((button, i) => button.isEqualNode(container.children[i]))) return;
  const focused = container.contains(document.activeElement) ? document.activeElement.dataset.memberId : null;
  const scrollTop = container.scrollTop;
  container.replaceChildren(...buttons);
  container.scrollTop = scrollTop;
  if (focused) {
    const target = buttons.find(button => button.dataset.memberId === focused && !button.disabled);
    (target || $(kind + 'Assignments').querySelector('.active .reading-pick'))?.focus({ preventScroll: true });
  }
}

function renderAllOnline(derived) {
  const container = $('allOnlineList');
  container.replaceChildren();
  if (!derived.participants.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '目前沒有人在線';
    container.appendChild(empty);
    return;
  }
  for (const participant of [...derived.participants].sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-Hant'))) {
    const row = document.createElement('div');
    row.className = 'online-row';
    const name = document.createElement('span');
    const dot = document.createElement('i');
    dot.className = 'online-dot';
    name.append(dot, document.createTextNode(participant.displayName || '未提供名稱'));
    const details = document.createElement('small');
    const matchedMemberIds = Array.isArray(participant.memberIds) && participant.memberIds.length
      ? participant.memberIds
      : (participant.memberId ? [participant.memberId] : []);
    if (matchedMemberIds.length) {
      const matchedMembers = matchedMemberIds.map((memberId) => derived.membersById.get(memberId)).filter(Boolean);
      const roles = [];
      if (matchedMembers.some((member) => member.canReadScripture)) roles.push('讀經文');
      if (matchedMembers.some((member) => member.canReadUtmost)) roles.push('讀' + $('utmostServiceTitle').textContent);
      const memberNames = matchedMembers.map((member) => member.name).join('、');
      details.textContent = `${memberNames || '服務名單成員'}${roles.length ? `・${roles.join('、')}` : ''}`;
    } else details.textContent = '未列入服務名單';
    row.append(name, details);
    container.appendChild(row);
  }
}

function renderRoster(roster) {
  const members = [...(Array.isArray(roster) ? roster : [])].sort((left, right) =>
    Number(left.order || 0) - Number(right.order || 0) || String(left.name).localeCompare(String(right.name), 'zh-Hant'));
  $('rosterCount').textContent = String(members.length);
  const container = $('rosterList');
  container.replaceChildren();
  if (!members.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '目前沒有服務名單資料';
    container.appendChild(empty);
    return;
  }
  for (const member of members) {
    const row = document.createElement('div');
    row.className = 'roster-row';
    if (!member.enabled) row.classList.add('disabled');
    const identity = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = member.name;
    const aliases = document.createElement('small');
    aliases.textContent = member.aliases && member.aliases.length
      ? `Zoom：${member.aliases.join('、')}`
      : '尚未設定 Zoom 別名';
    identity.append(name, aliases);
    const roles = [];
    if (member.canReadScripture) roles.push('經文');
    if (member.canReadUtmost) roles.push($('utmostServiceTitle').textContent);
    const status = document.createElement('span');
    status.textContent = member.enabled ? (roles.join('、') || '未設定服事') : '未啟用';
    row.append(identity, status);
    container.appendChild(row);
  }
}

function selectedOnlineDepartures(derived) {
  const onlineIds = new Set(derived.onlineMembers.map((member) => String(member.memberId)));
  const departed = [];
  for (const [kind, label] of [['scripture', '經文'], ['utmost', $('utmostServiceTitle').textContent]]) {
    for (const memberId of new Set(selected[kind].filter(Boolean))) {
      if (!previousOnlineMemberIds.has(memberId) || onlineIds.has(memberId)) continue;
      const member = derived.membersById.get(memberId);
      if (member) departed.push(`${member.name}（${label}）`);
    }
  }
  previousOnlineMemberIds = onlineIds;
  return departed;
}

function renderState(state) {
  ensureCurrentHostDate();
  currentState = state;
  const updateSlot = state.configured ? document.querySelector('.host-clock-bar') : $('setupView');
  if ($('appUpdate').parentNode !== updateSlot) {
    if (state.configured) updateSlot.append($('appUpdate'));
    else updateSlot.prepend($('appUpdate'));
  }
  const toolsSlot = state.configured ? $('hostOptions') : document.querySelector('main');
  if ($('updateTools').parentNode !== toolsSlot) toolsSlot.append($('updateTools'));
  setHidden($('setupView'), state.configured);
  setHidden($('consoleView'), !state.configured);
  setHidden($('pairRecovery'), !state.error && !state.pairingPending);
  $('pairRecoveryMessage').textContent = state.error || '';
  setHidden($('retryPairing'), !state.retryPairing || !!state.pairingPending);
  setHidden($('pairForm'), !!state.pairingPending || !!state.retryPairing);
  if (!state.configured) return;

  document.querySelector('.console-header h1').textContent = state.localTrial ? '主持台・試用' : '主持台';
  const snapshot = state.snapshot || { status: 'idle', meetingUuid: '', participants: [] };
  if (snapshot.status !== 'active') {
    currentMeetingUuid = '';
    resetDailyAssignments();
  } else if (currentMeetingUuid && currentMeetingUuid !== snapshot.meetingUuid) {
    resetDailyAssignments();
  }
  currentMeetingUuid = snapshot.status === 'active' ? snapshot.meetingUuid : '';
  if (snapshot.status === 'active' || state.stale) hydrateAssignments(state);

  const today = taipeiDateKey();
  const scriptureSource = currentScriptureConfig && (!currentScriptureConfig.scheduleEnabled || currentScriptureConfig.date === today)
    ? currentScriptureConfig
    : (state.schedule?.date === today && state.schedule.found ? state.schedule : null);
  updateAssignmentSegments(scriptureSource);

  const roster = hostRoster(state);
  const removedExcluded = snapshot.status === 'active' && !projection?.rest && pruneExcludedSelections();
  const derived = deriveRosterPresence(snapshot, roster);
  derived.assignmentStats = readingStatsForSelection(state, today);
  const departed = selectedOnlineDepartures(derived);
  showNotice(state.assignmentError || materialError || (departed.length ? `${departed.join('、')} 已離線，安排仍保留。` : friendlySyncError(state.error)));

  const presentation = connectionPresentation(state.connection);
  $('connectionBadge').textContent = presentation.text;
  $('connectionBadge').className = `status-badge ${presentation.className}`.trim();
  const hasMeetingSummary = Boolean(snapshot.meetingNumber);
  $('meetingState').textContent = snapshot.status === 'active'
    ? `Zoom 會議進行中・${snapshot.meetingNumber}`
    : (hasMeetingSummary ? `Zoom 會議已結束・${snapshot.meetingNumber}` : '尚未偵測到 Zoom 會議');
  const peakParticipants = Math.max(Number(snapshot.peakParticipants || 0), derived.participants.length);
  $('onlineCount').textContent = hasMeetingSummary ? `本次會議最高 ${peakParticipants} 人在線` : '0 人在線';
  $('allOnlineCount').textContent = String(derived.participants.length);
  $('meetingLabel').textContent = state.stale ? 'Zoom 舊資料' : snapshot.status === 'active' ? 'Zoom 在線' : hasMeetingSummary ? 'Zoom 已結束' : '等候 Zoom';
  const reference = scriptureReference(scriptureSource);
  $('scriptureRangeSummary').textContent = `${reference ? `${reference}・` : ''}${scriptureSegmentSummary(currentScriptureSegments)}`;

  renderTodaySharing(state, derived);
  renderAssignmentCards('scripture', currentScriptureSegments, derived);
  renderAssignmentCards('utmost', currentUtmostSegments, derived);
  renderEligibleList('scripture', derived);
  renderEligibleList('utmost', derived);
  renderAllOnline(derived);
  renderRoster(roster);
  renderConsole();
  if (removedExcluded) {
    showNotice('今日分享者已從閱讀安排移除。');
    saveAssignments();
  }

  const acceptedSharedDuplicateMessages = derived.acceptedSharedDuplicateMessages || new Set();
  const errors = [...new Set([...(state.rosterErrors || []), ...derived.errors])]
    .filter((error) => !acceptedSharedDuplicateMessages.has(error));
  $('rosterErrors').textContent = errors.length ? `名單需要檢查：\n${errors.join('\n')}` : '';
  setHidden($('rosterErrors'), errors.length === 0);
  $('deviceDescription').textContent = `${state.deviceLabel || '這台主持人電腦'}・${state.serviceUrl}${state.stale ? '・使用離線資料' : ''}${state.localTrial ? '・試用安排僅存本機' : ''}`;
}

function assignmentPayload() {
  return { date: taipeiDateKey(), ...normalizeAssignment(selected) };
}

function saveAssignments() {
  window.hostApi.saveAssignments(assignmentPayload()).catch((error) => {
    if (!currentState?.assignmentError) showNotice(error.message || '無法記錄閱讀安排');
  });
}

async function submitPair(event) {
  event.preventDefault();
  const button = $('pairButton');
  const message = $('pairMessage');
  button.disabled = true;
  message.textContent = '正在配對…';
  try {
    const result = await window.hostApi.pair({
      serviceUrl: $('serviceUrl').value,
      label: $('deviceLabel').value,
      installKey: $('installKey').value
    });
    $('installKey').value = '';
    renderState(result);
  } catch (error) {
    message.textContent = error.message || '配對失敗';
  } finally {
    button.disabled = false;
  }
}

function chooseCandidate(event) {
  const button = event.target.closest('.candidate-button');
  if (!button || button.disabled) return;
  const kind = button.dataset.kind;
  const values = selected[kind];
  const index = activeSlots[kind];
  const memberId = button.dataset.memberId;
  if (todaySharerMemberIds().has(memberId)) {
    showNotice('今日分享者與主持人不列入閱讀安排。');
    return;
  }
  if (kind === 'utmost' && selected.scripture.includes(memberId)) {
    showNotice('今天已讀經文或負責分享的人，無法再安排朗讀。');
    return;
  }
  // A pointer tap (including a forwarded replacement) need not focus a
  // button on macOS. Keep the key target through the ensuing list reorder.
  button.focus({ preventScroll: true });
  const existingIndex = values.indexOf(memberId);
  if (kind === 'scripture' && existingIndex >= 0 && existingIndex !== index) {
    activeSlots[kind] = existingIndex;
    renderState(currentState);
    $('pickHint').textContent = '已選取這位同工原本的分段，不會重複安排。';
    revealAssignment(kind, existingIndex);
    return;
  }
  const range = kind === 'utmost' && pendingRange();
  if (kind === 'utmost' && joinSelection && (!range || range.index === range.last ||
    values.slice(range.index, range.last + 1).some(Boolean))) return;
  if (!range && values[index] === memberId) return;
  rememberPick();
  let removedFromUtmost = false;
  if (kind === 'scripture') {
    selected.utmost = selected.utmost.map((value) => {
      if (value !== memberId) return value;
      removedFromUtmost = true;
      return '';
    });
  }
  const last = range ? range.last : index;
  if (range) values.fill(memberId, range.index, last + 1);
  else values[index] = memberId;
  const segments = kind === 'scripture' ? currentScriptureSegments : currentUtmostSegments;
  const next = values.findIndex((value, i) => !value && i > last && segments[i]?.active !== false);
  const first = values.findIndex((value, i) => !value && segments[i]?.active !== false);
  activeSlots[kind] = next >= 0 ? next : first >= 0 ? first : last;
  renderState(currentState);
  revealAssignment(kind, range ? range.index : index);
  if (removedFromUtmost) showNotice('已改為讀經文，並移除原本的朗讀安排。');
  saveAssignments();
}

function revealAssignment(kind, index) {
  const card = $(kind + 'Assignments')?.querySelector?.(`[data-index="${index}"]`);
  if (!card) return;
  const top = document.querySelector('.host-clock-bar').getBoundingClientRect().bottom;
  if (card.getBoundingClientRect().top < top) {
    const tools = $('undoPick').parentElement;
    const start = card.getBoundingClientRect().bottom - tools.getBoundingClientRect().top < innerHeight - top - 60 ? tools : card;
    start.scrollIntoView({ block: 'start', behavior: 'instant' });
  }
}

function activateAssignment(event) {
  const clear = event.target.closest('.clear-assignment');
  if (clear) {
    event.stopPropagation();
    const kind = clear.dataset.clearKind;
    const index = Number(clear.dataset.clearIndex);
    rememberPick();
    selected[kind][index] = '';
    activeSlots[kind] = index;
    renderState(currentState);
    $(kind + 'Assignments').querySelector(`[data-index="${index}"] .reading-pick`)?.focus({ preventScroll: true });
    saveAssignments();
    return;
  }
  const card = event.target.closest('.assignment-card');
  if (!card) return;
  if (joinSelection && card.dataset.kind === 'utmost') return selectForReading(Number(card.dataset.index));
  $('pickHint').textContent = '';
  const index = Number(card.dataset.index);
  const kind = card.dataset.kind;
  activeSlots[kind] = index;
  if (projection?.step === kind && slotOnPage(projection, index)) readingSlot = index;
  renderState(currentState);
  $(kind + 'Assignments').querySelector(`[data-index="${index}"] .reading-pick`)?.focus({ preventScroll: true });
  if (event.target.closest('.reading-pick')) $(kind + 'EligibleList').scrollIntoView({block:'nearest'});
}

function setReadingTitle(result) {
  const book = result?.label?.replace(/^[《\s]+|[》\s]+$/g, '') || (result?.ok ? '竭誠獻上' : '');
  materialName = book;
  const name = book === '自訂教材' ? result.title : book === '靈修教材' ? '' : book;
  $('utmostServiceTitle').textContent = name ? `《${name.replace(/^《+|》+$/g, '')}》` : '今日分享';
  const unit = book === '嚴肅會禱告手冊' ? result.title || result.entries?.map(item => item.id).join('、') : '';
  $('readingUnit').textContent = unit || '';
  $('readingUnit').hidden = !unit;
}

function applyMaterial(result) {
  if (result?.dateKey && result.dateKey !== taipeiDateKey()) return;
  ensureCurrentHostDate();
  const previousMaterial = materialName;
  setReadingTitle(result);
  const body = result?.ok ? String(result.body || '') : '';
  const next = result?.entries?.[0]?.id ? manualParagraphSegments(body)
    : materialName === '竭誠獻上' ? utmostReadingSegments(body) : utmostParagraphSegments(body);
  if (previousMaterial !== materialName || next.some((part, i) => part.label !== currentUtmostSegments[i]?.label)) {
    clearEdits();
  }
  currentUtmostSegments = next;
  materialError = result?.error ? (result.stale ? '沿用本日內容。' : '') + result.error : '';
  if (currentState) renderState(currentState);
}

async function loadUtmostParagraphs() {
  const dateKey = taipeiDateKey();
  const result = await window.hostApi.utmostToday().catch(error => ({ ok: false, error: error.message }));
  if (dateKey === taipeiDateKey()) applyMaterial(result);
}

async function refreshHostDailyData() {
  if (hostRefreshPromise) return hostRefreshPromise;
  const request = (async () => {
    ensureCurrentHostDate();
    const [stateResult, scriptureResult] = await Promise.allSettled([
      window.hostApi.refresh(),
      window.hostApi.scriptureCurrent()
    ]);
    if (scriptureResult.status === 'fulfilled') currentScriptureConfig = validScriptureConfig(scriptureResult.value);
    await loadUtmostParagraphs();
    if (stateResult.status === 'fulfilled') renderState(stateResult.value);
    else throw stateResult.reason;
  })();
  const tracked = request.finally(() => {
    if (hostRefreshPromise === tracked) hostRefreshPromise = null;
  });
  hostRefreshPromise = tracked;
  return hostRefreshPromise;
}

function handleHostReadingKeydown(event) {
  if (!event || event.defaultPrevented || event.repeat || event.isComposing ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      !['ArrowLeft', 'ArrowRight'].includes(event.key)) return false;
  if ($('consoleView').classList.contains('hidden')) return false;
  const target = event.target;
  if (target && (target.isContentEditable || target.closest?.(
    'input, textarea, select, summary, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="listbox"], [role="menu"], [role="slider"], [role="tablist"]'
  ))) return false;
  event.preventDefault();
  window.hostApi.navigateReading(event.key);
  return true;
}

async function init() {
  setupConsole();
  setupHostUpdates();
  document.body.classList.add(window.hostApi.platform === 'darwin' ? 'plat-mac' : 'plat-win');
  updateHostDisplayScale();
  updateHostClock();
  setInterval(updateHostClock, 1000);
  window.addEventListener('resize', updateHostDisplayScale);
  window.addEventListener('keydown', handleHostReadingKeydown);
  $('deviceLabel').value = `${window.hostApi.platform === 'darwin' ? 'Mac' : 'Windows'} 主持人電腦`;
  $('pairForm').addEventListener('submit', submitPair);
  $('retryPairing').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try { renderState(await window.hostApi.retryPairing()); }
    catch { $('pairRecoveryMessage').textContent = '暫時無法確認配對，請稍後重試。'; }
    finally { button.disabled = false; }
  });
  $('scriptureEligibleList').addEventListener('click', chooseCandidate);
  $('utmostEligibleList').addEventListener('click', chooseCandidate);
  $('scriptureAssignments').addEventListener('click', activateAssignment);
  $('utmostAssignments').addEventListener('click', activateAssignment);
  $('refreshButton').addEventListener('click', async () => {
    $('refreshButton').disabled = true;
    try { await refreshHostDailyData(); }
    catch (error) { showNotice(error.message || '更新失敗'); }
    finally { $('refreshButton').disabled = false; }
  });
  $('openRosterSheetButton').addEventListener('click', async () => {
    const button = $('openRosterSheetButton');
    button.disabled = true;
    try { await window.hostApi.openRosterSheet(); }
    catch (error) { showNotice(error.message || '無法開啟 Google 名單'); }
    finally { button.disabled = false; }
  });
  $('unpairButton').addEventListener('click', async () => {
    if (!window.confirm('解除後需要安裝金鑰才能重新配對。確定要解除嗎？')) return;
    renderState(await window.hostApi.unpair());
  });
  window.hostApi.onDevotional?.(applyMaterial);
  window.hostApi.onState(renderState);
  window.hostApi.onWorshipPlayback(renderWorshipCountdown);
  window.hostApi.worshipPlayback().then(renderWorshipCountdown).catch(() => {});
  window.hostApi.onScriptureCurrent((scripture) => {
    if (scripture?.preparationTime) DevotionalDate.configure(scripture.preparationTime);
    if (currentHostDateKey && currentHostDateKey !== taipeiDateKey()) refreshHostDailyData().catch(() => {});
    currentScriptureConfig = validScriptureConfig(scripture);
    if (currentState) renderState(currentState);
  });
  const [state, scripture] = await Promise.all([
    window.hostApi.getState(),
    window.hostApi.scriptureCurrent()
  ]);
  if (scripture?.preparationTime) DevotionalDate.configure(scripture.preparationTime);
  currentScriptureConfig = validScriptureConfig(scripture);
  renderState(state);
  loadUtmostParagraphs();
  setInterval(() => {
    if (currentHostDateKey !== taipeiDateKey()) {
      if (currentState) renderState(currentState);
      refreshHostDailyData().catch(() => {});
    }
  }, 1000);
  window.addEventListener('focus', () => refreshHostDailyData().catch(() => {}));
  window.addEventListener('pageshow', () => refreshHostDailyData().catch(() => {}));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshHostDailyData().catch(() => {});
  });
}

window.addEventListener('DOMContentLoaded', init);
