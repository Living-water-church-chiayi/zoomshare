'use strict';

// Run with Electron. Both windows use their real preload scripts and isolated data.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { PresenceManager } = require('../src/presence');
const { readingJoins } = require('../src/assignment-shared');
const calendar = require('../src/devotional-date');
calendar.configure('10:00');
const date = calendar.dateKey();
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'reading-'));
app.setPath('userData', home);
app.commandLine.appendSwitch('disable-gpu');
app.on('window-all-closed', () => {});
const roster = ['王小明', '林平安', '陳信義', '許佳恩', '張以琳', '劉明恩', '楊美玲'].map((name, order) => ({
  name, order, memberId: 'u' + order, enabled: true, canReadScripture: true, canReadUtmost: true
}));
const snapshot = { status: 'active', meetingUuid: 'demo', meetingNumber: '00000000000',
  participants: roster.map(({ name, memberId }) => ({ sessionId: memberId, displayName: name })) };
const cfg = { preparationTime: '10:00', dateAuto: true, scriptureBook: '約翰福音', scriptureStartCh: 1,
  scriptureEndCh: 1, scriptureStartV: 1, scriptureEndV: 8, musicVolume: .3, scheduleEnabled: false,
  worshipTitle: '清晨的平安', worshipTitleUrl: 'https://youtu.be/aaaaaaaaaaa', worshipUrl: 'https://youtu.be/aaaaaaaaaaa' };
let stage = { date, step:'cover', preparationTime:cfg.preparationTime, stale:[], warnings:[],
  material:'竭誠獻上', scripture:'約翰福音 1:1–8', video:'已備妥', title:cfg.worshipTitle };
let screen, host, manager, service, material;
const errors = [];

async function open(kind, width, height) {
  const sandbox = session.fromPartition('reading-test');
  sandbox.webRequest.onBeforeRequest((req, done) => done({ cancel: !/^(file|data):/.test(req.url) }));
  const win = new BrowserWindow({ width, height, show: false, frame: false, useContentSize: true,
    webPreferences: { session: sandbox, sandbox: true, backgroundThrottling: false,
      preload: path.resolve(__dirname, '../src', kind === 'host' ? 'host/host-preload.js' : 'preload.js') } });
  const wc = win.webContents;
  wc.on('console-message', d => { if (d.level === 'error') errors.push(d.message); });
  const js = value => wc.executeJavaScript(value, true);
  async function until(value) {
    for (let i = 0; i < 120; i++) { if (await js(value)) return; await wait(45); }
    assert.fail('Timed out ' + value + ' ' + errors.join(', '));
  }
  await win.loadURL('about:blank');
  wc.debugger.attach('1.3');
  const send = (method, args) => wc.debugger.sendCommand(method, args);
  const size = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, mobile: false, deviceScaleFactor: 2 });
  await size(width, height);
  await send('Emulation.setScrollbarsHidden', { hidden: true });
  await win.loadFile(path.resolve(__dirname, '../src', kind, 'index.html'));
  async function click(selector) {
    const { x, y, ok } = await js(`(() => {
      const element = document.querySelector('${selector}');
      element.scrollIntoView({block:'nearest',behavior:'instant'});
      const rect = element.getBoundingClientRect(), x = rect.x + rect.width/2, y = rect.y + rect.height/2;
      return { x, y, ok: element.contains(document.elementFromPoint(x,y)) && !element.disabled };
    })()`);
    assert.ok(ok, selector + ' is unavailable');
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, x, y, button:'left', clickCount:1 });
    }
    await wait(80);
    await manager.assignmentSaveQueue;
  }
  async function capture(name) {
    if (!process.env.COURSE_PREVIEW) return;
    await wait(200);
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(process.env.COURSE_PREVIEW + '-' + name + '.png', Buffer.from(data, 'base64'));
  }
  return { win, wc, js, until, click, capture, size };
}

function sync(state) {
  const { date, currentAssignment } = state.assignmentStats;
  if (screen) screen.wc.send('stage:reading-joins', { date, joins: readingJoins(currentAssignment.utmost) });
  if (host) host.wc.send('presence:state', state);
}

