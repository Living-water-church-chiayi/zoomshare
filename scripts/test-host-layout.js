'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain } = require('electron');

const projectRoot = path.join(__dirname, '..');
app.commandLine.appendSwitch('disable-gpu');
const today = require('../src/devotional-date').dateKey();

const roster = [
  { memberId: 'reader', name: '王小明', aliases: ['Amy 王'], canReadScripture: true, canReadUtmost: true, enabled: true, order: 1 },
  { memberId: 'utmost', name: '林平安', aliases: [], canReadScripture: false, canReadUtmost: true, enabled: true, order: 2 },
  { memberId: 'sharer', name: '今日分享者', aliases: [], canReadScripture: false, canReadUtmost: true, enabled: true, order: 3 }
];
let state = {
  configured: true,
  serviceUrl: 'https://presence.example.test',
  deviceLabel: '測試主持人電腦',
  connection: 'connected',
  error: '',
  stale: false,
  fetchedAt: new Date().toISOString(),
  roster,
  rosterErrors: [],
  schedule: { ok: true, found: true, date: today, row: { book: '約翰壹書', startCh: 1, startV: 1, endCh: 2, endV: 6 } },
  utmostSharing: { found: true, date: today, sharer: '今日分享者', next: null, error: '' },
  assignmentStats: {
    date: today, weekStart: today, yesterday: '', memberStats: {},
    currentAssignment: { scripture: [], utmost: [] }
  },
  snapshot: {
    status: 'active',
    meetingNumber: '77730692079',
    meetingUuid: 'meeting-1',
    peakParticipants: 4,
    participants: [
      { sessionId: 'p1', displayName: '王小明', joinedAt: '' },
      { sessionId: 'p2', displayName: '林平安', joinedAt: '' },
      { sessionId: 'p3', displayName: '訪客 iPad', joinedAt: '' },
      { sessionId: 'p4', displayName: '今日分享者', joinedAt: '' }
    ]
  }
};
let rosterSheetOpenCount = 0;
let refreshCount = 0;
let scriptureCurrentCount = 0;
let utmostTodayCount = 0;
const readingKeys = [];

