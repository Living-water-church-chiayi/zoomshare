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
  const paragraphs = ['天還沒有全亮。','我們安靜片刻。','一起獻上感謝。'];
  material = { ok:true, label:'竭誠獻上', title:'在盼望中等候', dateKey:date, body:paragraphs.join('\n\n') };
  await reopen();
  const part = i => host.click(`#utmostAssignments .assignment-card:nth-child(${i})`);
  const pick = i => host.click(`#utmostEligibleList [data-member-id=u${i}]`);
  const next = () => host.js(`$('stageNext').textContent`);
  const choices = () => host.js(`[...$('stageChoices').children].map(e=>e.textContent)`);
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
  assert.equal(await host.js(`$('utmostTargetSummary').textContent`), '連讀 第 1–3 段 · 18 字');
  await host.capture('select');
  const aaa = ['u0','u0','u0'];
  await pick(0); await stats(aaa);
  await reopen(aaa); await stats(aaa);
  assert.equal(await host.js(`$('utmostParagraphSummary').textContent`), '共 3 段・已排 1 人');
  assert.equal(await host.js(`$('joinedReaders').textContent`), '第 1–3 段 王小明');
  await host.capture('reopened');
  await project();
  assert.deepEqual(await choices(), ['第 1–3 段 王小明']);
  assert.equal(await next(), '最後一頁');
  await part(2); await pick(1); await stats(['u0','u1','u0']);
  assert.deepEqual(await choices(), ['第 1 段 王小明','第 2 段 林平安','第 3 段 王小明']);
  assert.equal(await next(), '接著由 林平安 朗讀');
  assert.equal(await screen.js(`document.querySelectorAll('.utmost-stop').length`), 2);
  await host.capture('split'); await screen.capture('split-screen');
  await host.click('#stageChoices button:nth-child(2)');
  assert.equal(await next(), '接著由 王小明 朗讀');
  await host.capture('return');
  await host.click('#undoPick'); await stats(aaa);
  assert.deepEqual(await choices(), ['第 1–3 段 王小明']);
  assert.equal(await next(), '最後一頁');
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
  assert.deepEqual(await choices(), ['第 1–2 段 王小明']);
  assert.equal(await next(), '下一頁續讀');
  await host.capture('page1'); await screen.capture('page1-screen');
  host.wc.sendInputEvent({type:'keyDown', keyCode:'Right'});
  host.wc.sendInputEvent({type:'keyUp', keyCode:'Right'});
  await host.until(`projection.page === 2`);
  assert.deepEqual(await choices(), ['第 1–2 段 王小明','第 3 段 林平安']);
  assert.equal(await next(), '接著由 林平安 朗讀');
  assert.deepEqual(await screen.js(`[...document.querySelectorAll('.manual-sheet .scripture-reader')].map(e=>e.textContent)`),
    ['第 1–2 段（續）','第 3 段']);
  assert.deepEqual(await screen.js('flowPages.flatMap(p=>p.paragraphs)'), paragraphs);
  assert.equal(await screen.js('flowContentOverflows()'), false);
  await host.capture('page2'); await screen.capture('page2-screen');
  await host.size(320,700);
  await host.js(`$('hostSize').value='1.24'; updateHostDisplayScale()`);
  await wait(150);
  assert.ok(await host.js(`document.body.scrollWidth <= innerWidth`));
  await host.capture('narrow');
  await host.size(400,800);
  await host.js(`$('hostSize').value='1'; updateHostDisplayScale()`);
  await host.click('#stageChoices button:nth-child(2)');
  await part(2); await pick(2);
  assert.deepEqual(await choices(), ['第 2 段 陳信義','第 3 段 林平安']);
  assert.equal(await host.js(`$('stageChoices').querySelector('[aria-pressed=true]').textContent`),'第 3 段 林平安');
  assert.equal(await screen.js('flowPageIndex'), 1);
  assert.equal(await screen.js(`document.querySelector('.manual-sheet .scripture-reader').textContent`),'第 2 段');
  await host.click('#undoPick');
  assert.equal(await screen.js(`document.querySelector('.manual-sheet .scripture-reader').textContent`),'第 1–2 段（續）');
  assert.deepEqual(errors, []);
  console.log('PASS manual two slots across two pages, occupied slot protected, handoff and narrow window');
  const trial = new PresenceManager({localTrial:true});
  await trial.saveAssignments({date, scripture:[], utmost:aaa});
  const restored = new PresenceManager({localTrial:true});
  restored.applyBootstrap({roster,snapshot,assignmentStats:{date}});
  assert.deepEqual(restored.publicState().assignmentStats.currentAssignment.utmost, aaa);
  console.log('PASS local trial file reload');
}

app.on('quit', () => fs.rmSync(home, { recursive:true, force:true, maxRetries:3 }));
app.whenReady().then(run).then(() => app.quit()).catch(error => { console.error(error, errors); app.exit(1); });