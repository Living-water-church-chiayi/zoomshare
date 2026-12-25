'use strict';

const { app, BrowserWindow, ipcMain, session } = require('electron');
const { setTimeout: wait } = require('node:timers/promises');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Songs = require('../src/song-history');

async function run() {
  const sandbox = session.fromPartition('session-ui');
  sandbox.webRequest.onBeforeRequest((request, done) => done({ cancel: /^https?:/.test(request.url) }));
  const window = new BrowserWindow({ width: 980, height: 552, show: false, frame: false,
    webPreferences: { session: sandbox, sandbox: true, backgroundThrottling: false,
      preload: path.resolve(__dirname, '../src/preload.js') } });
  let cfg = {
    preparationTime: '10:00', dateAuto: true, scriptureBook: '約翰福音', scriptureStartCh: 1,
    scriptureEndCh: 1, scriptureStartV: 1, scriptureEndV: 8, musicVolume: .3, scheduleEnabled: false,
    readingExtra: '竭誠獻上', worshipTitle: '測試曲目', worshipTitleUrl: 'https://youtu.be/aaaaaaaaaaa',
    worshipUrl: 'https://youtu.be/aaaaaaaaaaa'
  };
  let stage, history = {};
  let fail = false;
  ipcMain.on('stage:state', (_, value) => { stage = value; });
  for (const [channel, result] of Object.entries({
    'app:version':'1.0.54', 'cache:size': 0, 'ytdlp:status': {}, 'schedule:clear-expired': false, 'win:mode': true,
    'media:status': { cached: true }, 'native-audio:available': false, 'native-audio:command': { ok: true },
    'bible:passage': { ok: true, body: '1 測試經文' },
    'utmost:today': { ok: true, title: '測試教材', label: '竭誠獻上', body: '第一段。\n\n第二段。' }
  })) ipcMain.handle(channel, () => result);
  ipcMain.handle('config:get', () => ({cfg}));
  ipcMain.handle('config:set', (_, value) => {
    if (fail) throw new Error('simulated disk failure');
    cfg = value;
    return { ok:true };
  });
  ipcMain.handle('songs:weekly', (_, input) => {
    if (input) history = Songs.select(history, stage.date, input);
    return { local:true, ...Songs.summary(history, stage.date) };
  });
  const wc = window.webContents;
  const js = code => wc.executeJavaScript(code, true);
  const errors = [];
  wc.on('console-message', details => { if (details.level === 'error') errors.push(details.message); });
  async function until(expression) {
    for (let i = 0; i < 100; i++) {
      if (await js(expression)) return;
      await wait(30);
    }
    assert.fail('Timed out ' + expression + ' ' + errors.join(', '));
  }
  await window.loadFile(path.resolve(__dirname, '../src/renderer/index.html'));
  await until('!!cachedUtmost?.ok && !!cachedBible?.ok');
  assert.equal(stage.video, '已備妥');
  assert.ok(stage.material.includes('測試教材'));
  await js("openSettings('media'); $('songs').open = true");
  await until("!!$('songScope').textContent");
  assert.equal(Object.keys(history).length, 0);
  await js("$('songConfirm').click()");
  await until("$('songStatus').textContent.includes('已儲存')");
  assert.ok((await js("$('songList').textContent")).includes('常用 1 週'));
  if (process.env.SESSION_PREVIEW) {
    await wait(350);
    fs.writeFileSync(process.env.SESSION_PREVIEW, (await wc.capturePage()).toPNG());
  }
  fail = true;
  await js("selectSettingsTab('daily'); $('preparationTime').value = '09:15'; $('preparationTime').dispatchEvent(new Event('change'))");
  await until("!$('retrySave').hidden");
  fail = false;
  await js("$('retrySave').click()");
  await until("$('settingsSaveHint').textContent === '已儲存'");
  assert.equal(cfg.preparationTime, '09:15');
  assert.equal(await js("appDateKey(new Date('2026-12-31T01:15:00Z'))"), '2027-01-01');
  await js("closeSettings(); goFlowStep('utmost')");
  await until("!flowTransitioning && flowStep === 'utmost'");
  assert.equal(stage.locked, stage.date);
  assert.equal(stage.page, 1);
  wc.send('stage:action','finish');
  await until("!flowTransitioning && flowStep === 'cover'");
  assert.ok(stage.recover);
  assert.equal(stage.locked, '');
  wc.send('stage:action','reopen');
  await until("!flowTransitioning && flowStep === 'utmost'");
  assert.equal(stage.page, stage.pages);
  assert.deepEqual(errors.filter(msg => !msg.includes('simulated disk failure')), []);
  window.destroy();
  console.log('PASS session UI, weekly picks, save retry, clock and recovery');
}
app.whenReady().then(run).then(() => app.quit(), error => { console.error(error); app.exit(1); });