async function run() {
  ipcMain.on('host:reading-arrow', (_event, key) => readingKeys.push(key));
  ipcMain.handle('stage:current', () => null);
  ipcMain.handle('presence:state', () => state);
  ipcMain.handle('presence:refresh', () => { refreshCount += 1; return state; });
  ipcMain.handle('presence:unpair', () => state);
  ipcMain.handle('presence:pair', () => state);
  ipcMain.handle('presence:assignments', () => state);
  ipcMain.handle('host:utmost-today', () => { utmostTodayCount += 1; return { ok: true, body: '第一段\n\n第二段\n\n第三段\n\n第四段' }; });
  ipcMain.handle('host:scripture-current', () => { scriptureCurrentCount += 1; return { book: '提摩太前書', startCh: 6, startV: 9, endCh: 6, endV: 21 }; });
  ipcMain.handle('host:worship-playback', () => ({ active: false }));
  ipcMain.handle('host:open-roster-sheet', () => { rosterSheetOpenCount += 1; return { ok: true }; });
  ipcMain.handle('host:close', () => ({ ok: true }));
  const window = new BrowserWindow({
    width: 460,
    height: 760,
    useContentSize: true,
    show: false,
    webPreferences: {
      partition: 'host-layout-test',
      backgroundThrottling: false,
      preload: path.join(projectRoot, 'src', 'host', 'host-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  let finishUpdate;
  let installs = 0;
  const updates = require('../src/app-updates').createAppUpdates({
    current: '1.0.55', enabled: true, manual: false,
    lookup: async () => ({ version: '1.0.56', available: true }),
    download: () => new Promise(resolve => { finishUpdate = resolve; }),
    flush: async () => {},
    install: () => { installs++; return { ok:true }; },
    notify: value => window.webContents.send('host:update-state', value)
  });
  ipcMain.handle('host:app-update', (_, action, revision) =>
    action === 'state' ? updates.snapshot() : updates.command(action, revision));
  const loadHost = () => window.loadFile(path.join(projectRoot, 'src', 'host', 'index.html'));
  const evaluate = expression => window.webContents.executeJavaScript(expression);
  async function resizeHost(width, height) {
    const scale = expectedHostScale({ viewportWidth: width, viewportHeight: height });
    window.setContentSize(width, height);
    // On Windows the new viewport can be visible before the app receives resize.
    let actual;
    for (let attempt = 0; attempt < 100; attempt++) {
      actual = await evaluate(`[innerWidth, innerHeight,
        document.documentElement.style.getPropertyValue('--host-display-scale'),
        (${scale} * Number($('hostSize').value || 1)).toFixed(6)]`);
      if (actual[0] === width && actual[1] === height && actual[2] === actual[3]) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.deepEqual(actual.slice(0, 3), [width, height, actual[3]], 'host viewport and scale must settle');
  }
  const themeState = () => evaluate(`[$('hostTheme').value, document.documentElement.dataset.theme]`);
  await loadHost();
  assert.deepEqual(await themeState(), ['plum', 'plum']);
  await evaluate(`
    $('hostSize').value = '1.24'; $('hostSize').dispatchEvent(new Event('change'));
    $('hostTheme').value = 'ocean'; $('hostTheme').dispatchEvent(new Event('change'));
  `);
  await loadHost();
  assert.deepEqual(await themeState(), ['ocean', 'ocean']);
  assert.equal(await evaluate(`$('hostSize').value`), '1.24');
  await evaluate(`localStorage.setItem('hostTheme', 'unknown'); localStorage.removeItem('hostSize')`);
  await loadHost();
  assert.deepEqual(await themeState(), ['plum', 'plum']);
  await new Promise((resolve) => setTimeout(resolve, 200));

  async function measureConsole() {
    return window.webContents.executeJavaScript(`(() => {
      const card = document.querySelector('#scriptureAssignments .assignment-card');
      const cardRect = card ? card.getBoundingClientRect() : { height: 0 };
      const titleStyle = getComputedStyle(document.querySelector('.console-header h1'));
      const rootStyle = getComputedStyle(document.documentElement);
      return {
        viewportWidth: innerWidth,
        viewportHeight: innerHeight,
        hostScale: Number.parseFloat(rootStyle.getPropertyValue('--host-display-scale')) || 1,
        setupHidden: document.getElementById('setupView').classList.contains('hidden'),
        consoleVisible: !document.getElementById('consoleView').classList.contains('hidden'),
        scriptureSlots: document.querySelectorAll('#scriptureAssignments .assignment-card').length,
        utmostSlots: document.querySelectorAll('#utmostAssignments .assignment-card').length,
        sharingName: document.getElementById('todaySharingName').textContent,
        onlineRows: document.querySelectorAll('#allOnlineList .online-row').length,
        rosterRows: document.querySelectorAll('#rosterList .roster-row').length,
        firstRosterAlias: document.querySelector('#rosterList .roster-row small').textContent,
        peakOnline: document.getElementById('onlineCount').textContent,
        assignmentColumns: getComputedStyle(document.getElementById('scriptureAssignments')).gridTemplateColumns.split(' ').length,
        eligibleColumns: getComputedStyle(document.getElementById('scriptureEligibleList')).gridTemplateColumns.split(' ').length,
        headingFontSize: Number.parseFloat(titleStyle.fontSize) || 0,
        assignmentCardHeight: cardRect.height,
        bodyScrollWidth: document.body.scrollWidth,
        bodyClientWidth: document.body.clientWidth
      };
    })()`);
  }

  function expectedHostScale(measurement) {
    return Math.min(
      1,
      Math.max(0.76, Math.min(measurement.viewportWidth / 460, measurement.viewportHeight / 760))
    );
  }

  const initial = await measureConsole();
  assert.equal(initial.setupHidden, true);
  assert.equal(initial.consoleVisible, true);
  assert.equal(initial.scriptureSlots, 3);
  assert.equal(initial.utmostSlots, 2);
  assert.equal(initial.sharingName, '今日分享者');
  assert.equal(initial.onlineRows, 4);
  assert.equal(initial.rosterRows, 3);
  assert.equal(initial.firstRosterAlias, 'Zoom：Amy 王');
  assert.equal(initial.peakOnline, '本次會議最高 4 人在線');
  assert.equal(initial.assignmentColumns, 1);
  assert.equal(initial.eligibleColumns, 3);
  assert.ok(Math.abs(initial.hostScale - expectedHostScale(initial)) < 0.01, 'baseline host scale must follow the actual viewport size');
  assert.ok(initial.bodyScrollWidth <= initial.bodyClientWidth, 'host console overflows horizontally');

  const sharingStates = await evaluate(`(() => {
    const original = currentState;
    const absent = { ...original.snapshot, participants:original.snapshot.participants.slice(0,3) };
    const check = (patch = {}, sharer = '今日分享者') => {
      renderState({...original, snapshot:absent, utmostSharing:{...original.utmostSharing, sharer}, ...patch});
      return [$('todaySharingName').classList.contains('offline'), $('todaySharingNext').textContent];
    };
    const shared = original.roster.map(member => ({...member, aliases:[...member.aliases, '共用平板']}));
    const values = [
      check(), check({snapshot:original.snapshot}), check({stale:true}), check({connection:'offline'}),
      check({snapshot:{...absent, status:'idle'}}), check({}, '未登記'), check({}, '王小明、今日分享者'),
      check({snapshot:{...absent, participants:[{displayName:'Amy 王'}]}}, '王小明'),
      check({roster:shared, snapshot:{...absent, participants:[{displayName:'共用平板'}]}}),
      check({snapshot:{...absent, participants:[]}}, '王小明、來賓'),
      check({utmostSharing:{...original.utmostSharing, date:'2000-01-01'}})[0],
      check({utmostSharing:{...original.utmostSharing, found:false}})[0]
    ];
    renderState(original);
    return values;
  })()`);
  const plain = [false, ''];
  assert.deepEqual(sharingStates, [[true, '不在線'], plain, plain, plain, plain, plain,
    [false, '今日分享者不在線'], plain, plain, [false, '王小明不在線'], false, false]);
  const moreStates = await evaluate(`(() => {
    const more = $('hostMore'), panel = $('hostOptions');
    const controls = ['hostTheme','hostSize','refreshButton','checkUpdate','connectionBadge'].map($);
    const result = [panel.hidden, more.getAttribute('aria-expanded'), controls.every(el => panel.contains(el) && !el.offsetHeight)];
    more.click();
    renderState(currentState);
    result.push(!panel.hidden, more.getAttribute('aria-expanded'), controls.every(el => el.offsetHeight > 0));
    document.querySelector('.device-menu').open = true;
    $('refreshButton').focus();
    $('refreshButton').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true}));
    result.push(panel.hidden, document.activeElement === more, !document.querySelector('.device-menu').open);
    more.click(); more.click();
    result.push(panel.hidden);
    return result;
  })()`);
  assert.deepEqual(moreStates, [true, 'false', true, true, 'true', true, true, true, true, true]);

  window.webContents.send('devotional:changed', {
    dateKey: today, ok: true, label: '嚴肅會禱告手冊', title: '下冊第15天、下冊第16天',
    entries: [{ id: '下冊第15天' }, { id: '下冊第16天' }], body: '甲\n\n乙\n\n丙\n同段第二行\n\n丁\n\n戊'
  });
  const manualLabels = await window.webContents.executeJavaScript(`
    ['utmostServiceTitle','readingUnit','todaySharingTitle'].map(id => document.getElementById(id).textContent)
  `);
  assert.deepEqual(manualLabels, ['《嚴肅會禱告手冊》','下冊第15天、下冊第16天','今日分享']);
  assert.doesNotMatch(await evaluate("$('utmostAssignments').textContent"), /甲|乙|丙|丁|戊|同段第二行|看全文/);
  assert.equal(await evaluate("document.querySelectorAll('.console-header svg, input[type=search]').length"), 0);
  assert.doesNotMatch(await evaluate("$('consoleView').textContent"), /教材|搜尋/);
  assert.deepEqual(await window.webContents.executeJavaScript(
    "Array.from(document.querySelectorAll('#utmostAssignments .reader-scope'), el => el.textContent)"
  ), ['第 1–2 段','第 3 段','第 4 段','第 5 段']);
  assert.deepEqual(await window.webContents.executeJavaScript(
    "Array.from(document.querySelectorAll('#utmostAssignments .assignment-amount'), el => el.textContent)"
  ), ['2 字','6 字','1 字','1 字']);
  window.webContents.send('devotional:changed', { ok: true, dateKey: '2000-01-01', label: '靈命日糧' });
  assert.match(await window.webContents.executeJavaScript("document.getElementById('utmostServiceTitle').textContent"), /嚴肅會/);

  window.webContents.send('devotional:changed', {
    dateKey: today, ok: true, label: '竭誠獻上', body: '甲'.repeat(120) + '。' + '乙'.repeat(120) + '。\n\n短句。'
  });
  const handoff = await window.webContents.executeJavaScript(`({
    badges: Array.from(document.querySelectorAll('#utmostAssignments .reader-ordinal'), el => el.textContent),
    labels: Array.from(document.querySelectorAll('#utmostAssignments .reader-scope'), el => el.textContent),
    book: $('utmostServiceTitle').textContent, unitHidden: $('readingUnit').hidden,
    cards: $('utmostAssignments').textContent
  })`);
  assert.deepEqual(handoff.badges, []);
  assert.deepEqual(handoff.labels, ['第 1 段上半','第 1 段下半至第 2 段']);
  assert.equal(handoff.book, '《竭誠獻上》');
  assert.ok(handoff.unitHidden);
  assert.doesNotMatch(handoff.cards, /甲|乙|短句|看全文/);
  const refreshBaseline = { refreshCount, scriptureCurrentCount, utmostTodayCount };
  await window.webContents.executeJavaScript(`document.getElementById('refreshButton').click()`);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(refreshCount, refreshBaseline.refreshCount + 1);
  assert.equal(scriptureCurrentCount, refreshBaseline.scriptureCurrentCount + 1);
  assert.equal(utmostTodayCount, refreshBaseline.utmostTodayCount + 1);

  state = {
    ...state,
    stale: true,
    error: 'Unauthorized',
    utmostSharing: {
      found: false, date: '2026-08-25', sharer: '',
      next: { date: '2026-08-25', sharer: '不應顯示' }, error: ''
    }
  };
  window.webContents.send('presence:state', state);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const staleDailyData = await window.webContents.executeJavaScript(`(() => ({
    sharing: document.getElementById('todaySharingName').textContent,
    next: document.getElementById('todaySharingNext').textContent,
    notice: document.getElementById('notice').textContent
  }))()`);
  assert.equal(staleDailyData.sharing, '排班資料尚未更新');
  assert.doesNotMatch(staleDailyData.next, /下一次|不應顯示/);
  assert.doesNotMatch(staleDailyData.notice, /Unauthorized/i);
  state = {
    ...state,
    stale: false,
    error: '',
    utmostSharing: { found: true, date: today, sharer: '今日分享者', next: null, error: '' }
  };
  window.webContents.send('presence:state', state);
  await new Promise((resolve) => setTimeout(resolve, 100));

  await resizeHost(340, 460);
  const compact = await measureConsole();
  assert.equal(compact.viewportWidth, 340);
  assert.equal(compact.viewportHeight, 460);
  assert.equal(compact.assignmentColumns, 1, 'one horizontal row per passage');
  assert.equal(compact.eligibleColumns, 3, 'compact host console must keep the three-column candidate layout');
  assert.ok(compact.hostScale < initial.hostScale, 'compact host console did not reduce its display scale');
  assert.ok(compact.headingFontSize < initial.headingFontSize, 'compact host heading did not scale down');
  assert.ok(compact.assignmentCardHeight < initial.assignmentCardHeight, 'compact host cards did not scale down');
  assert.ok(compact.bodyScrollWidth <= compact.bodyClientWidth, 'compact host console overflows horizontally');
  // Short layouts hide the clock caption at 0px, leaving its time element visible.
  const smallText = await evaluate(`Array.from(document.querySelectorAll('#consoleView *'))
    .filter(el => el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().width > 1 &&
      [...el.childNodes].some(node => node.nodeType === 3 && node.data.trim()))
    .filter(el => {
      const size = parseFloat(getComputedStyle(el).fontSize);
      return size > 0 && size < 11;
    })
    .map(el => el.id || el.className || el.tagName)`);
  assert.deepEqual(smallText, [], 'visible compact host text must be at least 11px');

  await window.webContents.executeJavaScript(`document.getElementById('openRosterSheetButton').click()`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(rosterSheetOpenCount, 1);

  await window.webContents.executeJavaScript(`document.querySelector('#scriptureAssignments .assignment-card').click()`);
  const inlineCandidates = await window.webContents.executeJavaScript(`(() => ({
    modalRemoved: document.getElementById('slotPicker') === null,
    target: document.getElementById('scriptureTargetSummary').textContent,
    candidateCount: document.querySelectorAll('#scriptureEligibleList .candidate-button').length,
    details: document.querySelector('#scriptureEligibleList .candidate-button small').textContent
  }))()`);
  assert.equal(inlineCandidates.modalRemoved, true);
  assert.match(inlineCandidates.target, /1:1–5/);
  assert.equal(inlineCandidates.candidateCount, 1);
  assert.doesNotMatch(inlineCandidates.details, /昨天沒有讀/);
  assert.match(inlineCandidates.details, /本週/);
  await window.webContents.executeJavaScript(`document.querySelector('#scriptureEligibleList .candidate-button').click()`);
  const selected = await window.webContents.executeJavaScript(`(() => ({
    name: document.querySelector('#scriptureAssignments .assignment-card strong').textContent,
    candidateSelected: document.querySelector('#scriptureEligibleList .candidate-button').classList.contains('selected'),
    details: document.querySelector('#scriptureEligibleList .candidate-button small').textContent
  }))()`);
  assert.equal(selected.name, '王小明');
  assert.equal(selected.candidateSelected, true);
  assert.match(selected.details, /已安排・本週閱讀/);
  assert.deepEqual(await evaluate(`(() => {
    $('showUtmost').click();
    const info = [$('scriptureGroup').hidden, $('utmostGroup').hidden,
      $('showUtmost').getAttribute('aria-pressed'), $('utmostServiceTitle').textContent];
    $('showScripture').click();
    return [...info, $('scriptureGroup').hidden, $('scriptureCount').textContent,
      selected.scripture[0], activeSlots.scripture];
  })()`), [true, false, 'true', '《竭誠獻上》', false, '1 / 3', 'reader', 1]);
  const themes = await evaluate(`(() => {
    const card = document.querySelector('#scriptureAssignments .active');
    const picked = document.querySelector('#scriptureEligibleList .selected');
    const menu = $('hostTheme');
    $('hostSize').value = '1.24';
    $('hostSize').dispatchEvent(new Event('change'));
    const result = Array.from(menu.options, option => {
      menu.value = option.value;
      menu.dispatchEvent(new Event('change'));
      const active = getComputedStyle(card);
      const button = getComputedStyle(picked);
      return [option.text, active.borderColor, active.backgroundColor,
        card.isConnected && picked.isConnected && selected.scripture[0] === 'reader' && activeSlots.scripture === 1,
        button.backgroundColor === active.backgroundColor && getComputedStyle(picked.firstChild, '::before').content.includes('✓'),
        $('hostSize').value === '1.24' && document.body.scrollWidth <= innerWidth && menu.getBoundingClientRect().right <= innerWidth];
    });
    $('hostSize').value = '1';
    $('hostSize').dispatchEvent(new Event('change'));
    return result;
  })()`);
  assert.deepEqual(themes, [
    ['松柏綠', 'rgb(35, 94, 80)', 'rgb(226, 239, 232)', true, true, true],
    ['海藍', 'rgb(23, 89, 151)', 'rgb(229, 241, 255)', true, true, true],
    ['胡桃棕', 'rgb(131, 76, 46)', 'rgb(245, 230, 214)', true, true, true],
    ['梅紫', 'rgb(112, 72, 130)', 'rgb(239, 232, 246)', true, true, true]
  ]);
  // Let the debounced assignment save settle before injecting later snapshots.
  await new Promise((resolve) => setTimeout(resolve, 350));

  await window.webContents.executeJavaScript(`document.querySelector('#utmostAssignments .assignment-card').click()`);
  const utmostCandidateIds = await window.webContents.executeJavaScript(`Array.from(document.querySelectorAll('#utmostEligibleList .candidate-button'), (item) => item.dataset.memberId)`);
  assert.deepEqual(utmostCandidateIds, ['utmost']);
  await resizeHost(320, 700);
  const fitsNarrowCard = await evaluate(`(() => {
    $('showUtmost').click();
    $('utmostEligibleList').firstChild.click();
    const card = $('utmostAssignments').firstChild;
    const rect = selector => card.querySelector(selector).getBoundingClientRect();
    const fits = ['1', '1.12', '1.24'].map(scale => {
      $('hostSize').value = scale;
      $('hostSize').dispatchEvent(new Event('change'));
      const bounds = document.createRange();
      bounds.selectNodeContents(card.querySelector('.reader-scope').firstChild);
      return {
        width: innerWidth, text: card.firstChild.firstChild.textContent,
        rows: bounds.getClientRects().length, gap: rect('.clear-assignment').left - bounds.getBoundingClientRect().right
      };
    });
    $('hostSize').value = '1';
    $('hostSize').dispatchEvent(new Event('change'));
    $('undoPick').click();
    $('showScripture').click();
    return fits;
  })()`);
  for (const item of fitsNarrowCard) {
    assert.equal(item.width, 320);
    assert.equal(item.text, '第 1–2 段');
    assert.ok(item.rows === 1 && item.gap >= 0, `Narrow paragraph range wraps or collides with clear: ${JSON.stringify(item)}`);
  }
  await resizeHost(340, 460);

  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('.host-settings')`), null, 'staff settings must not appear in the host console');

  // The host selector was removed; stale host preferences and host schedule data
  // must not exclude anyone. Only the sharer is excluded in both reading pools.
  state = {
    ...state,
    hostPreferences: { hostDate: today, hostMemberId: 'reader', fullTimeOverrides: { staff: false } },
    utmostSharing: { ...state.utmostSharing, host: '林平安' },
    roster: [...state.roster.map((member) => ({ ...member, canReadScripture: true })),
      { memberId: 'staff', name: '信一', enabled: true, canReadScripture: true, canReadUtmost: true, isFullTime: false, order: 0 },
      { memberId: 'lay', name: '弟兄姊妹乙', enabled: true, canReadScripture: true, canReadUtmost: true, order: 90 }],
    snapshot: { ...state.snapshot, participants: [...state.snapshot.participants,
      { sessionId: 'p5', displayName: '信一' }, { sessionId: 'p6', displayName: '弟兄姊妹乙' }] }
  };
  window.webContents.send('presence:state', state);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const pools = await window.webContents.executeJavaScript(`(() => ({
    scripture: Array.from(document.querySelectorAll('#scriptureEligibleList button'), (item) => item.dataset.memberId),
    utmost: Array.from(document.querySelectorAll('#utmostEligibleList button'), (item) => item.dataset.memberId),
    assignment: document.querySelector('#scriptureAssignments strong').textContent,
    clock: document.getElementById('hostClock').textContent
  }))()`);
  assert.deepEqual(pools.utmost, ['utmost','lay','staff']);
  assert.deepEqual(pools.scripture, ['utmost','lay','staff','reader'], 'a pick must count immediately, even before saving');
  const synced = await evaluate(`(() => {
    const ids = () => Array.from($('scriptureEligibleList').children, el => el.dataset.memberId);
    const candidate = $('scriptureEligibleList').firstChild;
    candidate.focus({preventScroll:true});
    const draft = { scripture:['reader'], utmost:[] };
    const initial = currentState.assignmentStats;
    const pending = { ...initial, countedAssignment:initial.currentAssignment, currentAssignment:draft };
    renderState({ ...currentState, assignmentStats:pending });
    const waiting = ids();
    const saved = { ...initial, currentAssignment:draft, memberStats:{reader:{totalCount:1,readYesterday:false}} };
    renderState({ ...currentState, assignmentStats:saved });
    const result = [waiting, ids(), $('scriptureEligibleList').lastChild.title, document.activeElement === candidate];
    $('scriptureAssignments').firstChild.querySelector('.clear-assignment').click();
    result.push(ids(), $('scriptureEligibleList').firstChild.title);
    $('undoPick').click();
    result.push(ids());
    return result;
  })()`);
  assert.deepEqual(synced, [pools.scripture, pools.scripture, '王小明 · 本週閱讀 1 次', true,
    ['reader','utmost','lay','staff'], '王小明 · 本週閱讀 0 次', pools.scripture]);
  assert.equal(pools.assignment, '王小明', 'legacy host settings must not clear a reading assignment');
  assert.ok(pools.scripture.includes('reader') && pools.scripture.includes('utmost'), 'legacy host settings must not exclude readers');
  for (const [width,height,scale] of [[350,640,1],[320,560,1],[320,560,1.24],[460,560,1.24],[320,475,1],[320,420,1],[320,420,1.24],[460,730,1]]) {
    await resizeHost(width, height);
    const hint = await evaluate(`(async () => {
      const original = currentState;
      // Also exercise the constrained space on systems with non-overlay scrollbars.
      const root = document.documentElement;
      if (innerHeight === 420) root.style.scrollbarGutter = 'stable';
      $('hostSize').value = '${scale}';
      updateHostDisplayScale();
      const extra = Array.from({length:18}, (_, i) => ({...original.roster[0], name:'同工' + i, memberId:'demo' + i, aliases:[], order:100+i}));
      const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const list = $('scriptureEligibleList'), more = $('moreCandidates');
      const initial = more.hidden;
      const schedule = {...original.schedule, row:{...original.schedule.row, endCh:2, endV:12}};
      renderState({...original, schedule, roster:[...original.roster,...extra], snapshot:{...original.snapshot, participants:[...original.snapshot.participants,
        ...extra.map(r => ({sessionId:r.memberId, displayName:r.name}))]}});
      window.scrollTo(0,0);
      await frame();
      const {top, bottom} = list.getBoundingClientRect();
      const shown = [...list.children].filter(el => {
        const box = el.getBoundingClientRect();
        return box.top >= Math.max(0, top) - 1 && box.bottom <= Math.min(bottom, innerHeight) + 1;
      }).length;
      const result = [initial, list.children.length, shown, more.textContent, more.getBoundingClientRect().bottom <= innerHeight && !more.hidden];
      more.click();
      result.push(list.scrollTop > 0);
      list.scrollTop = list.scrollHeight;
      await frame();
      result.push(more.hidden);
      list.scrollTop = 0;
      const grid = $('scriptureAssignments');
      const previous = activeSlots.scripture;
      grid.lastElementChild.querySelector('.reading-pick').click();
      await frame();
      const active = grid.querySelector('.active').getBoundingClientRect();
      const box = grid.getBoundingClientRect();
      result.push(grid.children.length, active.top >= box.top - 1 && active.bottom <= box.bottom + 1);
      activeSlots.scripture = previous;
      root.style.removeProperty('scrollbar-gutter');
      $('hostSize').value = '1';
      updateHostDisplayScale();
      renderState(original);
      await frame();
      return result;
    })()`);
    assert.ok(hint[2] >= 9, `Three rows at ${width}x${height} with ${scale} font: ${hint}`);
    assert.deepEqual(hint, [true, 22, hint[2], `下方還有 ${22 - hint[2]} 位`, true, true, true, 4, true], `${width}x${height}, font ${scale}`);
  }
  await resizeHost(340, 460);
  assert.equal(await window.webContents.executeJavaScript(`document.getElementById('todayHost')`), null);
  assert.match(pools.clock, /\d{2}:\d{2}:\d{2}/);
  const staffLabels = await window.webContents.executeJavaScript(`document.getElementById('consoleView').textContent.includes('全職同工')`);
  assert.equal(staffLabels, false, 'staff classification should not be displayed in the host console');
  const stage = {
    date: today, step: 'scripture', locked: today, page: 1, pages: 2, readers: [1,2], paragraphs: [],
    video: '已備妥', scripture: '約翰一書 1:1–2:6', material: '竭誠獻上', stale: [], warnings: []
  };
  assert.ok(await evaluate(`(() => {
    const selector = '#scriptureAssignments [data-index="0"] .reading-pick';
    document.querySelector(selector).focus({preventScroll:true});
    renderState(currentState);
    return document.activeElement.matches(selector);
  })()`), 'roster refresh should preserve the reading button focus');
  await evaluate(`$('scriptureEligibleList').firstChild.focus({preventScroll:true})`);
  window.webContents.send('stage:state', { ...stage, readers: [1], nextReader: 1 });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(await evaluate("$('scriptureAssignments').querySelector('.reading-continues').getAttribute('aria-description')"), '下一頁續讀');
  assert.ok(await evaluate("!$('stageReader') && !$('stagePage') && !$('stageFinish')"), 'no duplicate page row');
  assert.doesNotMatch(await evaluate("$('consoleView').innerText"), /經文 · 第/);
  assert.ok(await evaluate("document.activeElement === $('scriptureEligibleList').firstChild"), 'projection should preserve candidate focus');
  window.webContents.send('stage:state', stage);
  await new Promise(resolve => setTimeout(resolve, 80));
  const results = await window.webContents.executeJavaScript(`(() => {
    const result = [activeSlots.scripture, $('stageChoices')];
    result.push($('scriptureEligibleList').children.length);
    $('scriptureEligibleList').querySelector('[data-member-id=utmost]').click();
    const list = $('scriptureAssignments');
    result.push(list.children[1].querySelector('.reading-pick').textContent);
    result.push(!list.querySelector('.reading-handoff') && !$('stageNext'));
    list.children[1].click();
    result.push(list.children[1].getAttribute('aria-current'));
    result.push(list.children[1].querySelector('.reading-pick').getAttribute('aria-pressed'));
    list.children[0].querySelector('.reading-pick').dispatchEvent(new KeyboardEvent('keydown', { key:'ArrowDown', altKey:true, bubbles:true }));
    result.push(selected.scripture.slice(0,2));
    $('undoPick').click();
    result.push(selected.scripture.slice(0,2));
    const shortcut = options => window.dispatchEvent(new KeyboardEvent('keydown', {key:'z', ...options}));
    shortcut({metaKey:true, shiftKey:true});
    result.push(selected.scripture.slice(0,2));
    shortcut({metaKey:true}); shortcut({ctrlKey:true});
    result.push(selected.scripture[1]);
    shortcut({ctrlKey:true,shiftKey:true});
    result.push(selected.scripture.slice(0,2));
    $('scriptureAssignments').children[1].querySelector('.clear-assignment').click();
    result.push($('redoPick').disabled);
    $('hostSize').value = '1.24';
    $('hostSize').dispatchEvent(new Event('change'));
    result.push(document.body.scrollWidth <= document.body.clientWidth);
    $('hostSize').value = '1';
    $('hostSize').dispatchEvent(new Event('change'));
    return result;
  })()`);
  assert.deepEqual(results,[1, null, pools.scripture.length, '林平安', true, 'step', 'true', ['utmost','reader'], ['reader','utmost'],
    ['utmost','reader'], '', ['reader','utmost'], true, true]);
  assert.doesNotMatch(await evaluate(`Array.from(document.querySelectorAll('.assignment-grid, .host-tools'), el => el.textContent).join(' ') + Array.from(document.querySelectorAll('[title],[aria-label]'),
    el => el.title + el.getAttribute('aria-label')).join(' ')`), /(?:第\s*)?[一二三四0-9]\s*位|下一位/);
  window.webContents.send('stage:state', { ...stage, step: 'cover', locked: '', page: 0 });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(await evaluate(`(() => {
    const zoom = $('meetingLabel').getBoundingClientRect();
    const sharing = $('todaySharingName').getBoundingClientRect();
    const summary = document.querySelector('.all-online summary');
    summary.click();
    const open = $('allOnlineList').offsetHeight > 0;
    summary.click();
    return [!$('prep') && !$('utmostParagraphSummary'), sharing.right <= zoom.left,
      sharing.top < zoom.bottom && zoom.top < sharing.bottom, open];
  })()`), [true, true, true, true]);
  const consumedKeys = await window.webContents.executeJavaScript(`(() => {
    const results = [];
    const send = (key, options = {}, target = window) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
      target.dispatchEvent(event);
      results.push(event.defaultPrevented);
    };
    send('ArrowLeft'); send('ArrowRight');
    send('ArrowRight', { repeat: true }); send('ArrowRight', { isComposing: true });
    for (const modifier of ['ctrlKey', 'altKey', 'metaKey', 'shiftKey']) send('ArrowRight', { [modifier]: true });
    send('ArrowDown'); send('Escape');
    const input = document.createElement('input'); document.body.appendChild(input);
    input.focus(); send('ArrowLeft', {}, input); input.remove();
    send('ArrowRight', {}, document.querySelector('.all-online summary'));
    send('ArrowRight', {}, $('hostTheme'));
    const editor = document.createElement('div'); editor.contentEditable = 'true'; document.body.appendChild(editor);
    send('ArrowRight', {}, editor); editor.remove();
    return results;
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(readingKeys, ['ArrowLeft', 'ArrowRight']);
  assert.deepEqual(consumedKeys, [true, true, ...Array(12).fill(false)], 'text input, menus, repeat and modified keys must retain their normal behavior');
  state = { ...state,
    roster: [...state.roster, { memberId: 'past', name: '昨天讀過的人', aliases: [], enabled: true, canReadScripture: true, canReadUtmost: true }],
    snapshot: { ...state.snapshot, participants: [...state.snapshot.participants, { sessionId: 'p7', displayName: '昨天讀過的人' }] },
    assignmentStats: { ...state.assignmentStats, memberStats: { ...state.assignmentStats.memberStats, past: { readYesterday: true, totalCount: 1 } } }
  };
  window.webContents.send('presence:state', state);
  await new Promise((resolve) => setTimeout(resolve, 60));
  for (const list of ['scriptureEligibleList', 'utmostEligibleList']) {
    const ids = await window.webContents.executeJavaScript(`Array.from(document.querySelectorAll('#${list} button'), (item) => item.dataset.memberId)`);
    assert.ok(ids.indexOf('staff') < ids.indexOf('past'), 'full-time coworkers must precede yesterday readers');
    assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#${list} [data-member-id="past"]').disabled`), true);
  }
  const { countdownState } = require('../src/worship-shared');
  for (const [position, text, tone] of [[0,'1:40','normal'],[40,'1:00','minute'],[70,'0:30','soon'],[85,'0:15','ending']]) {
    window.webContents.send('host:worship-playback', countdownState({ active: true, position, end: 100, duration: 300 }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const countdown = await window.webContents.executeJavaScript(`(() => ({
      hidden: document.getElementById('hostWorshipCountdown').classList.contains('hidden'),
      text: document.getElementById('hostWorshipRemaining').textContent,
      tone: document.getElementById('hostWorshipCountdown').dataset.tone,
      overflow: document.body.scrollWidth > document.body.clientWidth
    }))()`);
    assert.deepEqual(countdown, { hidden: false, text, tone, overflow: false });
  }
  for (const [marker, position, expected] of [['out', 105, '1:45'], ['in', 8, '0:08']]) {
    window.webContents.send('host:worship-playback', countdownState({ active: true, position, end: 105, duration: 300, paused: true, marker }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(await window.webContents.executeJavaScript(`[
      document.getElementById('hostWorshipCountdown').dataset.tone,
      document.getElementById('hostWorshipLabel').textContent,
      document.getElementById('hostWorshipRemaining').textContent,
      document.body.scrollWidth > document.body.clientWidth
    ]`), ['normal', marker === 'in' ? '起點預覽 IN' : '終點預覽 OUT', expected, false]);
  }
  window.webContents.send('host:worship-playback', countdownState({ active: true, position: 85, end: 105, duration: 300, paused: true }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(await window.webContents.executeJavaScript(`document.getElementById('hostWorshipRemaining').textContent`), '0:20');
  assert.match(await window.webContents.executeJavaScript(`document.getElementById('hostWorshipLabel').textContent`), /已暫停/);
  // Open the normally collapsed tools so this fixture still has real scrollable content.
  await evaluate("$('hostMore').click(); document.querySelector('.roster-overview').open = true");
  await new Promise(resolve => setTimeout(resolve, 100));
  await evaluate('window.scrollTo(0, 300)');
  await new Promise((resolve) => setTimeout(resolve, 80));
  const pinnedClock = await window.webContents.executeJavaScript(`(() => {
    const rect = document.querySelector('.host-clock-bar').getBoundingClientRect();
    const countdown = document.getElementById('hostWorshipCountdown').getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, scroll: window.scrollY, countdownBottom: countdown.bottom };
  })()`);
  assert.ok(pinnedClock.scroll > 100, 'clock test must actually scroll the host console');
  assert.ok(Math.abs(pinnedClock.top) <= 1 && pinnedClock.bottom < 160 && pinnedClock.countdownBottom <= pinnedClock.bottom, 'clock and worship countdown must remain pinned at the viewport top');
  window.webContents.send('host:worship-playback', { active: false });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(await window.webContents.executeJavaScript(`getComputedStyle(document.getElementById('hostWorshipCountdown')).display`), 'none');
  if (process.env.HOST_PREVIEW_SECTION !== 'clock') await evaluate("$('hostMore').click(); window.scrollTo(0, 0)");

  const removedMicrophoneControls = await window.webContents.executeJavaScript(`({
    panel: document.getElementById('microphoneMonitor'),
    settings: document.getElementById('zoomSettings'),
    connectApi: typeof window.hostApi.connectZoom
  })`);
  assert.deepEqual(removedMicrophoneControls, { panel: null, settings: null, connectApi: 'undefined' });

  if (!process.env.HOST_PREVIEW_ONLINE) {
    state = { ...state, snapshot: { ...state.snapshot, participants: state.snapshot.participants.filter((item) => item.sessionId !== 'p1') } };
    window.webContents.send('presence:state', state);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const departed = await window.webContents.executeJavaScript(`(() => ({
      offline: document.querySelector('#scriptureAssignments .assignment-card').classList.contains('offline'),
      notice: document.getElementById('notice').textContent
    }))()`);
    assert.equal(departed.offline, true);
    assert.match(departed.notice, /已離線/);
    assert.equal(await window.webContents.executeJavaScript(`(() => {
      document.querySelector('.replace-reader').click();
      const replaced = selected.scripture[0] !== 'reader';
      $('undoPick').click();
      return replaced && selected.scripture[0] === 'reader';
    })()`), true);

    state = {
      ...state,
      snapshot: {
        status: 'idle', meetingNumber: '77730692079', meetingUuid: 'meeting-1',
        peakParticipants: 8, participants: []
      }
    };
    window.webContents.send('presence:state', state);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const ended = await window.webContents.executeJavaScript(`(() => ({
      meeting: document.getElementById('meetingState').textContent,
      peak: document.getElementById('onlineCount').textContent
    }))()`);
    assert.equal(ended.meeting, 'Zoom 會議已結束・77730692079');
    assert.equal(ended.peak, '本次會議最高 8 人在線');
  }

  const outputPath = process.env.HOST_PREVIEW_OUTPUT;
  if (outputPath && process.env.HOST_PREVIEW_SECTION !== 'update') {
    if (process.env.HOST_PREVIEW_SECTION === 'stage') {
      window.webContents.send('stage:state', stage);
      await new Promise(resolve => setTimeout(resolve, 200));
    } else if (process.env.HOST_PREVIEW_SECTION === 'roster') {
      await window.webContents.executeJavaScript(`(() => {
        if ($('hostOptions').hidden) $('hostMore').click();
        const roster = document.querySelector('.roster-overview');
        roster.open = true;
        roster.scrollIntoView({ block: 'start' });
      })()`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    } else if (process.env.HOST_PREVIEW_SECTION === 'utmost') {
      await window.webContents.executeJavaScript(`document.querySelector('.utmost-service').scrollIntoView({ block: 'start' })`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    const image = await window.webContents.capturePage();
    fs.writeFileSync(path.resolve(outputPath), image.toPNG());
  }
  // Feed the real private preload and controller. No network or installer is used.
  const evaluateUpdate = expression => window.webContents.executeJavaScript(expression);
  async function waitForUpdate(condition) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await evaluateUpdate(condition)) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.fail('Host update condition failed: ' + condition);
  }
  await updates.start();
  await waitForUpdate("!$('appUpdate').hidden");
  assert.equal(await evaluateUpdate("$('installUpdate').textContent"), '更新並重啟');
  assert.equal(await evaluateUpdate("$('deferUpdate').textContent"), '聚會後提醒');
  assert.equal(await evaluateUpdate("$('appUpdate').closest('.host-clock-bar') !== null"), true);
  const preview = async (name) => {
    if (process.env.HOST_PREVIEW_SECTION !== 'update' || !process.env.HOST_PREVIEW_OUTPUT) return;
    await new Promise(resolve => setTimeout(resolve, 270));
    const image = await window.webContents.capturePage();
    fs.writeFileSync(path.resolve(process.env.HOST_PREVIEW_OUTPUT + '-' + name + '.png'), image.toPNG());
  };
  await evaluateUpdate("window.scrollTo(0,0)");
  await resizeHost(460, 760);
  await preview('available');
  await resizeHost(340, 460);
  await evaluateUpdate("$('hostSize').value='1.24'; updateHostDisplayScale()");
  assert.equal(await evaluateUpdate("document.body.scrollWidth <= innerWidth && $('deferUpdate').getBoundingClientRect().right <= innerWidth"),true);
  await preview('compact');
  await evaluateUpdate("$('deferUpdate').focus()");
  window.webContents.sendInputEvent({type:'keyDown', keyCode:'Return'});
  window.webContents.sendInputEvent({type:'char', keyCode:'\r'});
  window.webContents.sendInputEvent({type:'keyUp', keyCode:'Return'});
  await waitForUpdate("$('appUpdate').hidden && $('checkUpdate').textContent==='查看更新'");
  updates.setLive(true);
  await waitForUpdate("$('updateTools').hidden");
  updates.setLive(false);
  await waitForUpdate("!$('appUpdate').hidden && $('deferUpdate').textContent==='下次開啟提醒'");
  await evaluateUpdate("$('installUpdate').click(); $('installUpdate').click()");
  await waitForUpdate("$('appUpdate').dataset.phase === 'downloading'");
  updates.progress(42);
  await waitForUpdate("!$('updateMeter').hidden && $('updateMeter').value === 42");
  await preview('progress');
  updates.setLive(true);
  finishUpdate({ok:true});
  await waitForUpdate("$('appUpdate').hidden");
  assert.equal(installs,0);
  updates.setLive(false);
  await waitForUpdate("$('updateHeadline').textContent.includes('下載完成')");
  assert.equal(await evaluateUpdate("$('installUpdate').textContent"), '更新並重啟');
  await evaluateUpdate("$('installUpdate').click()");
  await waitForUpdate("$('appUpdate').dataset.phase === 'installing'");
  assert.equal(installs,1);
  updates.installationFailed();
  await waitForUpdate("$('appUpdate').dataset.phase === 'error'");
  await preview('retry');
  assert.equal(await evaluateUpdate("document.body.scrollWidth <= innerWidth"),true);
  await evaluateUpdate("renderState({ ...currentState, configured:false })");
  assert.ok(await evaluateUpdate("!$('hostOptions').contains($('updateTools')) && $('updateTools').offsetHeight > 0"));
  assert.equal(await evaluateUpdate("$('setupView').contains($('appUpdate')) && $('appUpdate').offsetHeight>0"),true);
  await evaluateUpdate("renderState({ ...currentState, configured:false, error:'讀取配對資料失敗：暫時無法確認配對，請連線後重試', retryPairing:true }); $('appUpdate').hidden=true; window.scrollTo(0,0)");
  assert.equal(await evaluateUpdate("$('pairForm').offsetHeight === 0 && $('retryPairing').offsetHeight > 0 && $('pairRecoveryMessage').textContent.includes('重試')"),true);
  await preview('pair-retry');
  await evaluateUpdate("renderState({ ...currentState, configured:false, error:'裝置配對已失效，請重新配對', retryPairing:false })");
  assert.equal(await evaluateUpdate("$('pairForm').offsetHeight > 0 && $('retryPairing').offsetHeight === 0"),true);
  await preview('pair-expired');
  window.destroy();
  console.log('Host console layout test passed');
}

app.whenReady().then(run).then(() => app.quit()).catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  app.exit(1);
});