async function run() {
  const { MeetingPresence } = await import('../server/src/index.mjs');
  const storage = {
    async get(key) { const file = path.join(home, key); return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : undefined; },
    async put(key, value) { fs.writeFileSync(path.join(home, key), JSON.stringify(value)); }
  };
  // Use real assignment handlers, replacing the transport, credentials and cloud storage.
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://example.test/v1/assignments');
    return service.recordAssignments(new Request(url, options));
  };
  for (const [key, value] of Object.entries({
    'host:app-update': { enabled:false }, 'app:update': { enabled:false }, 'app:version':'1.0.56',
    'cache:size':0, 'ytdlp:status':{}, 'schedule:clear-expired':false, 'win:mode':true,
    'host:scripture-current': { book: '約翰福音', startCh:1, startV:1, endCh:1, endV:8 },
    'host:worship-playback': { active:false }, 'native-audio:available':false, 'native-audio:command': {ok:true},
    'bible:passage': { ok:true, body:'1 測試經文' }, 'media:status': { cached:true }, 'media:ensure': { ok:true },
    'youtube:metadata': {ok:true,title:cfg.worshipTitle}, 'config:get':{cfg}, 'config:set':true,
    'songs:weekly': {local:true, ...require('../src/song-history').summary({},date)}
  })) ipcMain.handle(key, () => value);
  ipcMain.handle('stage:current', () => stage);
  ipcMain.on('stage:state', (_, value) => { stage = value; host?.wc.send('stage:state', stage); });
  ipcMain.on('host:reading-arrow', (_, key) => screen.wc.send('flow:host-arrow', key));
  for (const key of ['presence:state','presence:refresh']) ipcMain.handle(key, () => manager.publicState());
  for (const key of ['utmost:today','host:utmost-today']) ipcMain.handle(key, () => material);
  ipcMain.handle('presence:assignments', (_, edit) => manager.saveAssignments(edit));
  async function reopen(expected = []) {
    if (host) { host.win.destroy(); host = null; }
    service = new MeetingPresence({storage}, {});
    service.authorizedDevice = async () => ({ deviceId:'demo' });
    const assignmentStats = await service.assignmentSummary('demo', date);
    manager = new PresenceManager();
    manager.device = { serviceUrl:'https://example.test', token:'test' };
    manager.publish({ configured:true, connection:'connected' });
    await manager.loadCache();
    assert.deepEqual(manager.publicState().assignmentStats.currentAssignment.utmost, expected);
    assert.deepEqual(assignmentStats.currentAssignment.utmost, expected);
    manager.applyBootstrap({ assignmentStats, roster, snapshot, utmostSharing:{ date, found:true, sharer:roster.at(-1).name } });
    manager.on('state', sync);
    host = await open('host', 400, 800);
    await host.until(`$('utmostEligibleList').querySelector('button') && currentUtmostSegments[0].active`);
    await host.click('#showUtmost');
    assert.deepEqual(await host.js('assignmentPayload().utmost'), expected);
  }
  const paragraphs = [
    '清晨，窗外的鳥聲喚醒了我。我翻開聖經，把今天的第一段時間留給神。',
    '昨天，我和一位朋友起了爭執。讀到饒恕的話，我決定先打電話向他道歉。',
    '主啊，求祢賜我勇氣，讓我願意聽完朋友的心聲，也誠實說出自己的虧欠。'
  ];
  material = { ok:true, label:'竭誠獻上', title:'在盼望中等候', dateKey:date, body:paragraphs.join('\n\n') };
  await reopen();
  const part = i => host.click(`#utmostAssignments .assignment-card:nth-child(${i})`);
  const pick = i => host.click(`#utmostEligibleList [data-member-id=u${i}]`);
  const next = () => host.js(`document.querySelector('.reading-handoff')?.textContent || ''`);
  const contents = () => host.js(`[...document.querySelectorAll('.reading-text p span')].map(e=>e.textContent)`);
  const labels = () => screen.js(`[...document.querySelectorAll('.manual-sheet .utmost-paragraph')].map(e=>e.dataset.paragraph)`);
  async function showArticle(name, width = 400, height = 840, scale = '1.24') {
    await host.size(width, height);
    await host.js(`$('hostSize').value='${scale}'; updateHostDisplayScale(); window.scrollTo(0,0)`);
    await wait(150);
    assert.ok(await host.js(`document.body.scrollWidth <= innerWidth`));
    assert.ok(await host.js(`$('stageChoices').childElementCount === 0 && !$('stageNext').textContent`));
    await host.capture(name);
  }
  const stats = async ids => {
    const result = await service.assignmentSummary('demo', date);
    assert.deepEqual(result.currentAssignment.utmost, ids);
    assert.equal(Object.keys(result.memberStats).length, new Set(ids).size);
    for (const id of ids) assert.equal(result.memberStats[id].totalCount, 1);
  };
  const project = async () => {
    screen = await open('renderer', 405, 720);
    sync(manager.publicState());
    await screen.until('!!cfg && cachedUtmost?.ok');
    await screen.js(`goFlowStep('utmost')`);
    await screen.until(`!flowTransitioning && flowStep === 'utmost'`);
    await host.until(`!$('stageReader').hidden`);
    assert.equal(await screen.js('flowContentOverflows()'), false);
  };
  await host.click('#joinPick');
  await part(1); await part(2); await part(3);
  assert.match(await host.js(`$('utmostTargetSummary').textContent`), /^連讀 第 1–3 段 · \d+ 字$/);
  await host.capture('select');
  const aaa = ['u0','u0','u0'];
  await pick(0); await stats(aaa);
  await reopen(aaa); await stats(aaa);
  assert.equal(await host.js(`$('utmostParagraphSummary').textContent`), '共 3 段・已排 1 人');
  assert.deepEqual(await contents(), paragraphs);
  await host.capture('reopened');
  await project();
  await showArticle('utmost-xl');
  assert.ok(await host.js(`$('reading-1-0').getBoundingClientRect().bottom < innerHeight`));
  assert.equal(await next(), '');
  await part(2); await pick(1); await stats(['u0','u1','u0']);
  await part(1);
  assert.equal(await next(), '接著由 林平安 朗讀');
  assert.equal(await screen.js(`document.querySelectorAll('.utmost-stop').length`), 2);
  await showArticle('split',400,840,'1'); await screen.capture('split-screen');
  await part(2);
  assert.equal(await next(), '接著由 王小明 朗讀');
  await host.capture('return');
  await host.click('#undoPick'); await stats(aaa);
  assert.deepEqual(await contents(), paragraphs);
  assert.equal(await next(), '');
  assert.equal(await screen.js(`document.querySelectorAll('.utmost-stop').length`), 0);
  assert.deepEqual(await screen.js(`[...document.querySelectorAll('.utmost-paragraph')].map(p=>p.textContent)`), paragraphs);
  await host.capture('undo'); await screen.capture('undo-screen');
  console.log('PASS three selected slots, disk reload, new service/client/host, A-B-A, both handoffs and undo');

  screen.win.destroy(); screen = null; stage = null;
  await manager.saveAssignments({date,scripture:[],utmost:[]});
  const sections = [{ name:'默想', text:paragraphs[0] }, { name:'禱告', text:paragraphs.slice(1).join('\n\n') }];
  material = { ...material, label:'嚴肅會禱告手冊', title:'下冊第15天', entries:[{id:'下冊第15天', title:'晨間禱告', sections}] };
  await reopen();
  await part(3); await pick(1);
  await host.click('#joinPick'); await part(1); await part(3);
  assert.match(await host.js(`$('pickHint').textContent`), /已安排/);
  await part(2); await pick(0); await stats(['u0','u0','u1']);
  await project();
  assert.equal(stage.pages, 2);
  assert.deepEqual(await labels(), ['第 1 段']);
  assert.equal(await next(), '下一頁續讀');
  await showArticle('page1',400,840,'1'); await screen.capture('page1-screen');
  host.wc.sendInputEvent({type:'keyDown', keyCode:'Right'});
  host.wc.sendInputEvent({type:'keyUp', keyCode:'Right'});
  await host.until(`projection.page === 2`);
  assert.equal(await next(), '接著由 林平安 朗讀');
  assert.deepEqual(await labels(), ['第 2 段（續）','第 3 段']);
  assert.deepEqual(await screen.js('flowPages.flatMap(p=>p.paragraphs)'), paragraphs);
  assert.equal(await screen.js('flowContentOverflows()'), false);
  await showArticle('manual-xl'); await screen.capture('page2-screen');
  await showArticle('narrow',320,700);
  assert.ok(await host.js(`$('reading-1-0').getBoundingClientRect().bottom < innerHeight`));
  await host.size(400,800);
  await host.js(`$('hostSize').value='1'; updateHostDisplayScale()`);
  await part(2); await pick(2);
  assert.deepEqual(await host.js('assignmentPayload().utmost'), ['u0','u2','u1']);
  assert.equal(await screen.js('flowPageIndex'), 1);
  assert.deepEqual(await labels(), ['第 2 段','第 3 段']);
  await host.click('#undoPick');
  assert.deepEqual(await labels(), ['第 2 段（續）','第 3 段']);
  console.log('PASS manual two slots across two pages, occupied slot protected, handoff and narrow window');

  screen.win.destroy(); screen = null; stage = null;
  await manager.saveAssignments({date,scripture:[],utmost:[]});
  const longText = '在這個安靜的早晨，讓我們記念那些獨自照顧家人的朋友。' +
    '也求祢教我們學習聆聽，在別人願意開口時放下自己的工作，給他足夠的時間說完心裡的話。'.repeat(20) +
    '讓每一個走進這個家的朋友都感受到祢的愛。';
  const manual = [paragraphs[0],paragraphs[1],longText];
  const text = manual.join('\n\n');
  material = {...material, body:text, entries:[{id:'下冊第15天', title:'為家人與朋友禱告', sections:[{name:'正文',text}]}]};
  await reopen();
  await host.click('#joinPick'); await part(1); await part(2); await pick(0);
  await host.click('#utmostAssignments .reading-card:nth-child(3) .reading-pick');
  await pick(1); await stats(['u0','u0','u1']);
  await project();
  assert.ok(stage.pages >= 3);
  assert.deepEqual((await labels()).slice(0,2), ['第 1 段','第 2 段']);
  assert.equal(await screen.js('flowPages.flatMap(p=>p.paragraphs).join(\'\')'),manual.join(''));
  await screen.capture('manual-screen');
  await showArticle('manual-together-xl',416,900);
  const preview = (await contents())[2];
  assert.ok(preview.startsWith(longText.slice(0,15)) && preview.endsWith(longText.slice(-14)) && preview.includes('……'));
  await host.click('.expand-paragraph');
  assert.deepEqual(await contents(), manual);
  await host.capture('expanded');
  await host.click('.expand-paragraph');
  assert.equal((await contents())[2],preview);
  host.wc.sendInputEvent({type:'keyDown', keyCode:'Right'});
  host.wc.sendInputEvent({type:'keyUp', keyCode:'Right'});
  await host.until(`projection.page === 2`);
  assert.equal(await next(), '下一頁續讀');
  assert.equal(await screen.js('flowContentOverflows()'), false);
  await screen.capture('long-screen');
  console.log('PASS full text and exact paragraph numbers, expansion, collapse and multi-page single paragraph');

  screen.win.destroy(); screen = null; stage = null;
  await manager.saveAssignments({date,scripture:[],utmost:[]});
  const four = [...paragraphs,'當夜幕低垂，我把這一天遇見的人帶到主面前，為每一份和好的機會感謝祂。'];
  material = {ok:true, dateKey:date, label:'竭誠獻上', title:'和好的一步', body:four.join('\n\n')};
  await reopen();
  const first = '#utmostAssignments .assignment-card:first-child';
  assert.deepEqual(await host.js(`[...document.querySelectorAll('${first} .reading-text b')].map(el=>el.textContent)`),['第 1 段','第 2 段']);
  assert.deepEqual(await contents(),four);
  await host.click(first+' .reading-pick'); await pick(0); await stats(['u0']);
  await project();
  await showArticle('utmost-group-xl',416,900);
  assert.ok(await host.js(`$('reading-0-1').getBoundingClientRect().bottom < innerHeight`));
  assert.deepEqual(await screen.js(`[...document.querySelectorAll('.utmost-paragraph')].map(p=>p.textContent)`),four);
  await screen.capture('utmost-group-screen');
  console.log('PASS two original paragraphs within a single pre-planned reading range');
  assert.deepEqual(errors, []);
  const trial = new PresenceManager({localTrial:true});
  await trial.saveAssignments({date, scripture:[], utmost:aaa});
  const restored = new PresenceManager({localTrial:true});
  restored.applyBootstrap({roster,snapshot,assignmentStats:{date}});
  assert.deepEqual(restored.publicState().assignmentStats.currentAssignment.utmost, aaa);
  console.log('PASS local trial file reload');
}

app.on('quit', () => fs.rmSync(home, { recursive:true, force:true, maxRetries:3 }));
app.whenReady().then(run).then(() => app.quit()).catch(error => { console.error(error, errors); app.exit(1); });