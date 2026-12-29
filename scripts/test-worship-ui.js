'use strict';

// Use actual Chromium media events and hit testing, without touching anyone's
// worship files, network, settings or audio devices.
const { app, BrowserWindow, session } = require('electron');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setTimeout: wait } = require('node:timers/promises');

const root = path.resolve(__dirname, '..');
const renderer = path.join(root, 'src', 'renderer');
const windows = process.platform === 'win32';
const exe = windows ? 'ffmpeg.exe' : 'ffmpeg';
const bundled = path.join(root, 'resources', 'bin', windows ? 'win' : 'mac', exe);

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worship-ui-'));
  const fixture = path.join(dir, 'test.mp4');
  const isolated = session.fromPartition('worship-ui');
  isolated.webRequest.onBeforeRequest((request, done) => done({
    cancel: request.url.endsWith('/app.js') || /^https?:/.test(request.url)
  }));
  const win = new BrowserWindow({
    width: 480, height: 270, useContentSize: true, frame: false, show: false,
    webPreferences: { session: isolated, backgroundThrottling: false, sandbox: true }
  });
  const wc = win.webContents;
  const js = code => wc.executeJavaScript(code, true);
  const send = (command, params) => wc.debugger.sendCommand(command, params);
  const mouse = (type, x, y) => send('Input.dispatchMouseEvent', {
    type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: type === 'mouseMoved' ? 0 : 1
  });
  async function key(code, windowsVirtualKeyCode) {
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', {
      type, key: code === 'Space' ? ' ' : code, code, windowsVirtualKeyCode,
      ...(code === 'Enter' && type === 'keyDown' ? { text: '\r' } : {})
    });
  }
  async function until(expression) {
    for (let i = 0; i < 100; i++) {
      if (await js(expression)) return;
      await wait(30);
    }
    assert.fail('Timed out waiting for ' + expression);
  }
  try {
    execFileSync(fs.existsSync(bundled) ? bundled : exe, [
      '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=15:d=8',
      '-an', '-c:v', 'libx264', '-g', '15', '-pix_fmt', 'yuv420p', fixture
    ]);
    await win.loadFile(path.join(renderer, 'index.html'));
    wc.debugger.attach('1.3');
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await js(`
      window.api = { platform: 'win32', setConfig: async value => saves.push({...value}),
        publishWorshipPlayback: value => window.lastState = value, ytDlpStatus: async () => ({}) };
      ${fs.readFileSync(path.join(renderer, 'app.js'), 'utf8')}
      const saves = [];
      let jumps = 0;
      backToCover = () => { jumps++; };
      document.body.classList.add('plat-win');
      cfg = { worshipUrl:'song', worshipStartSeconds:1, worshipEndSeconds:null, musicVolume:0.5 };
      worshipActive = true;
      flowStep = 'worship';
      worshipPlaybackSettings = {...cfg};
      $('worshipLayer').classList.remove('hidden');
      setupWorshipControls();
      setupWorshipRangeEditing();
      showToolbar();
      window.addEventListener('keydown',handleFlowArrowNavigation);
      window.addEventListener('keydown',handleSpacePlaybackToggle);
      window.addEventListener('keydown',handleEscapeNavigation);
      const video = $('worshipVideo');
      const center = id => {
        const rect = $(id).getBoundingClientRect();
        return { x: rect.left + rect.width/2, y: rect.top + rect.height/2 };
      };
      const movie = ${JSON.stringify(pathToFileURL(fixture).href)};
      playWorshipVideo(movie, movie, false);
    `);
    await until('!video.paused && video.currentTime > 1');
    await js('document.fonts.ready.then(() => { showToolbar(); })');
    await until("document.elementFromPoint(center('wMarkOut').x, center('wMarkOut').y)?.closest('#wMarkOut')");
    const { x, y } = await js("center('wMarkOut')");
    const shift = await js("$('wTimelineTrack').getBoundingClientRect().width / 4");
    await mouse('mousePressed', x, y);
    await mouse('mouseMoved', x - shift, y);
    await until('video.paused && video.currentTime === 6 && !video.seeking');
    assert.deepEqual(await js('[lastState.marker, lastState.position, saves.length, jumps]'), ['out', 6, 0, 0]);
    await mouse('mouseMoved', x + 15, y);
    await mouse('mouseReleased', x + 15, y);
    await until('!video.seeking && video.currentTime === video.duration');
    await js("video.dispatchEvent(new Event('ended'))");
    assert.deepEqual(await js('[video.paused, lastState.marker, saves.length, jumps]'), [true, 'out', 1, 0]);
    await key('ArrowLeft', 37);
    assert.deepEqual(await js('[cfg.worshipEndSeconds, jumps]'), [7, 0]);
    const handle = await js("center('wMarkIn')");
    await mouse('mousePressed', handle.x, handle.y);
    await mouse('mouseMoved', handle.x + shift, handle.y);
    assert.equal(await js('video.currentTime'), 3);
    await key('Escape', 27);
    await mouse('mouseReleased', handle.x + shift, handle.y);
    assert.deepEqual(await js('[cfg.worshipStartSeconds, video.currentTime, lastState.marker, jumps]'), [1, 7, 'out', 0]);
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    const touch = (type, point) => send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
    await touch('touchStart', handle);
    await touch('touchMove', { x: handle.x + shift, y: handle.y });
    await until('video.currentTime === 3 && lastState.marker === "in"');
    await touch('touchCancel');
    await until('!worshipMarkerDrag && video.currentTime === 7');
    await send('Emulation.setTouchEmulationEnabled', { enabled: false });
    assert.equal(await js('saves.length'), 2);
    const out = await js("center('wMarkOut')");
    await mouse('mousePressed', out.x, out.y);
    for (const delta of [1, -2, 1, -1, 1, -2, 0]) await mouse('mouseMoved', out.x + delta * shift, out.y);
    await mouse('mouseReleased', out.x, out.y);
    await until('!video.seeking && video.currentTime === 7');
    assert.deepEqual(await js('[saves.length, cfg.worshipEndSeconds, jumps]'), [3, 7, 0]);
    assert.equal(await js(`['wMarkIn','wMarkOut','wTryIn','wTryOut','wPreviewHint','wReturn'].every(id => {
      const rect = $(id).getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight && $(id).scrollWidth <= $(id).clientWidth;
    })`), true);
    for (const edge of ['In','Out','Out']) {
      await js("$('wTry" + edge + "').click()");
      await until('!video.paused && trialEdge && !video.seeking');
      assert.equal(await js('trialEnd'), edge === 'In' ? 6 : 7);
      await js('video.currentTime = trialEnd - .15');
      await until('!trialEdge && video.paused');
      assert.equal(await js('jumps'), 0);
    }
    await key('Space', 32);
    await until('!video.paused && video.currentTime >= 1 && video.currentTime < 2');
    await js('video.currentTime = 6.8');
    await until('jumps === 1 && video.paused');
    assert.equal(await js("getComputedStyle($('toolbar')).display"), 'none');
    for (const width of [312, 355, 391, 537]) {
      await send('Emulation.setDeviceMetricsOverride',{width,height:Math.round(width*9/16),deviceScaleFactor:1,mobile:false});
      await js(`showToolbar(); $('wPreviewHint').textContent='播完進入經文'`);
      assert.ok(await js(`(() => {
        const box = id => $(id).getBoundingClientRect();
        return box('wBackTop').bottom <= box('worshipControls').top && box('wPreviewHint').height <= 18 &&
          box('wTryOut').right <= box('wReturn').left && $('worshipControls').scrollWidth <= $('worshipControls').clientWidth;
      })()`), `Worship controls at ${width}px beside a gallery`);
    }
    await send('Emulation.clearDeviceMetricsOverride');
    await js(`
      stopWorshipPlayback();
      flowStep = 'cover';
      cfg.worshipUrl = '';
      fillBookSelect();
      setupSettingsTabs();
      setupSongDays();
      $('btnSettings').focus();
      openSettings('media');
    `);
    assert.equal(await js('document.activeElement.id'), 'settingsTabMedia');
    await js(`
      $('worshipEndSeconds').value = '0';
      $('inReading').value = '保留其他變更';
      onSettingsChanged();
      $('btnClose').focus();
    `);
    assert.deepEqual(await js(`[saves.at(-1).worshipEndSeconds, saves.at(-1).readingExtra,
      $('settingsSaveHint').classList.contains('has-error'), $('settingsPanel').contains(document.activeElement)]`),
    [7, '保留其他變更', true, true]);
    await key('Escape', 27);
    assert.equal(await js('document.activeElement.id'), 'btnSettings');
    await js(`
      setFlowVisible(false);
      let otherClicks = 0;
      $('toolbar').addEventListener('click', () => otherClicks++);
      cfg.musicUrl = 'local-test';
      musicDesired = musicPlaying = true;
      setMusicSwitchState(true);
    `);
    await key('Space', 32);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Space', key: ' ', windowsVirtualKeyCode: 32, autoRepeat: true });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Space', key: ' ', windowsVirtualKeyCode: 32 });
    assert.deepEqual(await js(`[otherClicks, !!musicFadeTimer, $('btnMusic').querySelector('i').textContent]`), [0, true, 'OFF']);
    await js(`$('btnFlowNext').focus()`);
    await key('Space', 32);
    assert.deepEqual(await js(`[otherClicks, !!musicFadeTimer, $('btnMusic').querySelector('i').textContent]`), [0, false, 'ON']);
    await js(`$('btnHost').focus()`);
    await key('Space', 32);
    await until('!musicPlaying && !musicFadeTimer');
    assert.equal(await js('otherClicks'), 0);
    assert.equal(await js('document.activeElement.id'), 'btnHost');
    await key('Enter', 13);
    assert.equal(await js('otherClicks'), 1, 'Enter should activate the focused toolbar button');
    await js(`$('flowScreen').dataset.step = 'scripture'; setFlowVisible(true); $('flowNextPage').focus();`);
    assert.equal(await js("getComputedStyle(document.querySelector('.flow-footer')).opacity"), '1');
    console.log('PASS cover Space, focus and Enter, worship marker previews, cancellation, playback and invalid settings');
  } finally {
    win.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

app.whenReady().then(run).then(() => app.quit(), error => { console.error(error); app.exit(1); });
