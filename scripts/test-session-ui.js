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
    title1:'靈修班即將開始', title2:'歡迎聖靈與我們同在', title3:'讓我們一起預備聖經', scriptureLabel:'本日經文：',
    preparationTime: '10:00', dateAuto: true, scriptureBook: '約翰福音', scriptureStartCh: 1,
    scriptureEndCh: 1, scriptureStartV: 1, scriptureEndV: 8, musicVolume: .3, scheduleEnabled: false,
    readingExtra: '竭誠獻上', worshipTitle: '測試曲目', worshipTitleUrl: 'https://youtu.be/aaaaaaaaaaa',
    worshipUrl: 'https://youtu.be/aaaaaaaaaaa'
  };
  let stage, history = {};
  const calendar = require('../src/devotional-date');
  calendar.configure(cfg.preparationTime);
  cfg.worshipByDate = { [calendar.dateKey()]: { ...cfg } };
  let fail = false;
  let finishDownload, downloads = 0, installs = 0, peer;
  const updates = require('../src/app-updates').createAppUpdates({
    enabled:true, current:'1.0.56', manual:false,
    lookup:async () => ({version:'1.0.57',available:true}),
    download:() => new Promise(resolve => { downloads++; finishDownload = resolve; }),
    flush:async () => {}, install:() => { installs++; return {ok:true}; },
    notify:state => {
      window.webContents.send('app:update-state',state);
      if (peer && !peer.isDestroyed()) peer.webContents.send('host:update-state',state);
    }
  });
  for (const [channel, owner] of [['app:update','main'],['host:app-update','host']]) {
    ipcMain.handle(channel, (_,action,revision) => action === 'state' ? updates.snapshot() : updates.command(action,revision,owner));
  }
  ipcMain.on('stage:state', (_, value) => { stage = value; updates.setLive(!!stage.locked || stage.step !== 'cover'); });
  for (const [channel, result] of Object.entries({
    'app:version':'1.0.56', 'cache:size': 0, 'ytdlp:status': {}, 'schedule:clear-expired': false, 'win:mode': true,
    'stage:current': null, 'host:worship-playback':{active:false}, 'presence:state':{configured:false}, 'host:scripture-current':null,
    'host:utmost-today': { ok:true, label:'竭誠獻上', body:'測試內容' },
    'native-audio:available': false, 'native-audio:command': { ok: true },
    'bible:passage': { ok: true, body: '1 測試經文' },
    'utmost:today': { ok: true, title: '測試教材', label: '竭誠獻上', body: '第一段。\n\n第二段。' }
  })) ipcMain.handle(channel, () => result);
  let available = true;
  let finishOld;
  ipcMain.handle('media:status', () => ({ cached: available }));
  ipcMain.handle('media:ensure', (_, { url }) => {
    if (url.endsWith('bbbbbbbbbbb')) return new Promise(resolve => { finishOld = resolve; });
    return available ? { ok: true } : { ok: false, error: '測試斷線' };
  });
  let metadataReply, delayedTitle = false;
  ipcMain.handle('youtube:metadata', () => delayedTitle ? new Promise(resolve => { metadataReply = resolve; }) : ({ ok: true, title: '測試曲目' }));
  const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'song-dates-'));
  const file = path.join(directory, 'mock.json');
  ipcMain.handle('config:get', () => ({cfg: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : cfg}));
  ipcMain.handle('config:set', (_, value) => {
    if (fail) throw new Error('simulated disk failure');
    cfg = value;
    fs.writeFileSync(file, JSON.stringify(cfg));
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
  assert.ok(await js("$('canvas').classList.contains('no-background')"));
  await js("setBackground('data:image/png;base64,AA==')");
  await until("$('canvas').classList.contains('no-background') && $('bgImage').style.backgroundImage === 'none'");
  // Only a real, thin screenshot rim should trigger overscan. Replacing the
  // image must also clear an earlier inset, even if decoding finishes late.
  assert.deepEqual(await js(`(async () => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const results = [];
    for (const width of [1560, 1600, 1640]) {
      canvas.width = width;
      canvas.height = 900;
      ctx.fillStyle = '#679c38';
      ctx.fillRect(0, 0, width, 900);
      const clean = canvas.toDataURL();
      const image = new Image();
      image.src = clean;
      await image.decode();
      const clear = photoBorderInsets(image) === '';
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, width, 4);
      const framed = canvas.toDataURL();
      image.src = framed;
      await image.decode();
      const inset = photoBorderInsets(image);
      setBackground(framed);
      setBackground(clean);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      results.push(clear && inset.startsWith('calc(-5 *') && !$('bgImage').style.inset &&
        getComputedStyle($('bgImage')).backgroundSize === 'cover');
    }
    setBackground('');
    return results;
  })()`), [true, true, true]);
  // A broad photo has a horizontal crop. Moving it should preserve both the
  // aspect ratio and the actual projection overlay in the live preview.
  await js(`(() => {
    const image = document.createElement('canvas');
    image.width = 2400; image.height = 900;
    const ctx = image.getContext('2d');
    ctx.fillStyle = '#367a51'; ctx.fillRect(0,0,2400,900);
    setBackground('data:image/png;base64,AA==');
    setBackground(image.toDataURL());
    openSettings('general');
  })()`);
  await until(`$('photoPreview').getAttribute('aria-orientation') === 'horizontal' && $('photoPreview').querySelector('.date')`);
  assert.ok(await js("!$('canvas').classList.contains('no-background')"));
  assert.equal(await js("getComputedStyle($('toolbar')).visibility"), 'hidden');
  assert.deepEqual(await js(`(() => {
    const preview = $('photoPreview');
    const result = [preview.querySelector('.reading').textContent === $('readingLines').textContent,
      preview.querySelectorAll('[id]').length, $('photoReset').disabled];
    preview.dispatchEvent(new KeyboardEvent('keydown', {key:'End',bubbles:true}));
    result.push(getComputedStyle($('bgImage')).backgroundPosition, getComputedStyle(preview.querySelector('.bg-image')).backgroundPosition);
    $('photoWhole').click();
    result.push(getComputedStyle($('bgImage')).backgroundSize, preview.tabIndex);
    $('photoWhole').click();
    result.push(getComputedStyle($('bgImage')).backgroundPosition);
    $('photoReset').click();
    result.push(getComputedStyle($('bgImage')).backgroundPosition, getComputedStyle($('bgImage')).backgroundSize);
    closeSettings(); setBackground('');
    return result;
  })()`), [true,0,true,'100% 0%','100% 0%','contain',-1,'100% 0%','50% 0%','cover']);
  const preview = async name => {
    if (!process.env.UPDATE_PREVIEW) return;
    await wait(260);
    fs.writeFileSync(process.env.UPDATE_PREVIEW + '-' + name + '.png', (await wc.capturePage()).toPNG());
  };
  await updates.start();
  await until("$('coverUpdate').offsetHeight > 0");
  await preview('cover');
  for (const [width,height] of [[480,270],[980,552]]) {
    window.setContentSize(width,height);
    await until(`innerWidth === ${width}`);
    assert.ok(await js("$('coverUpdate').getBoundingClientRect().bottom <= document.querySelector('.overlay-top').getBoundingClientRect().top"));
  }
  await js("$('coverDefer').click()");
  await until("$('coverUpdate').hidden && $('softwareCheck').textContent === '查看更新'");
  await js("openSettings('general');$('softwareCheck').click()");
  await until("!$('softwareInstall').hidden && $('coverUpdate').offsetHeight === 0");
  await preview('settings');
  await js("$('softwareInstall').click();$('softwareInstall').click()");
  await until("!$('softwareProgress').hidden");
  assert.equal(downloads,1);
  updates.progress(42);
  await until("$('softwareProgress').value === 42");
  await preview('progress');
  await js("closeSettings(); setLiveStep('worship')");
  await until("$('coverUpdate').hidden");
  finishDownload({ok:true});
  await wait(60);
  assert.equal(installs,0);
  await js("setLiveStep('cover')");
  await until("$('coverUpdateTitle').textContent.includes('已下載完成')");
  assert.equal(stage.video, '已備妥');
  assert.ok(stage.material.includes('測試教材'));
  assert.deepEqual(await js(`(() => {
    const today = appDateKey();
    const saved = cachedUtmost;
    const lines = [];
    for (const value of [
      {ok:true, label:'嚴肅會禱告手冊',entries:[{id:'上冊第1週'}]},
      {ok:true, label:'嚴肅會禱告手冊',entries:[{id:'上冊第2週'}]},
      {ok:true, label:'休息',rest:true,title:'小年夜休息'},
      {ok:false,label:'嚴肅會禱告手冊',plannedKeys:['下冊第1天'],error:'正文缺漏'}
    ]) {
      acceptDevotional(value, today);
      lines.push($('readingLines').lastChild.textContent.replace('2027 全國',''));
      if (value.rest) lines.push($('readingLines').children.length);
    }
    cachedUtmostDateKey = '2000-01-01'; applyCover(null);
    lines.push($('readingLines').lastChild.textContent);
    acceptDevotional(saved, today);
    return lines;
  })()`), ['嚴肅會禱告手冊（上）第1週','嚴肅會禱告手冊（上）第2週','小年夜休息',1,'嚴肅會禱告手冊（下）第1天','教材待確認']);
  await js("openSettings('media'); $('songs').open = true");
  await until("!!$('songScope').textContent");
  assert.equal(Object.keys(history).length, 0);
  await js("$('songConfirm').click()");
  await until("$('songStatus').textContent.includes('已儲存')");
  assert.ok((await js("$('songList').textContent")).includes('常用 1 週'));
  const songRows = await js(`Array.from($('songList').querySelectorAll(':scope > div'), row => {
    const label = row.querySelector('small');
    const title = row.querySelector('span');
    return [label.textContent, title.textContent, title.getBoundingClientRect().left,
      label.getBoundingClientRect().right <= title.getBoundingClientRect().left];
  })`);
  assert.ok(songRows.some(([label, title]) => label === '本週' && title && title !== '尚無紀錄'));
  assert.ok(songRows.some(([label, title]) => label === '上週' && title === '尚無紀錄'));
  assert.ok(songRows.every(([, , left, fits]) => fits && left === songRows[0][2]), 'song titles must align after the date column');
  if (process.env.SESSION_PREVIEW) {
    await js("$('songList').scrollIntoView({ block: 'center' })");
    await wait(350);
    fs.writeFileSync(process.env.SESSION_PREVIEW, (await wc.capturePage()).toPNG());
  }
  await js("$('songs').open=false");
  assert.match(await js("$('weeklySummary').textContent"), /本週已確認/);
  peer = new BrowserWindow({ show:false, webPreferences:{ session:sandbox, sandbox:true, preload:path.resolve(__dirname,'../src/host/host-preload.js') } });
  await peer.loadFile(path.resolve(__dirname, '../src/host/index.html'));
  await wait(100);
  assert.equal(await peer.webContents.executeJavaScript("$('updateHeadline').textContent"), await js("$('coverUpdateTitle').textContent"));
  await peer.webContents.executeJavaScript("$('deferUpdate').click()");
  await until("$('softwareCheck').textContent === '查看更新'");
  await js("$('softwareCheck').click()");
  await until("!$('softwareInstall').hidden");
  const originalInk = await js("getComputedStyle($('readingLines')).color");
  assert.equal(await js("$('pinToolbar').checked"), false);
  await js(`$('flowScreen').dataset.step = 'scripture';
    renderFlowPageContent({type:'scripture', verses:[{ch:1, v:1, text:'測試經文'}]})`);
  for (const [theme, accent] of Object.entries({pine:'rgb(35, 94, 80)', walnut:'rgb(131, 76, 46)', plum:'rgb(112, 72, 130)', ocean:'rgb(23, 89, 151)'})) {
    await peer.webContents.executeJavaScript(`$('hostTheme').value='${theme}'; $('hostTheme').dispatchEvent(new Event('change'))`);
    await until(`$('settingsPanel').dataset.theme === '${theme}'`);
    assert.deepEqual(await js(`[
      getComputedStyle($('dateText')).backgroundColor, getComputedStyle($('scriptureLabel')).color,
      getComputedStyle($('readingLines').parentNode).borderLeftColor, getComputedStyle($('readingLines')).color,
      getComputedStyle(document.querySelector('.flow-topbar')).backgroundColor,
      getComputedStyle(document.querySelector('.scripture-verse-number')).backgroundColor
    ]`), [accent, accent, accent, originalInk, accent, accent]);
  }
  await js("delete $('flowScreen').dataset.step; $('flowContent').replaceChildren()");
  peer.destroy();
  updates.hostClosed();
  await js("$('softwareInstall').click()");
  await until("$('softwareStatus').textContent.includes('正在安裝')");
  assert.equal(installs,1);
  assert.equal(downloads,1);
  updates.installationFailed();
  await until("$('softwareInstall').textContent.includes('重試')");
  available = false;
  const changeSong = id => js(`$('inWorshipUrl').value='https://youtu.be/${id}'; $('inWorshipUrl').dispatchEvent(new Event('change'))`);
  await changeSong('bbbbbbbbbbb');
  for (let n=0; n<100 && !finishOld; n++) await wait(10);
  assert.ok(finishOld);
  await changeSong('ccccccccccc');
  await until("$('videoStatus').textContent.includes('測試斷線') && !$('retryVideo').hidden");
  assert.ok(await js("$('tryIn').disabled && $('tryOut').disabled"));
  finishOld({ok:true});
  await wait(80);
  assert.equal(stage.video,'下載失敗');
  assert.match(await js("$('weeklySummary').textContent"), /與本機設定不同/);
  assert.equal(Object.values(history)[0].id,'aaaaaaaaaaa');
  available = true;
  await js("$('retryVideo').click()");
  await until("$('videoStatus').textContent === '已備妥'");
  assert.ok(await js("!$('tryIn').disabled && !$('tryOut').disabled"));
  assert.deepEqual(await js(`(() => {
    videoDuration = 8; updateRangeTracks();
    $('startTrack').value = '2'; $('startTrack').dispatchEvent(new Event('input'));
    document.querySelector('[data-adjust=start][value="1"]').click();
    $('endTrack').value = '1'; $('endTrack').dispatchEvent(new Event('input'));
    const range = [editorSong().worshipStartSeconds,editorSong().worshipEndSeconds];
    $('worshipEndSeconds').value = '9'; collectSettings();
    range.push(editorSong().worshipEndSeconds, $('settingsSaveHint').classList.contains('has-error'));
    fillWorshipTime('worshipEnd', null); collectSettings();
    range.push(editorSong().worshipEndSeconds, $('endTrack').value);
    $('inMusicUrl').value='https://youtu.be/ddddddddddd'; $('inMusicUrl').dispatchEvent(new Event('change'));
    return [...range, musicDesired, musicPlaying];
  })()`), [3,4,4,true,null,'8',false,false]);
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
  await js('returnToMainCover()');
  window.setContentSize(1280, 820);
  const example = async name => {
    if (!process.env.COURSE_PREVIEW) return;
    await wait(300);
    fs.writeFileSync(`${process.env.COURSE_PREVIEW}-${name}.png`, (await wc.capturePage()).toPNG());
  };
  // A fresh renderer and real temporary file exercise loading, without using any installed data.
  wc.debugger.attach('1.3');
  await wc.debugger.sendCommand('Page.enable');
  await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.instant='2026-12-27T11:00:00Z';
    window.Date=class extends Date { constructor(...args) { super(...(args.length ? args : [window.instant])); } };
  ` });
  const restart = async () => {
    await window.loadFile(path.resolve(__dirname,'../src/renderer/index.html'));
    await until("!!cachedUtmost?.ok && songDay === '2026-12-29'");
    await js("$('toolbar').classList.remove('show');$('coverUpdate').hidden=true");
  };
  const original = { ...cfg, worshipByDate: {}, musicUrl: '', worshipTitle:'預設曲目', preparationTime:'10:00',
    readingExtra:'竭誠獻上\n《竭誠獻上》', scriptureDateKey:'2026-12-28' };
  fs.writeFileSync(file, JSON.stringify(original));
  const weekly = JSON.stringify(history);
  await restart();
  assert.equal(await js("$('dateText').textContent"),'12/29');
  const readingPosition = () => js(`document.querySelector('.overlay-bottom').getBoundingClientRect().top`);
  assert.equal(await js("getComputedStyle($('toolbar')).visibility"), 'visible');
  const atRest = await readingPosition();
  await js(`showToolbar()`);
  assert.equal(await readingPosition(), atRest);
  await until(`!$('toolbar').classList.contains('show')`);
  assert.equal(await readingPosition(), atRest);
  for (const pinned of [true,false]) {
    await js(`openSettings(); $('pinToolbar').click()`);
    await until(`cfg.pinToolbar===${pinned} && $('settingsSaveHint').textContent==='已儲存'`);
    assert.equal(JSON.parse(fs.readFileSync(file)).pinToolbar,pinned);
    await restart();
    assert.deepEqual(await js(`openSettings();[cfg.pinToolbar,$('pinToolbar').checked]`),[pinned,pinned]);
    await js(`closeSettings()`);
  }
  const lines = () => js("Array.from($('readingLines').children, el => el.textContent)");
  await js("cfg.scheduleEnabled=true;applyCover(null)");
  assert.deepEqual(await lines(),['讀經進度待更新','《竭誠獻上》']);
  await example('pending');
  await js("cfg.scheduleEnabled=false;applyCover(null)");
  assert.deepEqual(await lines(),[await js('formatRef()'),'《竭誠獻上》']);
  assert.deepEqual(await js(`(() => {
    const page = createUtmostPageElement({ label:'《竭誠獻上》', title:'《竭誠獻上》', hasHandoffs:true });
    return [page.querySelector('.utmost-heading').textContent, $('refPreview').textContent, $('coverDateValue').textContent];
  })()`), ['《竭誠獻上》',await js('formatRef()'),'12/29']);
  await example('reading');
  await js("cfg.dateAuto=false;cfg.dateManual='12/28';cfg.readingExtra+='\\n《另一份教材》';applyCover(null)");
  assert.equal(await js("$('dateText').textContent"),'12/28');
  assert.equal(await js('todayCNDate()'),'12月28日星期一');
  assert.deepEqual(await lines(),[await js('formatRef()'),'《竭誠獻上》','《另一份教材》']);
  await js("cfg.dateAuto=true;cfg.readingExtra='《竭誠獻上》';applyCover(null);openSettings('media')");
  const pick = day => js(`$('songDay').value='${day}';$('songDay').dispatchEvent(new Event('change'))`);
  const setSong = async (title, start, end) => {
    await js(`$('inWorshipTitle').value=${JSON.stringify(title)};fillWorshipTime('worshipStart',${start});fillWorshipTime('worshipEnd',${end});$('inWorshipTitle').dispatchEvent(new Event('input'))`);
    await until("$('settingsSaveHint').textContent==='已儲存'");
  };
  const view = () => js("[songDay, $('inWorshipTitle').value, readWorshipTime('worshipStart'), readWorshipTime('worshipEnd')]");
  const tue = ['2026-12-29','清晨的讚美',12,192], wed = ['2026-12-30','恩典之路',23,205];
  // Sunday evening in Taipei. Check the week spanning two calendar years.
  const shownDays = () => js("Array.from($('songWeek').children, button => button.dataset.date)");
  const clickDay = index => js(`$('songWeek').children[${index}].click()`);
  assert.deepEqual(await shownDays(), [tue[0],wed[0],'2026-12-31','2027-01-01']);
  assert.deepEqual(await js(`[...$('songWeek').children].map(b=>b.lastChild.textContent)`),Array(4).fill('尚未選曲'));
  assert.equal(await js(`$('songDefault')`),null);
  assert.deepEqual(await js(`currentWorshipAnnouncement()`),{title:'',url:''});
  assert.equal(await js(`editorSong().worshipUrl`),'');
  assert.equal(await js(`$('tryIn').disabled && $('tryOut').disabled`),true);
  assert.equal(await js(`$('videoStatus').textContent`),'尚未選曲');
  await clickDay(1);
  assert.equal(await js(`$('inWorshipUrl').value`),'');
  await clickDay(0);
  await changeSong('fffffffffff');
  await until("editorSong().worshipUrl.endsWith('fffffffffff')");
  await setSong(...tue.slice(1));
  assert.equal(await js("$('songWeek').firstChild.getAttribute('aria-pressed')"),'true');
  assert.equal(await js("$('songWeek').firstChild.lastChild.textContent"), tue[1]);
  assert.equal(cfg.worshipByDate[wed[0]], undefined);
  await example('tue');
  await pick(wed[0]);
  assert.equal(await js(`$('inWorshipUrl').value`),'');
  await changeSong('ggggggggggg');
  await until("editorSong().worshipUrl.endsWith('ggggggggggg')");
  await setSong(...wed.slice(1));
  await example('wed');
  assert.deepEqual(await view(),wed);
  assert.equal(await js('currentWorshipAnnouncement().title'),tue[1]);
  assert.equal(await js("$('dateText').textContent"),'12/29');
  assert.equal(await js("$('songConfirm').hidden"),true);
  await js("$('songConfirm').click();$('songToday').click()");
  assert.deepEqual(await view(),tue);
  assert.equal(cfg.worshipTitle,original.worshipTitle);
  assert.equal(cfg.scriptureDateKey,original.scriptureDateKey);
  assert.equal(JSON.stringify(history),weekly);
  await restart();
  await js("openSettings('media')");
  assert.deepEqual(await view(),tue);
  await clickDay(1);
  assert.deepEqual(await view(),wed);
  assert.equal(await js(`$('inWorshipUrl').value`),'https://youtu.be/ggggggggggg');
  assert.equal(await js(`currentWorshipAnnouncement().url`),'https://youtu.be/fffffffffff');
  assert.match(await js("$('currentMeeting').textContent"), /12\/29/);
  await js("$('dailyLink').click()");
  assert.equal(await js("$('settingsDaily').hidden"), false);
  await js("$('settingsTabMedia').click()");
  assert.deepEqual(await view(),wed);
  await pick('2027-01-05');
  assert.equal(await js(`$('inWorshipUrl').value`),'');
  assert.doesNotMatch(await js(`$('songWeek').textContent`),/單日|預設/);
  assert.deepEqual(await shownDays(), ['2027-01-05','2027-01-06','2027-01-07','2027-01-08']);
  await pick(wed[0]);
  await example('restart');
  await pick('2026-12-31');
  delayedTitle = true;
  await changeSong('eeeeeeeeeee');
  await until("editorSong().worshipUrl.endsWith('eeeeeeeeeee')");
  for (let i=0;i<100 && !metadataReply;i++) await wait(10);
  assert.ok(metadataReply);
  await pick(tue[0]);
  metadataReply({ok:true,title:'不應覆蓋別日'});
  await wait(80);
  assert.deepEqual(await view(),tue);
  await js("instant='2026-12-29T00:30:00Z'; setLiveStep('worship');instant='2026-12-29T03:00:00Z';syncSongDay()");
  assert.deepEqual(await view(),tue);
  await js("setLiveStep('cover')");
  assert.deepEqual(await view(),wed);
  assert.equal(await js("$('songWeek').firstChild.disabled"),true);
  assert.equal(await js('currentWorshipAnnouncement().title'),wed[1]);
  assert.equal(JSON.stringify(history),weekly);
  wc.debugger.detach();
  fs.rmSync(directory,{recursive:true});
  assert.deepEqual(errors.filter(msg => !msg.includes('simulated disk failure')), []);
  window.destroy();
  console.log('PASS session UI, weekly picks, save retry, clock and recovery');
}
app.whenReady().then(run).then(() => app.quit(), error => { console.error(error); app.exit(1); });
