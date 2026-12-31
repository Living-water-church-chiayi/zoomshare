'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { scriptureSegments } = require('../src/assignment-shared');

const projectRoot = path.resolve(__dirname, '..');
const mainSource = fs.readFileSync(path.join(projectRoot, 'src', 'main.js'), 'utf8');
const rendererSource = fs.readFileSync(path.join(projectRoot, 'src', 'renderer', 'app.js'), 'utf8');
const rendererHtml = fs.readFileSync(path.join(projectRoot, 'src', 'renderer', 'index.html'), 'utf8');

/*
 * Extract the function declaration from the real application source. This keeps
 * the tests executable in plain Node without loading Electron or booting the UI,
 * while ensuring the implementation under test is not copied into this file.
 */
function extractFunction(source, name) {
  const startMatch = new RegExp(`\\b(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(startMatch, `Cannot find function ${name} in application source`);

  const start = startMatch.index;
  const openingBrace = source.indexOf('{', startMatch.index + startMatch[0].length);
  assert.notEqual(openingBrace, -1, `Cannot find opening brace for ${name}`);

  let depth = 0;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (let i = openingBrace; i < source.length; i += 1) {
    const char = source[i];
    const next = source[i + 1];

    if (lineComment) {
      if (char === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }

    if (char === '/' && next === '/') {
      lineComment = true;
      i += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      blockComment = true;
      i += 1;
      continue;
    }
    if (char === '\'' || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }

  assert.fail(`Cannot find closing brace for ${name}`);
}

function loadFunctions(source, names, globals = {}) {
  const context = vm.createContext({
    URL,
    Date,
    Intl,
    Number,
    String,
    parseInt,
    encodeURIComponent,
    DevotionalDate: { ...require('../src/devotional-date'), configure() {} },
    crypto,
    DownloadProgress: require('../src/download-progress').DownloadProgress,
    HOST_MIN_HEIGHT: require('../src/zoom-panels').HOST_MIN_HEIGHT,
    restoreHostHeight: require('../src/zoom-panels').restoreHostHeight,
    hostHeightRestore: null,
    flowFooterHovered: false,
    activeWorshipRange: null,
    worshipPlaybackSettings: null,
    worshipRangeFinished: false,
    worshipRangePreview: false,
    worshipMarkerDrag: null,
    worshipMarkerPreview: null,
    pendingSettingsSave: 0, savedCutoff: undefined, cfg: {}, clearEdits() {}, renderConsole() {}, flowStep: 'cover', trialEdge: '', settingsTrial: false, sendStage() {}, setLiveStep() {}, checkVideo() {}, cachedRest: () => false,
    worshipTransportToken: 0,
    worshipEnvelopeVolume: 1,
    worshipEnvelopeTimer: 1,
    applyWorshipEnvelope() {},
    handleMediaProgress() {},
    renderWorshipTimeline() {},
    publishWorshipPlayback() {},
    songDay: '', appDateKey: () => '', editorSong: () => context.cfg, songForDay: () => context.cfg,
    saveSongDraft() {}, syncSongDay() {},
    ...globals
  });
  const declarations = names.map((name) => extractFunction(source, name)).join('\n');
  const exportsExpression = names.map((name) => `${name}: ${name}`).join(', ');
  const script = new vm.Script(
    `'use strict';\n${declarations}\nglobalThis.__runtimeTests = { ${exportsExpression} };`,
    { filename: 'extracted-application-functions.js' }
  );
  script.runInContext(context, { timeout: 1000 });
  return context.__runtimeTests;
}

const tests = [];
function test(name, run) {
  tests.push({ name, run });
}

// Values created inside vm contexts have different prototypes from values in
// this Node process. Convert them to plain JSON values before deep comparison.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function scriptureFixture(count) {
  return Array.from({ length: count }, (_, index) => ({
    chapter: 1,
    number: index + 1,
    text: `第 ${index + 1} 節`,
    continuation: false,
    startsChapter: index === 0,
    key: `1:${index + 1}:${index}`
  }));
}

function loadScripturePaginationFunctions(pageFits) {
  return loadFunctions(
    rendererSource,
    ['logicalVerseCount', 'buildScripturePagesByFit'],
    {
      scripturePageFits: pageFits,
      // Oversized-verse behavior has its own focused tests below. Keeping this
      // stub identity-like makes page distribution deterministic.
      splitOversizedScriptureVerse: (verse) => [verse]
    }
  );
}

test('compares real application versions without lexicographic mistakes', () => {
  const { versionParts, isNewerVersion } = loadFunctions(
    mainSource,
    ['versionParts', 'isNewerVersion']
  );

  assert.equal(isNewerVersion('v1.2.4', '1.2.3'), true);
  assert.equal(isNewerVersion('2.0.0', '1.99.99'), true);
  assert.equal(isNewerVersion('1.10.0', '1.9.99'), true);
  assert.equal(isNewerVersion('1.2.3', '1.2.3'), false);
  assert.equal(isNewerVersion('1.2.2', '1.2.3'), false);
  assert.equal(isNewerVersion('not-a-version', '1.2.3'), false);
  assert.equal(versionParts('1.2.3.4'), null);
});

test('starts the Windows updater silently at most once', () => {
  const calls = [];
  const updater = {
    quitAndInstall: (silent, forceRunAfter) => calls.push([silent, forceRunAfter])
  };
  const { requestUpdateInstallation } = loadFunctions(
    mainSource,
    ['requestUpdateInstallation'],
    {
      process: { platform: 'win32' },
      autoUpdater: updater,
      updateInstallRequested: false
    }
  );

  assert.deepEqual(plain(requestUpdateInstallation('win32', updater)), { ok: true });
  assert.deepEqual(plain(requestUpdateInstallation('win32', updater)), { ok: true, alreadyRequested: true });
  assert.deepEqual(calls, [[true, true]]);
});

test('macOS uses Squirrel once, with the manual path limited to read-only installs', () => {
  const calls = [];
  const process = { platform: 'darwin', execPath: '/Applications/Example.app/Contents/MacOS/Example' };
  const { requestUpdateInstallation, macNeedsInstallation } = loadFunctions(mainSource,
    ['requestUpdateInstallation','macNeedsInstallation'], {
      process, autoUpdater: { quitAndInstall: (...args) => calls.push(args) }, updateInstallRequested: false
    });
  assert.equal(macNeedsInstallation(), false);
  requestUpdateInstallation();
  requestUpdateInstallation();
  assert.deepEqual(calls, [[]]);
  for (const dir of ['/Volumes/Example', '/private/var/folders/foo/AppTranslocation/random/d']) {
    process.execPath = dir + '/Example.app/Contents/MacOS/Example';
    assert.equal(macNeedsInstallation(), true);
  }
});

test('checks for a desktop update before one deduplicated download', async () => {
  const calls = [];
  let releaseCheck;
  const checkGate = new Promise((resolve) => { releaseCheck = resolve; });
  const updater = {
    checkForUpdates: async () => {
      calls.push('check');
      await checkGate;
      return { isUpdateAvailable: true };
    },
    downloadUpdate: async () => { calls.push('download'); }
  };
  const { downloadAppUpdate } = loadFunctions(
    mainSource,
    ['downloadAppUpdate'],
    {
      autoUpdater: updater,
      appUpdateDownloadPromise: null
    }
  );

  const first = downloadAppUpdate(updater);
  const second = downloadAppUpdate(updater);
  releaseCheck();
  assert.deepEqual(plain(await first), { ok: true });
  assert.deepEqual(plain(await second), { ok: true });
  assert.deepEqual(calls, ['check', 'download']);

  updater.checkForUpdates = async () => ({ isUpdateAvailable: false });
  assert.deepEqual(plain(await downloadAppUpdate(updater)), {
    ok: false,
    noUpdate: true,
    error: '目前已是最新版本'
  });
});

test('checks both platforms for the correct uploaded manifest and installer before announcing', async () => {
  const release = { tag_name: 'v1.1.0', assets: [] };
  const platform = { platform: 'darwin', execPath: '/Applications/Example.app' };
  const releasesPage = 'https://github.com/Living-water-church-chiayi/zoomshare/releases';
  const { fetchLatestReleaseInfo } = loadFunctions(mainSource, [
    'versionParts', 'isNewerVersion', 'fetchLatestReleaseInfo', 'macNeedsInstallation'
  ], {
    process: platform, app: { getVersion: () => '1.0.0' }, RELEASES_API: 'unused', RELEASES_PAGE: releasesPage,
    httpGetJson: async () => release
  });
  const asset = name => ({ name, state: 'uploaded', size: 42 });
  release.assets = [
    asset('class-host-assistant-setup-1.1.0.exe'),
    asset('Class-Host-Assistant-1.1.0-universal.dmg.blockmap'),
    { name: 'Class-Host-Assistant-1.1.0-universal.dmg', state: 'starter', size: 42 },
    { name: 'Class-Host-Assistant-1.1.0-universal.zip', state: 'uploaded', size: 0 }
  ];
  assert.deepEqual(plain(await fetchLatestReleaseInfo()), { version: '1.1.0', available: false, pending: true, url: '' });
  platform.platform = 'win32';
  assert.equal((await fetchLatestReleaseInfo()).available, false);
  release.assets.push(asset('latest.yml'));
  assert.equal((await fetchLatestReleaseInfo()).available, true);
  platform.platform = 'darwin';
  release.assets = [asset('Class-Host-Assistant-1.1.0-universal.zip')];
  assert.equal((await fetchLatestReleaseInfo()).available, false);
  release.assets.push(asset('latest-mac.yml'));
  assert.equal((await fetchLatestReleaseInfo()).available, true);
  platform.execPath = '/Volumes/Install/Example.app';
  assert.equal((await fetchLatestReleaseInfo()).available, false);
  release.assets.push(asset('Class-Host-Assistant-1.1.0-universal.dmg'));
  assert.equal((await fetchLatestReleaseInfo()).url, releasesPage + '/tag/v1.1.0');
});

function hostUpdates(options = {}) {
  const { createAppUpdates } = require('../src/app-updates');
  const calls = [];
  const states = [];
  const updates = createAppUpdates({
    enabled: true, current: '1.0.0', manual: false,
    lookup: async () => ({ available: true, version: '1.1.0', url: 'https://example.com/update' }),
    download: async () => { calls.push('download'); return { ok: true }; },
    flush: async () => { calls.push('save'); },
    install: () => { calls.push('install'); return { ok: true }; },
    notify: next => states.push(next),
    ...options
  });
  const click = (action = 'update') => updates.command(action, updates.snapshot().revision);
  return { updates, calls, states, click };
}

test('one host click downloads, waits for saves, and restarts once on Windows and Mac', async () => {
  for (const platform of ['darwin', 'win32']) {
    const installs = [];
    const { requestUpdateInstallation } = loadFunctions(mainSource, ['requestUpdateInstallation'], {
      process: { platform }, autoUpdater: { quitAndInstall: (...args) => installs.push(args) },
      updateInstallRequested: false
    });
    const { updates, calls, click } = hostUpdates({ install: requestUpdateInstallation });
    await updates.start();
    assert.equal(updates.snapshot().phase, 'available');
    assert.deepEqual(calls, []);
    const first = click();
    await click();
    await first;
    assert.deepEqual(calls, ['download', 'save']);
    assert.deepEqual(installs, [platform === 'darwin' ? [] : [true, true]]);
    assert.equal(updates.snapshot().phase, 'installing');
  }
});

test('a late host sees the update and deferring uses a real meeting boundary', async () => {
  const { updates, click, calls } = hostUpdates();
  await updates.start();
  const original = updates.snapshot();
  await click('later');
  updates.hostClosed();
  assert.equal(updates.snapshot().deferred, true);
  updates.setLive(false);
  assert.equal(updates.snapshot().deferred, true);
  updates.setLive(true);
  await click();
  await click('check');
  updates.setLive(false);
  assert.equal(updates.snapshot().deferred, false);
  assert.equal(updates.snapshot().afterMeeting, true);
  await updates.command('update', original.revision);
  assert.deepEqual(calls, []);
  await click('later');
  assert.equal(updates.snapshot().deferred, true);
  updates.setLive(true);
  updates.setLive(false);
  assert.equal(updates.snapshot().deferred, true);
  await click('check');
  assert.equal(updates.snapshot().deferred, false);
  assert.equal(updates.snapshot().phase, 'available');
});

test('presentation or closing the host during download cancels restart, not the downloaded file', async () => {
  for (const scenario of ['presentation', 'back-on-cover', 'close']) {
    let resolve;
    const { updates, click, calls } = hostUpdates({
      download: () => new Promise(finish => { resolve = finish; })
    });
    await updates.start();
    const download = click();
    updates.progress(21.5);
    assert.equal(updates.snapshot().percent, 22);
    if (scenario === 'close') updates.hostClosed();
    else updates.setLive(true);
    if (scenario === 'back-on-cover') updates.setLive(false);
    resolve({ok: true});
    await download;
    assert.equal(updates.snapshot().phase, 'ready');
    assert.deepEqual(calls, ['save']);
    updates.setLive(false);
    await click();
    assert.deepEqual(calls, ['save', 'save', 'install']);
  }
});

test('closing the host keeps a main-window download and its one restart request', async () => {
  let finish;
  const { updates, calls } = hostUpdates({download: () => new Promise(resolve => { finish = resolve; })});
  await updates.start();
  const rev = updates.snapshot().revision;
  const pending = updates.command('update', rev, 'main');
  await updates.command('update', rev, 'host');
  updates.hostClosed();
  finish({ok:true});
  await pending;
  assert.deepEqual(calls, ['save', 'install']);
});

test('a failed settings write prevents restart and supports retry', async () => {
  const {updates,calls,click} = hostUpdates({flush:async () => { throw new Error('save failed'); }});
  await updates.start();
  await click();
  assert.equal(updates.snapshot().phase,'error');
  assert.match(updates.snapshot().message,/資料尚未儲存/);
  assert.deepEqual(calls,['download']);
});

test('a projection started while saving must also block the restart', async () => {
  let saved;
  const { updates, click, calls } = hostUpdates({ flush: () => new Promise(finish => { saved = finish; }) });
  await updates.start();
  const action = click();
  await Promise.resolve();
  updates.setLive(true);
  saved();
  await action;
  assert.equal(updates.snapshot().phase, 'ready');
  assert.deepEqual(calls, ['download']);
});

test('a failed installation is retryable without a background restart', async () => {
  let tries = 0;
  const { updates, click } = hostUpdates({ install: () => ({ ok: ++tries > 1 }) });
  await updates.start();
  await click();
  assert.equal(updates.snapshot().phase, 'error');
  await click();
  assert.equal(updates.snapshot().phase, 'installing');
  updates.installationFailed();
  assert.equal(updates.snapshot().phase, 'error');
  assert.equal(tries, 2);
});

test('read-only Mac locations use the approved release link and never call the installer', async () => {
  const opened = [];
  const { updates, click, calls } = hostUpdates({ manual: true, openRelease: url => opened.push(url) });
  await updates.start();
  await click();
  assert.deepEqual(opened, ['https://example.com/update']);
  assert.deepEqual(calls, []);
});

test('reports background image save failures instead of leaking rejected promises', async () => {
  const messages = [];
  const { useImagePath } = loadFunctions(
    rendererSource,
    ['useImagePath'],
    {
      window: { api: { saveBackground: async () => { throw new Error('讀取失敗'); } } },
      setBackground: () => assert.fail('failed images must not be applied'),
      cfg: {},
      toast: (message) => messages.push(message)
    }
  );

  assert.equal(await useImagePath('/tmp/broken.png'), false);
  assert.deepEqual(messages, ['背景更新失敗：讀取失敗']);
});

test('serializes background replacement with settings edits and keeps the previous file on save failure', async () => {
  const fsp = fs.promises;
  const dir = await fsp.mkdtemp(path.join(require('node:os').tmpdir(), 'host-settings-'));
  const bgDir = path.join(dir, 'backgrounds');
  const first = path.join(dir, 'first.png');
  const second = path.join(dir, 'second.png');
  let failReplace = false;
  const store = loadFunctions(mainSource, [
    'readConfigFile', 'readConfig', 'queueConfigChange', 'writeConfigFile', 'writeConfig',
    'saveBackgroundImage', 'isSafeBackgroundFileName', 'safeBackgroundPath', 'bgFileUrl'
  ], {
    fsp, fs, path, pathToFileURL, process, Buffer, setTimeout, configWriteQueue: null, pendingSettings: null,
    USER_DATA: () => dir, CONFIG_PATH: () => path.join(dir, 'config.json'), BG_DIR: () => bgDir,
    DEFAULT_CONFIG: { backgroundFile: '', readingExtra: '' }, sanitizeConfig: cfg => cfg,
    BACKGROUND_EXTENSIONS: new Set(['.png']), sendHostScriptureConfig() {},
    async replaceFileSafely(temp, destination) {
      if (failReplace) throw new Error('disk full');
      await fsp.rename(temp, destination);
    }
  });
  try {
    await fsp.writeFile(first, 'first');
    await fsp.writeFile(second, 'second');
    const old = await store.readConfig();
    const original = await store.saveBackgroundImage(first);
    const replacement = store.saveBackgroundImage(second);
    const earlierEdit = store.writeConfig({ ...old, readingExtra: '草稿' });
    const latestEdit = store.writeConfig({ ...old, readingExtra: '最新' });
    const readAfterEdits = store.readConfig();
    const [updated, , , current] = await Promise.all([replacement, earlierEdit, latestEdit, readAfterEdits]);
    assert.deepEqual(plain(current), { backgroundFile: updated.fileName, readingExtra: '最新' });
    assert.equal(await fsp.readFile(path.join(bgDir, updated.fileName), 'utf8'), 'second');
    assert.equal(fs.existsSync(path.join(bgDir, original.fileName)), false);

    failReplace = true;
    await assert.rejects(store.saveBackgroundImage(first), /disk full/);
    assert.deepEqual(await fsp.readdir(bgDir), [updated.fileName]);
    assert.deepEqual(plain(await store.readConfig()), plain(current));
    failReplace = false;
    await store.writeConfig({ ...old, readingExtra: '重新儲存' });
    assert.deepEqual(plain(await store.readConfig()), { backgroundFile: updated.fileName, readingExtra: '重新儲存' });
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('creates a valid file URL for spaces, Unicode, #, ? and %', () => {
  const { fileUrl } = loadFunctions(mainSource, ['fileUrl'], { pathToFileURL });
  const specialPath = path.join(projectRoot, '測試 folder', '歌曲 #1?100%.mp4');
  const actual = fileUrl(specialPath);

  assert.equal(actual, pathToFileURL(specialPath).href);
  assert.match(actual, /^file:/);
  assert.match(actual, /%20/);
  assert.match(actual, /%23/);
  assert.match(actual, /%3F/i);
  assert.match(actual, /%25/);
});

test('accepts only descendants of the media cache for native audio playback', () => {
  const { pathInside } = loadFunctions(mainSource, ['pathInside'], { path });
  const cache = path.join(projectRoot, 'cache-root');

  assert.equal(pathInside(cache, path.join(cache, 'song.m4a')), true);
  assert.equal(pathInside(cache, path.join(cache, 'nested', 'worship.mp4')), true);
  assert.equal(pathInside(cache, cache), false);
  assert.equal(pathInside(cache, path.resolve(cache, '..', 'outside.m4a')), false);
});

test('denies renderer capture permissions because playback never needs recording access', () => {
  let checkHandler = null;
  let requestHandler = null;
  const fakeSession = {
    setPermissionCheckHandler(handler) { checkHandler = handler; },
    setPermissionRequestHandler(handler) { requestHandler = handler; }
  };
  const { configureRendererPermissions } = loadFunctions(
    mainSource,
    ['configureRendererPermissions']
  );

  configureRendererPermissions(fakeSession);
  assert.equal(checkHandler(null, 'media', 'file:///renderer/index.html', { mediaType: 'audio' }), false);

  let granted = null;
  requestHandler(null, 'media', (allowed) => { granted = allowed; }, { mediaTypes: ['audio'] });
  assert.equal(granted, false);
});

test('forces macOS audio input streams onto a fake device without disabling playback', () => {
  const switches = [];
  const fakeApp = {
    commandLine: {
      appendSwitch(name, value) { switches.push([name, value]); }
    }
  };
  const { configurePlaybackOnlyAudio } = loadFunctions(
    mainSource,
    ['configurePlaybackOnlyAudio']
  );

  configurePlaybackOnlyAudio(fakeApp, 'darwin');
  assert.deepEqual(switches, [['disable-audio-input', undefined]]);

  switches.length = 0;
  configurePlaybackOnlyAudio(fakeApp, 'win32');
  assert.deepEqual(switches, []);
});

test('starts the native macOS audio helper only for a load command', () => {
  const { nativeAudioActionStartsHelper } = loadFunctions(
    mainSource,
    ['nativeAudioActionStartsHelper']
  );

  assert.equal(nativeAudioActionStartsHelper('load'), true);
  for (const action of ['play', 'pause', 'seek', 'volume', 'stop']) {
    assert.equal(nativeAudioActionStartsHelper(action), false, `${action} must not start the helper`);
  }
});

test('parses only correlated native audio helper responses', () => {
  const { parseNativeAudioMessage } = loadFunctions(
    mainSource,
    ['parseNativeAudioMessage']
  );

  assert.deepEqual(plain(parseNativeAudioMessage('{"event":"ack","requestId":7}')), {
    event: 'ack',
    requestId: 7
  });
  assert.deepEqual(plain(parseNativeAudioMessage('{"event":"error","requestId":8,"message":"bad"}')), {
    event: 'error',
    requestId: 8,
    message: 'bad'
  });
  assert.equal(parseNativeAudioMessage('not json'), null);
  assert.equal(parseNativeAudioMessage('{"event":"ack","requestId":0}'), null);
  assert.equal(parseNativeAudioMessage('{"requestId":1}'), null);
});

test('serializes native audio commands while an earlier load is being validated', async () => {
  let releaseLoad;
  const loadGate = new Promise((resolve) => { releaseLoad = resolve; });
  const sent = [];
  const { enqueueNativeAudioCommand } = loadFunctions(
    mainSource,
    ['enqueueNativeAudioCommand'],
    {
      nativeAudioCommandQueue: Promise.resolve(),
      nativeAudioCommandGeneration: 0,
      normalizeNativeAudioCommand: async (request) => {
        if (request.action === 'load') await loadGate;
        return request;
      },
      updateNativeAudioPlaybackIntent: () => {},
      nativeMacAudio: { send(command) { sent.push(command.action); return { ok: true }; } }
    }
  );

  const load = enqueueNativeAudioCommand({ action: 'load' });
  const stop = enqueueNativeAudioCommand({ action: 'stop' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [], 'stop must wait rather than overtake a validating load');
  releaseLoad();
  await Promise.all([load, stop]);
  assert.deepEqual(sent, ['load', 'stop']);
});

test('does not revive a validating native load after the window closes', async () => {
  let releaseLoad;
  const loadGate = new Promise((resolve) => { releaseLoad = resolve; });
  const sent = [];
  let closes = 0;
  const { enqueueNativeAudioCommand, closeNativeAudio } = loadFunctions(
    mainSource,
    ['closeNativeAudio', 'enqueueNativeAudioCommand'],
    {
      nativeAudioCommandQueue: Promise.resolve(),
      nativeAudioCommandGeneration: 0,
      normalizeNativeAudioCommand: async (request) => {
        await loadGate;
        return request;
      },
      updateNativeAudioPlaybackIntent: () => {},
      resetNativeAudioPlaybackIntent: () => {},
      nativeMacAudio: {
        send(command) { sent.push(command.action); return { ok: true }; },
        close() { closes++; }
      }
    }
  );

  const load = enqueueNativeAudioCommand({ action: 'load' });
  await new Promise((resolve) => setImmediate(resolve));
  closeNativeAudio();
  releaseLoad();
  assert.deepEqual(plain(await load), { ok: false, cancelled: true });
  assert.deepEqual(sent, []);
  assert.equal(closes, 1);
});

test('uses a macOS power-save blocker only while native audio is intended to play', () => {
  const calls = [];
  const blocker = {
    start(type) {
      calls.push(`start:${type}`);
      return 42;
    },
    stop(id) {
      calls.push(`stop:${id}`);
    }
  };
  const { updateNativeAudioPlaybackIntent, resetNativeAudioPlaybackIntent } = loadFunctions(
    mainSource,
    ['updateNativeAudioPowerSaveBlocker', 'updateNativeAudioPlaybackIntent', 'resetNativeAudioPlaybackIntent'],
    {
      process: { platform: 'darwin' },
      powerSaveBlocker: blocker,
      nativeAudioPlaybackIntent: { music: false, worship: false },
      nativeAudioPowerSaveBlockerId: null
    }
  );

  assert.equal(updateNativeAudioPlaybackIntent({ channel: 'worship', action: 'load', autoplay: true }, { ok: true }, 'darwin', blocker), true);
  assert.deepEqual(calls, ['start:prevent-app-suspension']);
  assert.equal(updateNativeAudioPlaybackIntent({ channel: 'music', action: 'load', autoplay: true }, { ok: true }, 'darwin', blocker), true);
  assert.deepEqual(calls, ['start:prevent-app-suspension']);
  assert.equal(updateNativeAudioPlaybackIntent({ channel: 'worship', action: 'stop' }, { ok: true }, 'darwin', blocker), true);
  assert.deepEqual(calls, ['start:prevent-app-suspension']);
  resetNativeAudioPlaybackIntent('darwin', blocker);
  assert.deepEqual(calls, ['start:prevent-app-suspension', 'stop:42']);
});

test('does not start the native audio power-save blocker on Windows', () => {
  const calls = [];
  const blocker = {
    start() { calls.push('start'); return 1; },
    stop() { calls.push('stop'); }
  };
  const { updateNativeAudioPlaybackIntent } = loadFunctions(
    mainSource,
    ['updateNativeAudioPowerSaveBlocker', 'updateNativeAudioPlaybackIntent'],
    {
      process: { platform: 'win32' },
      powerSaveBlocker: blocker,
      nativeAudioPlaybackIntent: { music: false, worship: false },
      nativeAudioPowerSaveBlockerId: null
    }
  );

  assert.equal(updateNativeAudioPlaybackIntent({ channel: 'worship', action: 'load', autoplay: true }, { ok: true }, 'win32', blocker), false);
  assert.deepEqual(calls, []);
});

test('reports pointer movement over the main window without resizing it', () => {
  const cursorPoints = [
    { x: 150, y: 250 },
    { x: 150, y: 250 },
    { x: 151, y: 250 },
    { x: 900, y: 900 }
  ];
  const messages = [];
  const fakeWindow = {
    isDestroyed: () => false,
    getBounds: () => ({ x: 100, y: 200, width: 405, height: 720 }),
    focus: () => assert.fail('pointer hover must not activate the window'),
    setBounds: () => assert.fail('pointer observation resized the reading window'),
    setPosition: () => assert.fail('pointer observation manually moved the reading window'),
    webContents: {
      isDestroyed: () => false,
      send: (channel, payload) => messages.push({ channel, payload })
    }
  };
  const functions = loadFunctions(
    mainSource,
    ['pointInsideBounds', 'mainWindowPointerPayload', 'pollMainWindowPointer'],
    {
      mainWindow: fakeWindow,
      lastPointerPoint: null,
      screen: { getCursorScreenPoint: () => cursorPoints.shift() }
    }
  );

  functions.pollMainWindowPointer();
  functions.pollMainWindowPointer();
  functions.pollMainWindowPointer();
  functions.pollMainWindowPointer();
  assert.deepEqual(plain(messages), [
    { channel: 'win:pointer-activity', payload: { x: 50, y: 50, width: 405, height: 720 } },
    { channel: 'win:pointer-activity', payload: { x: 51, y: 50, width: 405, height: 720 } }
  ]);
});

test('moves the Windows cover window with the manual drag fallback', () => {
  let bounds = { x: 100, y: 200, width: 960, height: 540 };
  const movedBounds = [];
  const aspectRatios = [];
  const drag = loadFunctions(
    mainSource,
    ['isPlainObject', 'normalizeWindowDragPoint', 'startManualWindowDrag', 'moveManualWindowDrag', 'finishManualWindowDrag'],
    {
      process: { platform: 'win32' },
      manualWindowDrag: null,
      mainWindowAspectRatio: 16 / 9,
      mainWindow: {
        isDestroyed: () => false,
        getBounds: () => ({ ...bounds }),
        setPosition: () => assert.fail('manual cover dragging must lock width and height instead of using setPosition'),
        setAspectRatio: (ratio) => aspectRatios.push(ratio),
        setBounds: (nextBounds, animate) => {
          movedBounds.push({ ...nextBounds, animate });
          bounds = { ...nextBounds };
        }
      }
    }
  );

  drag.startManualWindowDrag({ x: 500, y: 300 });
  drag.moveManualWindowDrag({ x: 530, y: 325 });
  drag.moveManualWindowDrag({ x: 535, y: 320 });
  drag.finishManualWindowDrag();
  drag.moveManualWindowDrag({ x: 600, y: 400 });

  assert.deepEqual(movedBounds, [
    { x: 130, y: 225, width: 960, height: 540, animate: false },
    { x: 135, y: 220, width: 960, height: 540, animate: false }
  ]);
  assert.deepEqual(aspectRatios, [0, 16 / 9, 0, 16 / 9]);
});

test('moves the macOS cover without changing its size or aspect ratio', () => {
  const calls = [];
  const drag = loadFunctions(
    mainSource,
    ['isPlainObject', 'normalizeWindowDragPoint', 'startManualWindowDrag', 'moveManualWindowDrag'],
    {
      process: { platform: 'darwin' },
      manualWindowDrag: null,
      mainWindowAspectRatio: 16 / 9,
      mainWindow: {
        isDestroyed: () => false,
        getBounds: () => ({ x: 100, y: 200, width: 960, height: 540 }),
        setAspectRatio: (ratio) => calls.push(['aspect', ratio]),
        setBounds: (nextBounds) => calls.push(['bounds', nextBounds]),
        setPosition: (x, y) => calls.push(['position', x, y])
      }
    }
  );

  drag.startManualWindowDrag({ x: 500, y: 300 });
  drag.moveManualWindowDrag({ x: 530, y: 325 });

  assert.deepEqual(calls, [['position', 130, 225]]);
});

test('uses the original fixed reading size without persisting user window bounds', () => {
  const calls = { bounds: [], aspectRatios: [], minimumSizes: [] };
  let currentBounds = { x: 100, y: 100, width: 800, height: 450 };
  const mainWindow = {
    isDestroyed: () => false,
    getBounds: () => ({ ...currentBounds }),
    setBounds: (bounds) => {
      currentBounds = { ...bounds };
      calls.bounds.push({ ...bounds });
    },
    setAspectRatio: (ratio) => calls.aspectRatios.push(ratio),
    setMinimumSize: (width, height) => calls.minimumSizes.push([width, height])
  };
  const {
    setWindowMode
  } = loadFunctions(
    mainSource,
    ['fitAspectSize', 'coverWindowMargin', 'coverWindowMinimumSize', 'coverWindowSizeForArea', 'centeredBounds', 'setWindowMode','usableWindow'],
    {
      pairMotion:null,hostWindow:null,
      mainWindow,
      screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
      process: { platform: 'linux' },
      zoomPanels: [],
      lastWideBounds: null,
      mainWindowAspectRatio: 16 / 9
    }
  );

  setWindowMode('wide');
  assert.deepEqual(currentBounds, { x: 100, y: 100, width: 800, height: 450 }, 'cover-to-worship must not enlarge the window');

  setWindowMode('mobile');
  assert.deepEqual(currentBounds, { x: 247, y: 0, width: 506, height: 900 }, 'reading mode must use the original display-fitted portrait size');

  setWindowMode('wide');
  assert.deepEqual(
    { width: currentBounds.width, height: currentBounds.height },
    { width: 800, height: 450 },
    'returning to cover may restore the in-session wide size without saving it for the next launch'
  );
});

test('sizes cover and host windows compactly on small high-DPI work areas', () => {
  const {
    coverWindowPreferredWidth,
    coverWindowSizeForArea,
    coverWindowMinimumSize,
    hostWindowSizeForArea
  } = loadFunctions(
    mainSource,
    [
      'fitAspectSize',
      'coverWindowMargin',
      'coverWindowPreferredWidth',
      'coverWindowSizeForArea',
      'coverWindowMinimumSize',
      'hostWindowSizeForArea'
    ]
  );

  const compactArea = { x: 0, y: 0, width: 960, height: 540 };
  assert.equal(coverWindowPreferredWidth(compactArea), 720);
  assert.deepEqual(plain(coverWindowSizeForArea(compactArea)), { width: 720, height: 405 });
  assert.deepEqual(plain(coverWindowMinimumSize(compactArea)), { width: 480, height: 270 });
  assert.deepEqual(plain(hostWindowSizeForArea(compactArea)), { width: 403, height: 516 });
  assert.equal(hostWindowSizeForArea({width:1100,height:650}).height, 600);
  assert.equal(hostWindowSizeForArea({width:1100,height:800}).height, 704);

  const largeArea = { x: 0, y: 0, width: 1440, height: 900 };
  assert.equal(coverWindowPreferredWidth(largeArea), 1280);
  assert.deepEqual(plain(coverWindowSizeForArea(largeArea)), { width: 1280, height: 720 });
  assert.deepEqual(plain(coverWindowMinimumSize(largeArea)), { width: 640, height: 360 });
  assert.deepEqual(plain(hostWindowSizeForArea(largeArea)), { width: 460, height: 760 });
});

test('coordinates cover and host windows without overlap on compact and large work areas', () => {
  const {
    dualWindowLayoutForArea,
    rectsOverlap
  } = loadFunctions(
    mainSource,
    [
      'fitAspectSize',
      'coverWindowMargin',
      'coverWindowPreferredWidth',
      'coverWindowSizeForArea',
      'hostWindowSizeForArea',
      'insetWindowArea',
      'clampSizeToArea',
      'centeredYInArea',
      'rectsOverlap',
      'mainWindowPreferredSizeForDualArea',
      'dualWindowLayoutForArea'
    ]
  );

  const compact = plain(dualWindowLayoutForArea({ x: 0, y: 0, width: 960, height: 540 }, 16 / 9));
  assert.deepEqual(compact.cover, { x: 12, y: 100, width: 604, height: 340 });
  assert.deepEqual(compact.host, { x: 628, y: 12, width: 320, height: 516 });
  assert.equal(rectsOverlap(compact.cover, compact.host), false);

  const large = plain(dualWindowLayoutForArea({ x: 0, y: 0, width: 1920, height: 1080 }, 16 / 9));
  assert.deepEqual(
    { width: large.cover.width, height: large.cover.height, hostWidth: large.host.width, hostHeight: large.host.height },
    { width: 1280, height: 720, hostWidth: 460, hostHeight: 760 }
  );
  assert.equal(large.cover.x, 84);
  assert.equal(large.host.x, large.cover.x + large.cover.width + 12);
  assert.equal(large.host.x + large.host.width, 1836);
  assert.equal(rectsOverlap(large.cover, large.host), false);

  const reading = plain(dualWindowLayoutForArea({ x: 0, y: 0, width: 960, height: 540 }, 9 / 16));
  assert.deepEqual(
    { width: reading.cover.width, height: reading.cover.height },
    { width: 290, height: 516 },
    'reading mode should preserve a portrait 9:16 window while avoiding the host console'
  );
  assert.equal(rectsOverlap(reading.cover, reading.host), false);
});

test('coordinated window layout preserves manual bounds unless overlap forces correction', () => {
  const {
    coordinatedWindowLayoutForState,
    rectsOverlap
  } = loadFunctions(
    mainSource,
    [
      'fitAspectSize',
      'coverWindowMargin',
      'coverWindowPreferredWidth',
      'coverWindowSizeForArea',
      'hostWindowSizeForArea',
      'insetWindowArea',
      'clampSizeToArea',
      'centeredYInArea',
      'rectsOverlap',
      'clampNumber',
      'rectInsideArea',
      'clampBoundsToArea',
      'movementDistance',
      'bestBoundsCandidate',
      'movedBoundsAroundFixed',
      'resizedHostBoundsAroundFixed',
      'resizedCoverBoundsAroundFixed',
      'mainWindowPreferredSizeForDualArea',
      'dualWindowLayoutForArea',
      'coordinatedWindowLayoutForState'
    ]
  );

  const wideArea = { x: 0, y: 0, width: 2560, height: 1080 };
  const manualCover = { x: 640, y: 180, width: 1280, height: 720 };
  const manualHost = { x: 2082, y: 18, width: 460, height: 760 };
  assert.deepEqual(
    plain(coordinatedWindowLayoutForState(wideArea, manualCover, manualHost, 'cover', 16 / 9)),
    { cover: manualCover, host: manualHost },
    'non-overlapping manual bounds must not snap back to a preset layout'
  );

  const overlapCover = { x: 500, y: 200, width: 800, height: 450 };
  const overlapHost = { x: 900, y: 250, width: 460, height: 760 };
  const corrected = plain(coordinatedWindowLayoutForState(
    { x: 0, y: 0, width: 1920, height: 1080 },
    overlapCover,
    overlapHost,
    'cover',
    16 / 9
  ));
  assert.deepEqual(corrected.cover, overlapCover, 'cover-driven correction must preserve the cover bounds');
  assert.equal(corrected.host.x, overlapCover.x + overlapCover.width + 12);
  assert.equal(rectsOverlap(corrected.cover, corrected.host), false);

  const compact = plain(coordinatedWindowLayoutForState(
    { x: 0, y: 0, width: 960, height: 540 },
    { x: 120, y: 67, width: 720, height: 405 },
    { x: 539, y: 18, width: 403, height: 475 },
    'cover',
    16 / 9
  ));
  assert.equal(rectsOverlap(compact.cover, compact.host), false);
  assert.deepEqual(compact.cover, { x: 12, y: 100, width: 604, height: 340 });
  assert.deepEqual(compact.host, { x: 628, y: 12, width: 320, height: 516 });
});

test('only settled Zoom panel changes trigger reflow, using logical display coordinates', () => {
  const { settledPanels } = require('../src/zoom-panels');
  const received = [];
  const sample = settledPanels(panels => received.push(panels), r => ({
    x: r.x / 2, y: r.y / 2, width: r.width / 2, height: r.height / 2
  }));
  const left = [-2560, 80, 480, 1220];
  const right = [2020, 80, 480, 1220];
  const toolbar = [280, 25, 1600, 110];
  const main = [0, 0, 2560, 1600];
  for (const rows of [[left], null, [left], [right], [right, toolbar, main], [right], [], null, []]) sample(rows);
  assert.deepEqual(received, [[{x:1010,y:40,width:240,height:610}]]);
  sample([left]); sample([left]); sample([]); sample([]);
  assert.deepEqual(received.slice(1), [[{x:-1280,y:40,width:240,height:610}], []]);
  const grid = [1280,80,1280,784];
  sample([grid, toolbar, main]); sample([grid, toolbar, main]);
  assert.deepEqual(received.at(-1), [{x:640,y:40,width:640,height:392}]);
});

test('projector sharing does not chase its own Zoom outline, with or without a gallery', () => {
  const { settledPanels, layoutAroundPanels } = require('../src/zoom-panels');
  const display = { id: 1, workArea: { x:0, y:38, width:1728, height:1000 } };
  const base = { cover:{ x:12, y:46, width:1136, height:639 }, host:{ x:1310, y:291, width:400, height:730 } };
  for (const padding of [0, 3, 10, 24]) {
    let pair = base;
    const changes = [];
    const sample = settledPanels(panels => {
      pair = layoutAroundPanels(base, display, display, panels, 16/9);
      changes.push(pair);
    }, r => r, () => display.workArea, null, () => ({ bounds:pair.cover }));
    function share(gallery) {
      const {x,y,width,height} = pair.cover;
      const outline = [x-padding, y-padding, width+2*padding, height+2*padding];
      const rows = [[1360,50,320,180], [670,1015,396,28], outline, ...gallery];
      sample(rows); sample(rows);
    }
    for (let i=0; i<12; i++) share([]);
    assert.deepEqual(pair,base);
    assert.equal(changes.length, 1, 'outline must not trigger repeated moves');
    const gallery = [840,70,480,320];
    const expected = layoutAroundPanels(base,display,display,[{x:840,y:70,width:480,height:320},
      {x:1360,y:50,width:320,height:180}],16/9);
    assert.notDeepEqual(expected,base);
    for (let i=0; i<8; i++) share([gallery]);
    assert.deepEqual(pair,expected);
    const settled = changes.length;
    share([gallery]);
    assert.equal(changes.length,settled);
    for (let i=0; i<8; i++) share([]);
    assert.deepEqual(pair,base);
  }
});

test('late share borders, animation samples and portrait DPI rounding leave real Zoom panels intact', () => {
  const { settledPanels } = require('../src/zoom-panels');
  let state = {bounds:{x:-1200,y:80,width:480,height:853}};
  const results = [];
  const sample = settledPanels(p => results.push(p),
    r => Object.fromEntries(Object.entries(r).map(([k,v])=>[k,Math.round(v/1.5)])), null,
    (raw,r) => [r], () => state);
  const send = (...rows) => { sample(rows); sample(rows); };
  const border = [-1804,116,728,1288];
  const vertical = [-1810,120,360,910];
  send(border,vertical);
  assert.deepEqual(results, [[{x:-1207,y:80,width:240,height:607}]]);
  state = {moving:true,bounds:{x:-1100,y:70,width:450,height:800}};
  send([-1650,105,675,1200]);
  assert.equal(results.length,1);
  state = {bounds:{x:-900,y:60,width:405,height:720}};
  send(border,[-1650,105,675,1200],[-1836,84,792,1352],vertical);
  assert.equal(results.length,1);
  send([-1350,90,608,1080],[-1150,90,608,1080]);
  assert.deepEqual(results.at(-1),[{x:-767,y:60,width:405,height:720}]);
  send();
  assert.deepEqual(results.at(-1),[]);
});

test('a repeating unexpected overlay stops reflowing and a new panel or mouse drag releases the guard', () => {
  const { settledPanels } = require('../src/zoom-panels');
  const a = { x:10,y:40,width:1000,height:563 }, b = { x:10,y:700,width:512,height:288 };
  let bounds = a;
  const changes = [];
  const sample = settledPanels(panels => {
    changes.push(panels);
    bounds = panels.length ? b : a;
  }, r => r, null, null, () => ({bounds}));
  function send(rows) { sample(rows); sample(rows); }
  const panel = [[120,50,800,500]];
  for (let i = 0; i < 18; i++) send(bounds === a ? panel : []);
  assert.equal(changes.length,4);
  assert.equal(bounds,a);
  send([[230,60,800,500]]);
  assert.equal(changes.length,5);
  send([]);
  for (let i = 0; i < 12; i++) send(bounds === a ? panel : []);
  assert.equal(bounds,a);
  sample(null);
  send(panel);
  assert.equal(bounds,b);
});

test('the auto-hiding Zoom share bar never triggers layout changes or prevents gallery dismissal', () => {
  const { settledPanels } = require('../src/zoom-panels');
  const changes = [];
  const sample = settledPanels(panels => changes.push(panels), r => r);
  const narrow = [442, 725, 396, 28];
  const expanded = [270, 695, 740, 58];
  for (const panel of [[], [1032, 75, 248, 610], [640, 51, 640, 392], [150, 33, 900, 142], []]) {
    const rows = panel.length ? [panel] : [];
    for (const bar of [narrow, expanded, expanded, null, null, narrow, narrow]) {
      sample(bar ? [...rows, bar] : rows);
    }
  }
  assert.deepEqual(changes, [
    [{x:1032, y:75, width:248, height:610}], [{x:640, y:51, width:640, height:392}],
    [{x:150, y:33, width:900, height:142}], []
  ]);
});

test('Zoom strips can move across the display, including between the two windows', () => {
  const { layoutAroundPanels } = require('../src/zoom-panels');
  const { rectsOverlap, rectInsideArea } = loadFunctions(mainSource, ['rectsOverlap', 'rectInsideArea']);
  for (const [width, height] of [[1470, 840], [1366, 728], [1280, 700]]) {
    const screen = { id:1, workArea:{ x:0, y:0, width, height } };
    for (const aspect of [16/9, 9/16]) {
      const w = aspect < 1 ? Math.round((height - 24) * aspect) : width - 356;
      const layout = { cover:{x:12,y:12,width:w,height:Math.round(w/aspect)}, host:{x:width-332,y:12,width:320,height:height-70} };
      assert.equal(layoutAroundPanels(layout,screen,screen,[],aspect), layout);
      for (const [x,y,pw,ph] of [[0,45,272,620],[width-272,45,272,620],[width/2-136,45,272,620],
        [0,0,width,152],[0,height-152,width,152],[240,215,890,145],
        [width-640,18,640,392],[0,height-392,640,392],[width/2-320,160,640,392]]) {
        const panel = {x,y,width:pw,height:ph};
        const {cover,host} = layoutAroundPanels(layout,screen,screen,[panel],aspect);
        const details = JSON.stringify({width,height,aspect,panel,cover,host});
        assert.ok(!rectsOverlap(cover,host) && !rectsOverlap(host,panel) && !rectsOverlap(cover,panel), details);
        assert.ok(rectInsideArea(cover,screen.workArea) && rectInsideArea(host,screen.workArea), details);
        assert.ok(Math.abs(cover.width - cover.height*aspect) <= 1, details);
        if (ph === 620 && aspect < 1) assert.equal(cover.width, w, details);
      }
    }
  }
});

test('Windows panel positions respect 100, 125 and 150 percent scaling, taskbars and negative origins', () => {
  const { settledPanels, layoutAroundPanels, windowsPanelParts } = require('../src/zoom-panels');
  const { dualWindowLayoutForArea, rectsOverlap, rectInsideArea } = loadFunctions(mainSource,
    ['fitAspectSize','coverWindowMargin','coverWindowPreferredWidth','coverWindowSizeForArea',
      'hostWindowSizeForArea','insetWindowArea','clampSizeToArea','centeredYInArea','rectsOverlap',
      'rectInsideArea','mainWindowPreferredSizeForDualArea','dualWindowLayoutForArea'], {process:{platform:'win32'}});
  for (const scale of [1, 1.25, 1.5]) {
    for (const [x,y,left,top] of [[0,0,0,0],[-1280,-240,48,0],[2560,-720,0,48]]) {
      const workArea = {x:x+left, y:y+top, width:1280-left, height:720-(left?0:48)};
      const display = {id:1,workArea};
      const bounds = {x,y,width:1280,height:720};
      const physical = {x:x<0?-1280*scale:x,y:y*scale,width:1280*scale,height:720*scale};
      const toDip = r => ({x:x+(r.x-physical.x)/scale, y:y+(r.y-physical.y)/scale,
        width:r.width/scale, height:r.height/scale});
      const screen = {getAllDisplays:()=>[display],screenToDipRect:(_,r)=>toDip(r)};
      const changes = [];
      const sample = settledPanels(p=>changes.push(p),toDip,()=>workArea,(r,d)=>windowsPanelParts(screen,r,d));
      for (const [dx,dy,width,height] of [[1040,60,240,600],[160,48,920,144],[640,48,640,392],[left,328,640,392]]) {
        const row = [physical.x+dx*scale,physical.y+dy*scale,width*scale,height*scale];
        sample([row]); sample([row]);
        const panel = {x:bounds.x+dx,y:bounds.y+dy,width,height};
        assert.deepEqual(changes.at(-1), [panel]);
        for (const aspect of [16/9,9/16]) {
          const base = dualWindowLayoutForArea(workArea,aspect);
          const pair = layoutAroundPanels(base,display,display,changes.at(-1),aspect);
          const info = JSON.stringify({scale,panel,workArea,pair});
          assert.ok(!rectsOverlap(pair.cover,pair.host),info);
          for(const r of [pair.cover,pair.host]) assert.ok(rectInsideArea(r,workArea)&&!rectsOverlap(r,panel),info);
          assert.ok(Math.abs(pair.cover.width - pair.cover.height*aspect) <= 1,info);
        }
      }
      sample([]); sample([]);
      assert.deepEqual(changes.at(-1), []);
    }
  }
});

test('a floating gallery across a mixed DPI seam keeps both visible fragments, including thin edges', () => {
  const { windowsPanelParts, settledPanels } = require('../src/zoom-panels');
  const left = {x:-1280,y:0,width:1280,height:720}, right = {x:0,y:0,width:1920,height:1080};
  const screen = {
    getAllDisplays:()=>[{bounds:left},{bounds:right}],
    dipToScreenRect:(_,r)=>r===left?{x:-1920,y:0,width:1920,height:1080}:right,
    screenToDipRect:(_,r)=>r.x<0?{x:r.x/1.5,y:r.y/1.5,width:r.width/1.5,height:r.height/1.5}:r
  };
  const changes = [];
  const sample = settledPanels(p=>changes.push(p),r=>screen.screenToDipRect(null,r),()=>left,
    (raw,rect)=>windowsPanelParts(screen,raw,rect));
  const gallery = [-900,120,960,588];
  sample([gallery]); sample([gallery]);
  assert.deepEqual(changes,[[{x:-600,y:80,width:600,height:392},{x:0,y:120,width:60,height:588}]]);
});

test('switches cover, worship and reading with a stationary Zoom gallery without drifting or shrinking', () => {
  const { layoutAroundPanels } = require('../src/zoom-panels');
  const display = { id:1, workArea:{x:0,y:33,width:1280,height:720} };
  const makeWindow = bounds => ({bounds, getBounds(){return this.bounds}, isDestroyed:()=>false,
    setMinimumSize(){}, setAspectRatio(){}, setBounds(next){this.bounds = next}});
  const mainWindow = makeWindow({x:12,y:133,width:924,height:520});
  const hostWindow = makeWindow({x:948,y:45,width:320,height:633});
  const zoomPanels = [{x:640,y:51,width:640,height:392}];
  const bounds = () => plain([mainWindow.bounds,hostWindow.bounds]);
  const original = bounds();
  const {setWindowMode, applyCoordinatedWindowLayout, rectsOverlap} = loadFunctions(mainSource,
    ['setWindowMode','applyCoordinatedWindowLayout','fitAspectSize','sameBounds','usableWindow','setBoundsIfChanged','moveWindowPair','stopPairMotion',
      'coverWindowMargin','coverWindowMinimumSize','coverWindowSizeForArea','centeredBounds','rectsOverlap',
      'rectInsideArea','insetWindowArea','coordinatedWindowLayoutForState'], {
      mainWindow,hostWindow,screen:{getDisplayMatching:()=>display},process:{platform:'darwin'},
      layoutAroundPanels,zoomPanels,zoomAdjustment:null,manualWindowDrag:null,applyingCoordinatedWindowLayout:false,
      mainWindowAspectRatio:16/9,lastWideBounds:null,pairMotion:null,performance,clearTimeout,
      systemPreferences:{getAnimationSettings:()=>({prefersReducedMotion:true})}
    });
  applyCoordinatedWindowLayout();
  const wide = bounds();
  const shareBar = {x:442, y:725, width:396, height:28};
  assert.ok(!wide.some(b => rectsOverlap(b, shareBar)), 'keep cover and worship controls above the share bar');
  for (let i=0;i<3;i++) {
    setWindowMode('wide');
    assert.deepEqual(bounds(),wide);
    setWindowMode('mobile');
    const portrait = bounds();
    assert.equal(portrait.some(b=>rectsOverlap(b,zoomPanels[0])),false);
    setWindowMode('mobile');
    assert.deepEqual(bounds(),portrait);
    setWindowMode('wide');
    assert.deepEqual(bounds(),wide);
  }
  zoomPanels.pop();
  applyCoordinatedWindowLayout();
  assert.deepEqual(bounds(),original);
});

test('interrupted Zoom reflows move together, use the last destination and restore on a different display', () => {
  const {layoutAroundPanels} = require('../src/zoom-panels');
  const display = {id:1,workArea:{x:0,y:30,width:2560,height:1333}};
  const original = [{x:404,y:336,width:1280,height:720},{x:1696,y:42,width:460,height:760}];
  const [mainWindow, hostWindow] = original.map(bounds=>({bounds,isDestroyed:()=>false,getBounds(){return this.bounds},
    setBounds(rect){this.bounds=rect},setAspectRatio(){},setMinimumSize(){}}));
  const bounds = () => plain([mainWindow.bounds,hostWindow.bounds]);
  const timers = new Set();
  let now = 0;
  const tick = () => {
    now += 16;
    for (const callback of [...timers]) {timers.delete(callback);callback()}
    assert.ok(timers.size <= 1, 'only the latest motion can keep a timer');
  };
  const {updateZoomPanels} = loadFunctions(mainSource, ['updateZoomPanels','clearCoordinatedWindowLayoutTimer',
    'applyCoordinatedWindowLayout','coordinatedWindowLayoutForState','insetWindowArea','rectInsideArea',
    'rectsOverlap','sameBounds','usableWindow','setBoundsIfChanged','moveWindowPair','stopPairMotion',
    'coverWindowMinimumSize','coverWindowMargin','fitAspectSize'], {
    mainWindow,hostWindow,screen:{getDisplayMatching:()=>display},process:{platform:'darwin'},layoutAroundPanels,
    pairMotion:null,zoomPanels:[],zoomAdjustment:null,manualWindowDrag:null,coordinatedWindowLayoutTimer:null,
    applyingCoordinatedWindowLayout:false,mainWindowAspectRatio:16/9,performance:{now:()=>now},
    systemPreferences:{getAnimationSettings:()=>({prefersReducedMotion:false,shouldRenderRichAnimation:true})},
    setTimeout:callback=>{timers.add(callback);return callback},clearTimeout:callback=>timers.delete(callback)
  });
  const grid = {x:1946,y:88,width:606,height:390};
  const target = layoutAroundPanels({cover:original[0],host:original[1]},display,display,[grid],16/9);
  updateZoomPanels([grid]);
  tick();tick();
  assert.notDeepEqual(bounds()[0],original[0]);
  assert.notDeepEqual(bounds()[1],original[1]);
  assert.notDeepEqual(bounds(),plain([target.cover,target.host]));
  updateZoomPanels([{x:900,y:42,width:800,height:142}]);tick();tick();
  updateZoomPanels([grid]);
  for (let i=0;i<16;i++) tick();
  assert.deepEqual(bounds(),plain([target.cover,target.host]));
  updateZoomPanels([{x:2600,y:140,width:240,height:600}]);
  for (let i=0;i<16;i++) tick();
  assert.deepEqual(bounds(),original);
  assert.equal(timers.size,0);
});

test('Zoom adjustment keeps separate displays, restores after dismissal and respects manual changes', () => {
  const { layoutAroundPanels } = require('../src/zoom-panels');
  const cover = {x:-990,y:40,width:960,height:540};
  const host = {x:905,y:40,width:360,height:650};
  const window = bounds => ({bounds, getBounds(){return this.bounds}, isDestroyed:()=>false,
    setMinimumSize(){}, setAspectRatio(){}, setBounds(next){this.bounds = next}});
  const mainWindow = window(cover), hostWindow = window(host);
  const zoomPanels = [{x:1020,y:0,width:260,height:690}];
  const screen = {getDisplayMatching: r => ({id:r.x<0?1:2, workArea:{x:r.x<0?-1280:0,y:0,width:1280,height:720}})};
  const { applyCoordinatedWindowLayout } = loadFunctions(mainSource, ['applyCoordinatedWindowLayout',
    'usableWindow','sameBounds','setBoundsIfChanged','coverWindowMinimumSize','fitAspectSize','moveWindowPair','stopPairMotion'], {
    pairMotion:null,performance,clearTimeout,systemPreferences:{getAnimationSettings:()=>({prefersReducedMotion:true})},
    applyingCoordinatedWindowLayout:false, manualWindowDrag:null, mainWindow, hostWindow, screen,
    process:{platform:'darwin'}, layoutAroundPanels, zoomPanels, zoomAdjustment:null, mainWindowAspectRatio:16/9
  });
  applyCoordinatedWindowLayout();
  assert.equal(mainWindow.bounds, cover);
  assert.ok(hostWindow.bounds.x >= 0 && hostWindow.bounds.x+hostWindow.bounds.width <= 1020);
  const moved = hostWindow.bounds;
  applyCoordinatedWindowLayout();
  assert.equal(hostWindow.bounds, moved);
  const panel = zoomPanels.pop();
  applyCoordinatedWindowLayout();
  assert.deepEqual(hostWindow.bounds,host);
  zoomPanels.push(panel);
  applyCoordinatedWindowLayout();
  hostWindow.bounds = {...host,x:135};
  zoomPanels.pop();
  applyCoordinatedWindowLayout();
  assert.equal(hostWindow.bounds.x,135);
});

test('automatic host compression remembers height across moves but yields to deliberate resizing', () => {
  const {layoutAroundPanels, restoreHostHeight} = require('../src/zoom-panels');
  const area = {x:0,y:0,width:1280,height:960};
  const screen = {getDisplayMatching: () => ({id:1,workArea:area})};
  const cover = {x:12,y:12,width:800,height:450};
  const host = {x:884,y:15,width:360,height:760};
  const [mainWindow,hostWindow] = [cover,host].map(bounds => ({
    bounds, getBounds(){return this.bounds}, isDestroyed:()=>false,
    setMinimumSize(){}, setAspectRatio(){}, setBounds(next){this.bounds = next}
  }));
  const zoomPanels = [];
  const {applyCoordinatedWindowLayout:apply} = loadFunctions(mainSource, [
    'applyCoordinatedWindowLayout','usableWindow','sameBounds','setBoundsIfChanged','moveWindowPair',
    'stopPairMotion','coverWindowMinimumSize','fitAspectSize','insetWindowArea','clampSizeToArea',
    'rectsOverlap','clampNumber','rectInsideArea','movementDistance','bestBoundsCandidate',
    'movedBoundsAroundFixed','resizedHostBoundsAroundFixed','coordinatedWindowLayoutForState'
  ], { mainWindow, hostWindow, screen, process:{platform:'darwin'}, layoutAroundPanels, restoreHostHeight,
    zoomPanels, zoomAdjustment:null, hostHeightRestore:null, manualWindowDrag:null, applyingCoordinatedWindowLayout:false,
    mainWindowAspectRatio:16/9, pairMotion:null, performance, clearTimeout,
    systemPreferences:{getAnimationSettings:()=>({prefersReducedMotion:true})}
  });
  mainWindow.bounds = {...cover,x:240};
  apply();
  assert.ok(hostWindow.bounds.height < host.height);
  const shortened = hostWindow.bounds;
  assert.equal(shortened.height,474);
  apply('host');
  assert.deepEqual(plain(hostWindow.bounds), plain(shortened));
  mainWindow.bounds = cover;
  apply();
  assert.deepEqual(plain(hostWindow.bounds),host);
  assert.deepEqual(plain(mainWindow.bounds),cover);

  for (const resize of [false,true]) {
    zoomPanels.push({x:0,y:0,width:1280,height:260});
    apply();
    assert.ok(hostWindow.bounds.height < host.height);
    hostWindow.bounds = {...hostWindow.bounds, x:875, ...(resize ? {height:630} : {})};
    apply('host');
    const projection = plain(mainWindow.bounds);
    zoomPanels.length = 0;
    apply();
    assert.equal(hostWindow.bounds.height, resize ? 630 : 760);
    assert.equal(hostWindow.bounds.x,875);
    assert.deepEqual(plain(mainWindow.bounds),projection);
  }
});

test('host grows only into clear vertical space and honors remaining obstacles', () => {
  const {restoreHostHeight} = require('../src/zoom-panels');
  const host = {x:950,y:300,width:320,height:400};
  const area = {x:0,y:0,width:1280,height:900};
  const desired = {height:760,y:20};
  const cover = {x:0,y:20,width:900,height:510};
  const top = {x:900,y:0,width:380,height:160};
  const bottom = {x:1000,y:780,width:280,height:120};
  assert.deepEqual(restoreHostHeight(host,cover,area,[top,bottom],desired),{...host,y:168,height:604});
  assert.equal(restoreHostHeight(host,cover,area,[{...top,height:310}],desired),host);
  assert.deepEqual(restoreHostHeight(host,cover,area,[],desired),{...host,...desired});
});

test('requests coordinated layout after manual drag ends when a host console is open', () => {
  let scheduleCount = 0;
  const { finishManualWindowDrag } = loadFunctions(
    mainSource,
    ['finishManualWindowDrag'],
    {
      manualWindowDrag: { lastPoint: { x: 1, y: 1 } },
      scheduleCoordinatedWindowLayout: () => { scheduleCount += 1; }
    }
  );

  finishManualWindowDrag();
  assert.equal(scheduleCount, 1);
});

test('reveals reading navigation only from the bottom hotzone', () => {
  let hidden = false;
  const calls = [];
  const surface = {
    dataset: { step: 'scripture' },
    classList: { contains: (name) => name === 'hidden' ? hidden : false },
    getBoundingClientRect: () => ({ top: 0, bottom: 720, height: 720 })
  };
  const { handleReadingPointerActivity } = loadFunctions(
    rendererSource,
    [
      'pointerCoordinate',
      'isReadingFlowStep',
      'flowFooterHotzoneHeight',
      'shouldRevealFlowFooterFromPointer',
      'handleReadingPointerActivity'
    ],
    {
      $: () => surface,
      flowStep: 'scripture',
      window: { innerHeight: 720 },
      FLOW_FOOTER_HOTZONE_RATIO: 0.16,
      FLOW_FOOTER_HOTZONE_MIN: 72,
      FLOW_FOOTER_HOTZONE_MAX: 150,
      revealFlowFooter: () => calls.push('reveal'),
      scheduleFlowFooterHide: () => calls.push('schedule')
    },
  );

  assert.equal(handleReadingPointerActivity({ y: 360, height: 720 }), false);
  assert.deepEqual(calls, []);
  assert.equal(handleReadingPointerActivity({ y: 650, height: 720 }), true);
  assert.deepEqual(calls, ['reveal', 'schedule']);
  hidden = true;
  assert.equal(handleReadingPointerActivity({ y: 650, height: 720 }), false);
  assert.deepEqual(calls, ['reveal', 'schedule']);
});

test('hides reading navigation one second after leaving the controls', () => {
  let footerVisible = false;
  let timer = null;
  let delay = 0;
  const screen = {
    dataset: { step: 'scripture' },
    classList: {
      contains: (name) => name === 'hidden' ? false : (name === 'footer-visible' ? footerVisible : false),
      add: (name) => { if (name === 'footer-visible') footerVisible = true; },
      remove: (name) => { if (name === 'footer-visible') footerVisible = false; }
    }
  };
  const footer = {
    contains: () => false,
    classList: {
      remove: () => {}
    }
  };
  const { revealFlowFooter, scheduleFlowFooterHide } = loadFunctions(
    rendererSource,
    ['isReadingFlowStep', 'hideFlowFooterImmediately', 'revealFlowFooter', 'scheduleFlowFooterHide'],
    {
      $: () => screen,
      document: { querySelector: () => footer, activeElement: null },
      flowStep: 'scripture',
      flowFooterHideTimer: null,
      clearTimeout: () => {},
      setTimeout: (callback, milliseconds) => {
        timer = callback;
        delay = milliseconds;
        return 1;
      }
    }
  );

  revealFlowFooter();
  assert.equal(footerVisible, true);
  scheduleFlowFooterHide();
  assert.equal(delay, 1000);
  timer();
  assert.equal(footerVisible, false);
});

test('makes reading navigation clickable immediately after a page render', () => {
  const calls = [];
  let footerVisible = false;
  const elements = {
    flowScreen: {
      dataset: { step: 'scripture' },
      style: { setProperty: (name, value) => calls.push(['style', name, value]) },
      classList: {
        contains: (name) => name === 'hidden' ? false : (name === 'footer-visible' ? footerVisible : false),
        add: (name) => {
          if (name === 'footer-visible') footerVisible = true;
          calls.push(['add', name]);
        },
        remove: (name) => {
          if (name === 'footer-visible') footerVisible = false;
          calls.push(['remove', name]);
        }
      }
    },
    flowPrevPage: {
      disabled: true,
      setAttribute: (name, value) => calls.push(['prev-attr', name, value]),
      querySelector: () => ({ textContent: '' })
    },
    flowNextPage: {
      disabled: true,
      setAttribute: (name, value) => calls.push(['next-attr', name, value]),
      querySelector: () => ({ textContent: '' })
    }
  };
  const { renderFlowPage } = loadFunctions(
    rendererSource,
    [
      'isReadingFlowStep',
      'hideFlowFooterImmediately',
      'revealFlowFooter',
      'revealFlowFooterBrieflyAfterPageRender',
      'scheduleFlowFooterHide',
      'setFlowButtonLabel',
      'renderFlowPage'
    ],
    {
      $: (id) => elements[id],
      document: { querySelector: () => ({ contains: () => false, classList: { remove: () => {} } }), activeElement: null },
      flowLoading: false,
      flowFooterHideTimer: null,
      clearTimeout: () => {},
      setTimeout: (callback, milliseconds) => {
        calls.push(['timer', milliseconds]);
        return 1;
      },
      resetUtmostFinishConfirmation: () => {},
      textPage: (text) => ({ type: 'text', text }),
      renderFlowPageContent: (page) => calls.push(['content', page.type]),
      updateFlowPageProgress: () => calls.push(['progress']),
      flowPages: [{ type: 'scripture', verses: [] }, { type: 'scripture', verses: [] }],
      flowPageScales: [1],
      flowPageIndex: 0,
      flowPageRenderToken: 0,
      flowStep: 'scripture',
      FLOW_ORDER: ['cover', 'worship', 'scripture', 'utmost']
    }
  );

  renderFlowPage();

  assert.equal(footerVisible, true);
  assert.equal(elements.flowPrevPage.disabled, false);
  assert.equal(elements.flowNextPage.disabled, false);
  assert.ok(calls.some((call) => call[0] === 'timer' && call[1] === 1000), 'reading footer should still auto-hide after becoming clickable');

  footerVisible = false;
  calls.length = 0;
  renderFlowPage({ revealFooter: false });
  assert.equal(footerVisible, false, 'keyboard page changes should not reveal the reading footer');
  assert.ok(!calls.some((call) => call[0] === 'timer'), 'keyboard page changes should not schedule footer auto-hide');
});

test('reveals the cover toolbar from native pointer activity only in the bottom hotzone', () => {
  const calls = [];
  const { handleWindowPointerActivity } = loadFunctions(
    rendererSource,
    ['pointerCoordinate', 'coverToolbarHotzoneHeight', 'shouldRevealCoverToolbarFromPointer', 'handleWindowPointerActivity'],
    {
      $: () => ({ contains: () => false }),
      window: { innerHeight: 720 },
      MAIN_TOOLBAR_HOTZONE_RATIO: 0.16,
      MAIN_TOOLBAR_HOTZONE_MIN: 72,
      MAIN_TOOLBAR_HOTZONE_MAX: 150,
      handleReadingPointerActivity: () => false,
      isMainCover: () => true,
      showToolbar: () => calls.push('toolbar')
    }
  );

  assert.equal(handleWindowPointerActivity({ y: 360, height: 720 }), false);
  assert.deepEqual(calls, []);
  assert.equal(handleWindowPointerActivity({ y: 650, height: 720 }), true);
  assert.deepEqual(calls, ['toolbar']);
});

test('does not show the cover toolbar when native pointer activity is handled by reading flow', () => {
  const calls = [];
  const { handleWindowPointerActivity } = loadFunctions(
    rendererSource,
    ['handleWindowPointerActivity'],
    {
      handleReadingPointerActivity: () => true,
      isMainCover: () => true,
      showToolbar: () => calls.push('toolbar')
    }
  );

  assert.equal(handleWindowPointerActivity(), true);
  assert.deepEqual(calls, []);
});

test('native reading drag regions exclude navigation buttons', () => {
  const css = fs.readFileSync(path.join(projectRoot, 'src', 'renderer', 'style.css'), 'utf8');
  assert.match(
    css,
    /flow-screen:is\(\[data-step="scripture"\], \[data-step="utmost"\]\)[\s\S]*?-webkit-app-region: drag;/,
    'reading surfaces must use native window dragging'
  );
  assert.match(
    css,
    /flow-screen:is\(\[data-step="scripture"\], \[data-step="utmost"\]\) \.flow-footer[\s\S]*?-webkit-app-region: no-drag;/,
    'reading navigation must remain clickable'
  );
  assert.match(
    css,
    /flow-screen:is\(\[data-step="scripture"\], \[data-step="utmost"\]\) \.flow-footer-hotzone[\s\S]*?-webkit-app-region: no-drag;/,
    'reading footer reveal hotzone must not be swallowed by the native drag region'
  );
});

test('accepts Windows image drops even when the browser does not provide a MIME type', () => {
  const { isSupportedImageFile } = loadFunctions(rendererSource, ['isSupportedImageFile']);

  assert.equal(isSupportedImageFile({ name: '封面.PNG', type: '' }), true);
  assert.equal(isSupportedImageFile({ name: 'background.jpeg', type: 'application/octet-stream' }), true);
  assert.equal(isSupportedImageFile({ name: 'pasted-image', type: 'image/webp' }), true);
  assert.equal(isSupportedImageFile({ name: 'notes.txt', type: 'text/plain' }), false);
  assert.equal(isSupportedImageFile(null), false);
});

test('starts manual cover dragging from the cover surface on Windows and macOS', () => {
  const flowScreen = { classList: { contains: (name) => name === 'hidden' } };
  const plainTarget = { closest: () => null };
  const buttonTarget = { closest: (selector) => selector.includes('button') ? buttonTarget : null };
  const { shouldStartCoverWindowDrag } = loadFunctions(
    rendererSource,
    ['isMainCover', 'isCoverWindowDragBlockedTarget', 'shouldStartCoverWindowDrag'],
    {
      $: (id) => id === 'flowScreen' ? flowScreen : null,
      flowStep: 'cover',
      worshipActive: false,
      window: { api: { platform: 'win32' } }
    }
  );

  assert.equal(shouldStartCoverWindowDrag({ button: 0, target: plainTarget }), true);
  assert.equal(shouldStartCoverWindowDrag({ button: 2, target: plainTarget }), false);
  assert.equal(shouldStartCoverWindowDrag({ button: 0, target: buttonTarget }), false);

  const mac = loadFunctions(
    rendererSource,
    ['isMainCover', 'isCoverWindowDragBlockedTarget', 'shouldStartCoverWindowDrag'],
    {
      $: (id) => id === 'flowScreen' ? flowScreen : null,
      flowStep: 'cover',
      worshipActive: false,
      window: { api: { platform: 'darwin' } }
    }
  );
  assert.equal(mac.shouldStartCoverWindowDrag({ button: 0, target: plainTarget }), true);
  assert.equal(mac.shouldStartCoverWindowDrag({ button: 0, target: buttonTarget }), false);
});

test('does not close settings when text selection starts inside the panel', () => {
  const input = { closest: () => null };
  const backdrop = { closest: () => null };
  const settingsButton = { closest: (selector) => selector === '#btnSettings' ? settingsButton : null };
  const panel = {
    classList: { contains: () => false },
    contains: (target) => target === input
  };
  const { isSettingsOutsideTarget, shouldDismissSettingsFromPointer } = loadFunctions(
    rendererSource,
    ['isSettingsOutsideTarget', 'shouldDismissSettingsFromPointer'],
    { $: (id) => id === 'settingsPanel' ? panel : null }
  );

  assert.equal(isSettingsOutsideTarget(input), false);
  assert.equal(isSettingsOutsideTarget(backdrop), true);
  assert.equal(isSettingsOutsideTarget(settingsButton), false);
  assert.equal(shouldDismissSettingsFromPointer(false, backdrop), false, 'inside-to-outside selection closed settings');
  assert.equal(shouldDismissSettingsFromPointer(true, input), false, 'outside-to-inside drag closed settings');
  assert.equal(shouldDismissSettingsFromPointer(true, backdrop), true, 'a deliberate outside click no longer closes settings');
});

test('extends fast settings-field drags to either end of the text', () => {
  const selections = [];
  const field = {
    value: 'https://example.test/video',
    selectionStart: 8,
    selectionEnd: 8,
    selectionDirection: 'none',
    getBoundingClientRect: () => ({ left: 100, right: 300 }),
    setSelectionRange: (...selection) => selections.push(selection)
  };
  const { settingsTextSelectionAnchor, extendSettingsTextSelectionToBoundary } = loadFunctions(
    rendererSource,
    ['settingsTextSelectionAnchor', 'extendSettingsTextSelectionToBoundary']
  );

  assert.equal(settingsTextSelectionAnchor(field), 8);
  assert.equal(extendSettingsTextSelectionToBoundary(field, 8, 99), true);
  assert.deepEqual(selections.pop(), [0, 8, 'backward']);
  assert.equal(extendSettingsTextSelectionToBoundary(field, 8, 301), true);
  assert.deepEqual(selections.pop(), [8, field.value.length, 'forward']);
  assert.equal(extendSettingsTextSelectionToBoundary(field, 8, 200), false);
  assert.equal(selections.length, 0);
});

test('converts only exact Zoom hosts or their subdomains', () => {
  const { zoomLaunchUrl } = loadFunctions(rendererSource, ['zoomLaunchUrl']);
  const valid = 'https://us06web.zoom.us/j/77730692079?pwd=A%20B%2F%3D';

  assert.equal(
    zoomLaunchUrl(valid),
    'zoommtg://us06web.zoom.us/join?action=join&confno=77730692079&pwd=A%20B%2F%3D'
  );
  assert.equal(
    zoomLaunchUrl('https://zoom.us/j/123456'),
    'zoommtg://zoom.us/join?action=join&confno=123456'
  );

  for (const untrusted of [
    'https://evilzoom.us/j/123456',
    'https://zoom.us.evil.example/j/123456',
    'https://zoom.us@evil.example/j/123456',
    'not a URL'
  ]) {
    assert.equal(zoomLaunchUrl(untrusted), '');
  }
});

test('rejects unsafe external protocols and forged zoommtg hosts', () => {
  const { normalizeExternalUrl } = loadFunctions(mainSource, ['normalizeExternalUrl']);

  assert.equal(
    normalizeExternalUrl('zoommtg://us06web.zoom.us/join?action=join&confno=123'),
    'zoommtg://us06web.zoom.us/join?action=join&confno=123'
  );
  assert.equal(normalizeExternalUrl('https://example.com/path'), 'https://example.com/path');
  assert.throws(() => normalizeExternalUrl('zoommtg://evilzoom.us/join'), /Zoom/);
  assert.throws(() => normalizeExternalUrl('javascript:alert(1)'), /HTTPS|Zoom/);
  assert.throws(() => normalizeExternalUrl('file:///C:/secret.txt'), /HTTPS|Zoom/);
  assert.throws(() => normalizeExternalUrl('https://user:pass@example.com/'), /帳號|密碼/);
});

test('accepts real YouTube hosts and rejects lookalike media URLs', () => {
  const { normalizeMediaRequest } = loadFunctions(mainSource, ['normalizeMediaRequest']);
  const valid = normalizeMediaRequest('https://www.youtube.com/watch?v=abc', 'video', 1080);

  assert.equal(valid.url, 'https://www.youtube.com/watch?v=abc');
  assert.equal(valid.kind, 'video');
  assert.equal(valid.quality, 1080);
  assert.throws(
    () => normalizeMediaRequest('https://youtube.com.evil.example/watch?v=abc', 'video', 1080),
    /YouTube/
  );
  assert.throws(
    () => normalizeMediaRequest('http://youtube.com/watch?v=abc', 'video', 1080),
    /HTTPS YouTube/
  );
  assert.throws(() => normalizeMediaRequest('https://youtu.be/abc', 'video', 9999), /144.*2160/);
  assert.throws(() => normalizeMediaRequest('https://youtu.be/abc', 'document', 1080), /audio.*video/);
});

test('fetches a safe YouTube title with oEmbed and yt-dlp fallback', async () => {
  let oEmbedFails = false;
  let requestedOEmbedUrl = '';
  let execCall = null;
  const functions = loadFunctions(
    mainSource,
    [
      'normalizeMediaRequest',
      'sanitizeMediaTitle',
      'stripWorshipTitleNoise',
      'worshipTitleIdentity',
      'worshipMetadataPart',
      'inferWorshipSongTitle',
      'parseYtDlpWorshipMetadata',
      'fetchYtDlpWorshipMetadata',
      'fetchYouTubeMetadata'
    ],
    {
      httpGetJson: async (url) => {
        requestedOEmbedUrl = url;
        if (oEmbedFails) throw new Error('offline');
        return { title: '  測試\n敬拜   歌曲  ' };
      },
      execFileP: async (...args) => {
        execCall = args;
        return { stdout: '"備援 敬拜標題"\n' };
      },
      resolveYtDlpPath: () => 'yt-dlp-test',
      spawnEnv: () => ({ NO_COLOR: '1' }),
      YOUTUBE_OEMBED_TIMEOUT_MS: 5_000,
      YOUTUBE_METADATA_TIMEOUT_MS: 15_000
    }
  );

  assert.deepEqual(plain(await functions.fetchYouTubeMetadata('https://youtu.be/abc123?si=share')), {
    title: '測試 敬拜 歌曲',
    url: 'https://youtu.be/abc123?si=share'
  });
  assert.match(requestedOEmbedUrl, /^https:\/\/www\.youtube\.com\/oembed\?/);
  assert.equal(execCall, null, 'yt-dlp should not run when oEmbed succeeds');

  oEmbedFails = true;
  assert.deepEqual(plain(await functions.fetchYouTubeMetadata('https://www.youtube.com/watch?v=xyz789')), {
    title: '備援 敬拜標題',
    url: 'https://www.youtube.com/watch?v=xyz789'
  });
  assert.equal(execCall[0], 'yt-dlp-test');
  assert.deepEqual(plain(execCall[1].slice(-2)), ['--', 'https://www.youtube.com/watch?v=xyz789']);
  assert.equal(execCall[2].timeout, 15_000);
  assert.equal(functions.sanitizeMediaTitle('x'.repeat(200)).length, 128);
  await assert.rejects(
    () => functions.fetchYouTubeMetadata('https://youtube.com.evil.example/watch?v=abc123'),
    /YouTube/
  );
});

test('advances once on normal worship completion and stays on the video during preview or editing', () => {
  function finish(overrides, { ended = true, seeking = false, position = 10 } = {}) {
    const listeners = {};
    const element = { addEventListener() {} };
    const video = { ended, seeking, currentTime: position, pause() {}, addEventListener(type, handler) { listeners[type] = handler; } };
    const calls = [];
    const { setupWorshipControls } = loadFunctions(rendererSource, ['setupWorshipControls', 'finishWorshipPlayback'], {
      $: (id) => id === 'worshipVideo' ? video : element,
      activeWorshipRange: { start: 2, end: 8 }, worshipActive: true,
      worshipPlaybackDesired: true, worshipSeeking: false,
      setWorshipPlaybackDesired: (value) => calls.push(value),
      stopNativeWorshipAudio() {}, setWorshipPlayState() {}, resetWorshipSeekState() {},
      backToCover: (options) => calls.push(plain(options)),
      ...overrides
    });
    setupWorshipControls();
    listeners.ended();
    listeners.ended();
    return calls;
  }

  assert.deepEqual(finish({}), [false, { nextAfterWorship: true }]);
  assert.deepEqual(finish({ worshipRangePreview: true }), [false]);
  for (const interrupted of [
    { worshipPlaybackDesired: false }, { worshipMarkerDrag: { id: 'wMarkOut' } },
    { worshipMarkerPreview: 'out' }, { worshipMarkerPreview: 'in' },
    { worshipSeeking: true }, { worshipActive: false }, { activeWorshipRange: null }
  ]) assert.deepEqual(finish(interrupted), []);
  assert.deepEqual(finish({}, { ended: false }), [], 'queued ended after moving away from the end');
  assert.deepEqual(finish({}, { seeking: true }), []);
});

test('commits only the released marker and restores the playhead if its drag is interrupted', () => {
  const element = () => ({
    handlers: {}, addEventListener(name, fn) { this.handlers[name] = fn; },
    setPointerCapture() {}, hasPointerCapture() { return true; }, releasePointerCapture() {}, focus() {}
  });
  const view = element();
  const elements = Object.fromEntries(['wTimelineTrack', 'wMarkIn', 'wMarkOut', 'wSeek', 'wCur'].map(id => [id, element()]));
  elements.wTimelineTrack.getBoundingClientRect = () => ({ left: 0, width: 120 });
  elements.worshipVideo = { currentTime: 4, duration: 12 };
  const cfg = { worshipUrl: 'song', worshipStartSeconds: 2, worshipEndSeconds: null };
  const saves = [];
  view.WorshipShared = require('../src/worship-shared');
  view.api = { setConfig: async (config) => saves.push(plain(config)) };
  const { setupWorshipRangeEditing } = loadFunctions(rendererSource, [
    'setupWorshipRangeEditing', 'showWorshipEditPosition', 'setWorshipMarker', 'saveWorshipRange', 'cancelWorshipMarkerDrag'
  ], {
    cfg, window: view, $: id => elements[id], worshipActive: true, worshipPlaybackSettings: { ...cfg },
    activeWorshipRange: view.WorshipShared.playbackRange(cfg, 12), fmtTime: String,
    sameWorshipUrl: (a,b) => a === b, pauseForWorshipRangeEdit() {}, fillWorshipTime() {}, showToolbar() {}
  });
  setupWorshipRangeEditing();
  const pointer = (type, x, id = 1, marker = 'wMarkOut') => elements[marker].handlers[type]({
    clientX: x, pointerId: id, button: 0, preventDefault() {}, stopPropagation() {}
  });
  pointer('pointerdown', 118);
  pointer('pointermove', 78);
  pointer('pointerdown', 20, 2, 'wMarkIn');
  pointer('pointercancel', 78, 2);
  assert.equal(elements.worshipVideo.currentTime, 8);
  assert.equal(cfg.worshipEndSeconds, null, 'other config saves must never see an unfinished drag');
  view.handlers.blur();
  pointer('pointerup', 78);
  assert.equal(elements.worshipVideo.currentTime, 4);
  assert.deepEqual(saves, []);
  pointer('pointerdown', 120);
  pointer('pointerup', 80);
  pointer('lostpointercapture', 80);
  assert.deepEqual(saves.map(s => s.worshipEndSeconds), [8]);
  assert.equal(cfg.worshipEndSeconds, 8);
  assert.equal(elements.worshipVideo.currentTime, 8);
});

test('a late native seek result cannot resume or stop playback after a new marker edit', async () => {
  for (const ok of [true, false]) {
    let deliver;
    const video = { duration: 10, currentTime: 2, paused: true, play: () => assert.fail('stale playback'), pause: () => assert.fail('stale pause') };
    const { commitWorshipSeek, resetWorshipSeekState } = loadFunctions(rendererSource,
      ['commitWorshipSeek', 'worshipSeekPosition', 'resetWorshipSeekState'], {
        $: () => ({}), fmtTime: String, clearWorshipSeekPreview() {}, setWorshipPlaybackDesired() {},
        worshipSeeking: true, worshipSeekResumeAfterCommit: true, USE_NATIVE_MAC_AUDIO: true,
        loadNativeWorshipAudio: () => new Promise(resolve => { deliver = resolve; }),
        stopNativeWorshipAudio: () => assert.fail('stale audio stop')
      });
    const pending = commitWorshipSeek(video, { value: '500' });
    resetWorshipSeekState();
    deliver({ ok });
    assert.equal(await pending, false);
  }
});

test('maps worship seek positions to the original duration even with a selected playback range', () => {
  const { worshipSeekPosition } = loadFunctions(rendererSource, ['worshipSeekPosition'], {
    activeWorshipRange: { start: 20, end: 80 }
  });
  assert.equal(worshipSeekPosition({ duration: 120 }, { value: '0' }), 0);
  assert.equal(worshipSeekPosition({ duration: 120 }, { value: '250' }), 30);
  assert.equal(worshipSeekPosition({ duration: 120 }, { value: '1000' }), 120);
});

test('previews Mac worship audio near the dragged seek position without queueing every input', async () => {
  const calls = [];
  const timers = [];
  const elements = { wCur: { textContent: '' } };
  const video = { duration: 120, currentTime: 0, paused: false };
  const seek = { value: '250' };
  const { updateWorshipSeek } = loadFunctions(
    rendererSource,
    [
      'loadNativeWorshipAudio',
      'worshipSeekPosition',
      'beginWorshipSeek',
      'runWorshipSeekPreview',
      'scheduleWorshipSeekPreview',
      'updateWorshipSeek'
    ],
    {
      $: (id) => elements[id],
      fmtTime: (value) => `${value}`,
      nativeAudioCommand: async (channel, action, payload) => {
        calls.push(`${channel}:${action}:${payload ? payload.position ?? '' : ''}`);
        return { ok: true };
      },
      markWorshipNativeAudioLoaded: () => {},
      setTimeout: (handler, delay) => {
        timers.push({ handler, delay });
        return timers.length;
      },
      USE_NATIVE_MAC_AUDIO: true,
      worshipFadeTimer: null,
      WORSHIP_SEEK_PREVIEW_MS: 120,
      currentWorshipAudioSrc: 'file:///cache/worship.m4a',
      worshipActive: true,
      worshipSeeking: false,
      worshipNativeAudioLoadInFlightPosition: null,
      worshipSeekResumeAfterCommit: false,
      worshipTransportToken: 0,
      worshipSeekPreviewTimer: null,
      worshipSeekPreviewInFlight: false,
      worshipSeekPreviewPosition: null
    }
  );

  assert.equal(updateWorshipSeek(video, seek), true);
  assert.equal(video.currentTime, 30);
  assert.equal(elements.wCur.textContent, '30');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 120);
  assert.deepEqual(calls, []);
  await timers[0].handler();
  assert.deepEqual(calls, ['worship:load:30']);
});

test('ignores transient video pause while a playing worship seek should resume', () => {
  const videoListeners = {};
  const seekListeners = {};
  const elements = {};
  const listenerElement = (listeners = {}) => ({
    addEventListener(type, handler) { listeners[type] = handler; },
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}
  });
  elements.worshipVideo = listenerElement(videoListeners);
  elements.wSeek = listenerElement(seekListeners);
  elements.wDur = { textContent: '' };
  elements.wCur = { textContent: '' };
  elements.worshipLoading = { textContent: '', classList: { add() {}, remove() {} } };
  for (const id of ['wTryIn', 'wTryOut', 'tryIn', 'tryOut', 'editTrial']) elements[id] = listenerElement();
  elements.wPlay = listenerElement();
  elements.wBackTop = listenerElement();
  elements.wReturn = listenerElement();
  elements.worshipControls = listenerElement();
  const playStates = [];
  const commands = [];
  const { setupWorshipControls } = loadFunctions(rendererSource, ['setupWorshipControls'], {
    $: (id) => elements[id],
    fmtTime: () => '0:00',
    setWorshipPlayState: (playing) => playStates.push(playing),
    sendNativeAudio: (channel, action) => commands.push(`${channel}:${action}`),
    backToCover: () => {},
    toast: () => {},
    clearTimeout: () => {},
    showToolbar: () => {},
    resetWorshipSeekState: () => {},
    worshipActive: true,
    worshipSeeking: true,
    worshipSeekResumeAfterCommit: true,
    worshipControlsHovered: false,
    hideTimer: null
  });

  setupWorshipControls();
  videoListeners.pause();
  assert.deepEqual(playStates, [true]);
  assert.deepEqual(commands, []);
});

test('commits a Mac worship seek by reloading native audio at the target time', async () => {
  const calls = [];
  const elements = {
    wCur: { textContent: '' },
    worshipLoading: { classList: { add: (name) => calls.push(`loading:${name}`) } }
  };
  const video = {
    duration: 100,
    currentTime: 0,
    paused: true,
    async play() {
      calls.push('video:play');
      this.paused = false;
    }
  };
  const seek = { value: '400' };
  const playStates = [];
  const { commitWorshipSeek } = loadFunctions(
    rendererSource,
    ['loadNativeWorshipAudio', 'clearWorshipSeekPreview', 'resetWorshipSeekState', 'worshipSeekPosition', 'commitWorshipSeek'],
    {
      $: (id) => elements[id],
      fmtTime: (value) => `${value}`,
      nativeAudioCommand: async (channel, action, payload) => {
        calls.push(`${channel}:${action}:${payload ? payload.position ?? '' : ''}`);
        return { ok: true };
      },
      clearTimeout: () => {},
      markWorshipNativeAudioLoaded: () => {},
      setWorshipPlaybackDesired: () => {},
      setWorshipPlayState: (playing) => playStates.push(playing),
      USE_NATIVE_MAC_AUDIO: true,
      currentWorshipAudioSrc: 'file:///cache/worship.m4a',
      worshipNativeAudioLoadInFlightPosition: null,
      worshipSeeking: true,
      worshipSeekResumeAfterCommit: true,
      worshipTransportToken: 0,
      worshipSeekPreviewTimer: 1,
      worshipSeekPreviewPosition: 20
    }
  );

  assert.equal(await commitWorshipSeek(video, seek), true);
  assert.equal(video.currentTime, 40);
  assert.deepEqual(calls, ['worship:load:40', 'video:play', 'loading:hidden']);
  assert.deepEqual(playStates, [true]);
});

test('resumes Mac worship playback by reloading native audio instead of restarting a paused queue', async () => {
  const calls = [];
  const video = {
    currentTime: 73,
    async play() { calls.push('video:play'); }
  };
  const { resumeWorshipPlayback } = loadFunctions(
    rendererSource,
    ['loadNativeWorshipAudio', 'resumeWorshipPlayback'],
    {
      cancelWorshipFade: () => {},
      nativeAudioCommand: async (channel, action, payload) => {
        calls.push(`${channel}:${action}:${payload ? payload.position ?? '' : ''}`);
        return { ok: true };
      },
      markWorshipNativeAudioLoaded: () => {},
      setWorshipPlaybackDesired: () => {},
      USE_NATIVE_MAC_AUDIO: true,
      currentWorshipAudioSrc: 'file:///cache/worship.m4a',
      worshipNativeAudioLoadInFlightPosition: null
    }
  );

  await resumeWorshipPlayback(video);
  assert.deepEqual(calls, ['video:play', 'worship:load:73']);
});

test('replays from the in point after editing the out point or reaching EOF, and keeps an explicit preview position', async () => {
  for (const [position, preview, expectedStart, marker] of [[8, false, 2], [9, true, 9], [12, true, 2], [7.999, false, 2, 'out']]) {
    const video = { currentTime: position, duration: 12, async play() {} };
    const { resumeWorshipPlayback } = loadFunctions(rendererSource, ['resumeWorshipPlayback'], {
      activeWorshipRange: { start: 2, end: 8 }, worshipRangePreview: preview, worshipMarkerPreview: marker,
      cancelWorshipFade() {}, setWorshipPlaybackDesired() {},
      loadNativeWorshipAudio: async (start) => { assert.equal(start, expectedStart); return { ok: true }; }
    });
    await resumeWorshipPlayback(video);
    assert.equal(video.currentTime, expectedStart);
  }
});

test('pauses worship video when the Mac audio helper cannot resume', async () => {
  const calls = [];
  const desired = [];
  const video = {
    currentTime: 73,
    paused: true,
    async play() {
      calls.push('video:play');
      this.paused = false;
    },
    pause() {
      calls.push('video:pause');
      this.paused = true;
    }
  };
  const { resumeWorshipPlayback } = loadFunctions(
    rendererSource,
    ['loadNativeWorshipAudio', 'resumeWorshipPlayback'],
    {
      cancelWorshipFade: () => {},
      nativeAudioCommand: async () => ({ ok: false, error: 'CoreAudio failed' }),
      markWorshipNativeAudioLoaded: () => {},
      setWorshipPlaybackDesired: (value) => desired.push(value),
      stopNativeWorshipAudio: () => calls.push('audio:stop'),
      USE_NATIVE_MAC_AUDIO: true,
      currentWorshipAudioSrc: 'file:///cache/worship.m4a',
      worshipNativeAudioLoadInFlightPosition: null
    }
  );

  await assert.rejects(() => resumeWorshipPlayback(video), /CoreAudio failed/);
  assert.equal(video.paused, true);
  assert.deepEqual(calls, ['video:play', 'video:pause', 'audio:stop']);
  assert.deepEqual(desired, [true, false]);
});

test('schedules Mac worship recovery instead of stopping audio after an unexpected lifecycle pause', () => {
  const videoListeners = {};
  const elements = {};
  const listenerElement = (listeners = {}) => ({
    addEventListener(type, handler) { listeners[type] = handler; },
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}
  });
  elements.worshipVideo = listenerElement(videoListeners);
  elements.wSeek = listenerElement();
  elements.wDur = { textContent: '' };
  elements.wCur = { textContent: '' };
  elements.worshipLoading = { textContent: '', classList: { add() {}, remove() {} } };
  for (const id of ['wTryIn', 'wTryOut', 'tryIn', 'tryOut', 'editTrial']) elements[id] = listenerElement();
  elements.wPlay = listenerElement();
  elements.wBackTop = listenerElement();
  elements.wReturn = listenerElement();
  elements.worshipControls = listenerElement();
  const playStates = [];
  const commands = [];
  const recoveries = [];
  const { setupWorshipControls } = loadFunctions(rendererSource, ['setupWorshipControls'], {
    $: (id) => elements[id],
    fmtTime: () => '0:00',
    setWorshipPlayState: (playing) => playStates.push(playing),
    sendNativeAudio: (channel, action) => commands.push(`${channel}:${action}`),
    stopNativeWorshipAudio: () => commands.push('worship:stop'),
    scheduleWorshipPlaybackRecovery: (reason) => { recoveries.push(reason); return true; },
    backToCover: () => {},
    toast: () => {},
    clearTimeout: () => {},
    showToolbar: () => {},
    resetWorshipSeekState: () => {},
    USE_NATIVE_MAC_AUDIO: true,
    worshipActive: true,
    worshipPlaybackDesired: true,
    worshipSeeking: false,
    worshipSeekResumeAfterCommit: false,
    worshipControlsHovered: false,
    hideTimer: null
  });

  setupWorshipControls();
  videoListeners.pause();
  assert.deepEqual(playStates, [true]);
  assert.deepEqual(commands, []);
  assert.deepEqual(recoveries, ['video-pause']);
});

test('recovers Mac worship audio at the current video time after renderer lifecycle wake', async () => {
  const calls = [];
  const video = {
    currentTime: 91,
    paused: true,
    async play() {
      calls.push('video:play');
      this.paused = false;
    }
  };
  const elements = {
    worshipVideo: video,
    worshipLoading: { classList: { add: (name) => calls.push(`loading:${name}`) } }
  };
  const { recoverWorshipPlayback } = loadFunctions(
    rendererSource,
    [
      'markWorshipNativeAudioLoaded',
      'recentlyLoadedWorshipNativeAudio',
      'loadNativeWorshipAudio',
      'clearWorshipPlaybackRecovery',
      'recoverWorshipPlayback'
    ],
    {
      $: (id) => elements[id],
      nativeAudioCommand: async (channel, action, payload) => {
        calls.push(`${channel}:${action}:${payload ? payload.position ?? '' : ''}`);
        return { ok: true };
      },
      setWorshipPlayState: (playing) => calls.push(`state:${playing}`),
      clearTimeout: (timer) => calls.push(`clear:${timer}`),
      USE_NATIVE_MAC_AUDIO: true,
      worshipActive: true,
      worshipPlaybackDesired: true,
      worshipSeeking: false,
      worshipPlaybackRecoveryTimer: 7,
      worshipPlaybackRecoveryInFlight: false,
      worshipRequestToken: 3,
      currentWorshipAudioSrc: 'file:///cache/worship.m4a',
      lastWorshipNativeAudioLoadAt: 0,
      lastWorshipNativeAudioLoadPosition: null,
      worshipNativeAudioLoadInFlightPosition: null,
      WORSHIP_RECENT_NATIVE_AUDIO_LOAD_MS: 700,
      WORSHIP_RECENT_NATIVE_AUDIO_POSITION_TOLERANCE: 1.5,
      window: { console: { debug() {} } }
    }
  );

  assert.equal(await recoverWorshipPlayback('test'), true);
  assert.deepEqual(calls, ['clear:7', 'video:play', 'worship:load:91', 'loading:hidden', 'state:true']);
});

test('covers worship with the Scripture surface before stopping video playback', async () => {
  const calls = [];
  const { backToCover } = loadFunctions(rendererSource, ['backToCover'], {
    flowStep: 'worship',
    flowNavigationToken: 0,
    flowTransitioning: false,
    flowLoading: false,
    showScriptureTransitionSurface: () => calls.push('show-scripture'),
    stopWorshipPlayback: () => calls.push('stop-worship'),
    goFlowStep: async (step) => { calls.push(`go-${step}`); return true; },
    returnToMainCover: async () => calls.push('cover')
  });

  await backToCover({ nextAfterWorship: true });
  assert.deepEqual(calls, ['show-scripture', 'stop-worship', 'go-scripture']);
});

test('only reveals worship chrome near the bottom or the top-left return area', () => {
  const controlsTarget = {};
  const hotzoneTarget = {};
  const backTarget = {};
  const backHotzoneTarget = {};
  const upperVideoTarget = {};
  let revealCalls = 0;
  const { handleToolbarPointerMove } = loadFunctions(
    rendererSource,
    ['handleToolbarPointerMove'],
    {
      worshipActive: true,
      $: (id) => ({
        contains: (target) => ({
          worshipControls: controlsTarget,
          worshipHotzone: hotzoneTarget,
          wBackTop: backTarget,
          worshipBackHotzone: backHotzoneTarget
        })[id] === target
      }),
      showToolbar: () => { revealCalls++; }
    }
  );

  handleToolbarPointerMove({ target: upperVideoTarget });
  assert.equal(revealCalls, 0, 'ordinary movement over the video should stay unobtrusive');
  handleToolbarPointerMove({ target: hotzoneTarget });
  handleToolbarPointerMove({ target: controlsTarget });
  handleToolbarPointerMove({ target: backHotzoneTarget });
  handleToolbarPointerMove({ target: backTarget });
  assert.equal(revealCalls, 4, 'bottom and top-left worship controls should reveal together');
});

test('keeps worship controls visible while hovered and otherwise hides them after one second', () => {
  const runScenario = (hovered) => {
    const visible = new Set();
    let timer = null;
    let delay = null;
    const elements = {
      toolbar: {
        classList: {
          add: (name) => visible.add(`toolbar:${name}`),
          remove: (name) => visible.delete(`toolbar:${name}`)
        }
      },
      worshipControls: {
        classList: {
          add: (name) => visible.add(`worship:${name}`),
          remove: (name) => visible.delete(`worship:${name}`)
        }
      },
      wBackTop: {
        classList: {
          add: (name) => visible.add(`back:${name}`),
          remove: (name) => visible.delete(`back:${name}`)
        }
      },
      settingsPanel: { classList: { contains: (name) => name === 'hidden' } }
    };
    const { showToolbar } = loadFunctions(rendererSource, ['showToolbar'], {
      $: (id) => elements[id],
      worshipActive: true,
      worshipControlsHovered: hovered,
      hideTimer: null,
      MAIN_TOOLBAR_HIDE_MS: 2200,
      WORSHIP_CONTROLS_HIDE_MS: 1000,
      clearTimeout: () => {},
      setTimeout: (callback, milliseconds) => {
        timer = callback;
        delay = milliseconds;
        return 1;
      }
    });

    showToolbar();
    assert.equal(visible.has('worship:show'), true);
    assert.equal(visible.has('back:show'), true);
    timer();
    return {
      delay,
      controlsVisible: visible.has('worship:show'),
      backVisible: visible.has('back:show')
    };
  };

  assert.deepEqual(runScenario(true), { delay: 1000, controlsVisible: true, backVisible: true });
  assert.deepEqual(runScenario(false), { delay: 1000, controlsVisible: false, backVisible: false });
});

test('reveals the cover toolbar only near the bottom and keeps it while hovered', () => {
  const toolbarTarget = {};
  const middleTarget = {};
  let revealCalls = 0;
  const toolbar = { contains: (target) => target === toolbarTarget };
  const elements = { toolbar };
  const { handleToolbarPointerMove } = loadFunctions(
    rendererSource,
    ['pointerCoordinate', 'coverToolbarHotzoneHeight', 'shouldRevealCoverToolbarFromPointer', 'handleToolbarPointerMove'],
    {
      $: (id) => elements[id],
      window: { innerHeight: 720 },
      worshipActive: false,
      MAIN_TOOLBAR_HOTZONE_RATIO: 0.16,
      MAIN_TOOLBAR_HOTZONE_MIN: 72,
      MAIN_TOOLBAR_HOTZONE_MAX: 150,
      showToolbar: () => { revealCalls++; }
    }
  );

  handleToolbarPointerMove({ clientY: 320, target: middleTarget });
  assert.equal(revealCalls, 0, 'middle movement should not reveal the cover toolbar');
  handleToolbarPointerMove({ clientY: 650, target: middleTarget });
  assert.equal(revealCalls, 1, 'bottom hotzone should reveal the cover toolbar');
  handleToolbarPointerMove({ clientY: 320, target: toolbarTarget });
  assert.equal(revealCalls, 2, 'hovering the visible toolbar should keep it active');
});

test('auto-hides the cover toolbar by default, respecting hover and explicit pinning', () => {
  const runScenario = (hovered, pinToolbar) => {
    const visible = new Set();
    let timer = null;
    let delay = null;
    const elements = {
      toolbar: {
        classList: {
          add: (name) => visible.add(`toolbar:${name}`),
          remove: (name) => visible.delete(`toolbar:${name}`)
        }
      },
      flowScreen: { classList: { contains: (name) => name === 'hidden' } },
      worshipControls: { classList: { add() {}, remove() {} } },
      wBackTop: { classList: { add() {}, remove() {} } },
      settingsPanel: { classList: { contains: (name) => name === 'hidden' } }
    };
    const { showToolbar } = loadFunctions(rendererSource, ['showToolbar'], {
      $: (id) => elements[id],
      worshipActive: false,
      mainToolbarHovered: hovered,
      cfg: { pinToolbar },
      worshipControlsHovered: false,
      hideTimer: null,
      MAIN_TOOLBAR_HIDE_MS: 1000,
      WORSHIP_CONTROLS_HIDE_MS: 1000,
      clearTimeout: () => {},
      setTimeout: (callback, milliseconds) => {
        timer = callback;
        delay = milliseconds;
        return 1;
      }
    });

    showToolbar();
    assert.equal(visible.has('toolbar:show'), true);
    timer();
    return { delay, toolbarVisible: visible.has('toolbar:show') };
  };

  assert.deepEqual(runScenario(false), { delay: 1000, toolbarVisible: false });
  assert.deepEqual(runScenario(false, true), { delay: 1000, toolbarVisible: true });
  assert.deepEqual(runScenario(true, false), { delay: 1000, toolbarVisible: true });
  assert.deepEqual(runScenario(false, false), { delay: 1000, toolbarVisible: false });
});

test('keeps only the song name when YouTube metadata identifies artist, album or format labels', async () => {
  const names = [
    'sanitizeMediaTitle',
    'stripWorshipTitleNoise',
    'worshipTitleIdentity',
    'worshipMetadataPart',
    'inferWorshipSongTitle'
  ];
  const functions = loadFunctions(mainSource, names);

  assert.deepEqual(plain(functions.inferWorshipSongTitle({
    title: '讚美之泉 Stream of Praise - 美好的創造 (Official MV)',
    authorName: '讚美之泉 Stream of Praise'
  })), { title: '美好的創造', confident: true });
  assert.deepEqual(plain(functions.inferWorshipSongTitle({
    title: '【美好的創造 Beautifully Made】官方歌詞版MV (Official Lyrics MV) - 讚美之泉敬拜讚美 (22)',
    uploader: '讚美之泉 Stream Of Praise Music Ministries'
  })), { title: '美好的創造 Beautifully Made', confident: true });
  assert.deepEqual(plain(functions.inferWorshipSongTitle({
    title: 'Goodness of God (Lyrics) - Bethel Music',
    uploader: 'Bethel Music'
  })), { title: 'Goodness of God', confident: true });
  assert.deepEqual(plain(functions.inferWorshipSongTitle({
    title: '依然愛我｜盛曉玫《幸福》專輯',
    artist: '盛曉玫',
    album: '幸福'
  })), { title: '依然愛我', confident: true });
  assert.deepEqual(plain(functions.inferWorshipSongTitle({
    title: '依然愛我 You still love me 盛曉玫 Amy Sand 泥土音樂專輯 8：不變的愛',
    uploader: '泥土音樂Clay Music'
  })), { title: '依然愛我', confident: true });
  assert.deepEqual(plain(functions.inferWorshipSongTitle({
    title: '幸福/ Blessed, 盛曉玫 / Amy Sand, 泥土音樂專輯 6：幸福',
    uploader: '泥土音樂Clay Music'
  })), { title: '幸福', confident: true });
  assert.deepEqual(plain(functions.inferWorshipSongTitle({
    title: '歌名 - 特別版本',
    track: '真正歌名（2026 重製版）',
    artist: '歌手'
  })), { title: '真正歌名（2026 重製版）', confident: true });
  assert.deepEqual(plain(functions.inferWorshipSongTitle({
    title: '祢愛永不止息 - Acoustic Version'
  })), { title: '祢愛永不止息 - Acoustic Version', confident: false }, 'ambiguous punctuation must be preserved');
  assert.equal(functions.stripWorshipTitleNoise('【敬拜讚美】新的事將要成就【官方動態歌詞】'), '新的事將要成就');
});

test('asks yt-dlp for structured song metadata only when oEmbed is ambiguous', async () => {
  let execArgs = null;
  const functions = loadFunctions(
    mainSource,
    [
      'normalizeMediaRequest',
      'sanitizeMediaTitle',
      'stripWorshipTitleNoise',
      'worshipTitleIdentity',
      'worshipMetadataPart',
      'inferWorshipSongTitle',
      'parseYtDlpWorshipMetadata',
      'fetchYtDlpWorshipMetadata',
      'fetchYouTubeMetadata'
    ],
    {
      httpGetJson: async () => ({ title: '歌手 - 原始影片標題 - 專輯', author_name: '不相同的頻道' }),
      execFileP: async (...args) => {
        execArgs = args;
        return { stdout: JSON.stringify({
          title: '歌手 - 原始影片標題 - 專輯',
          track: '原始影片標題',
          artist: '歌手',
          album: '專輯',
          uploader: '官方頻道'
        }) };
      },
      resolveYtDlpPath: () => 'yt-dlp-test',
      spawnEnv: () => ({ NO_COLOR: '1' }),
      YOUTUBE_OEMBED_TIMEOUT_MS: 5_000,
      YOUTUBE_METADATA_TIMEOUT_MS: 15_000
    }
  );

  assert.deepEqual(plain(await functions.fetchYouTubeMetadata('https://youtu.be/abc123')), {
    title: '原始影片標題',
    url: 'https://youtu.be/abc123'
  });
  assert.ok(execArgs, 'ambiguous oEmbed title should request structured metadata');
  assert.ok(execArgs[1].includes('%(.{title,track,artist,album,uploader,channel})j'));
});

test('validates custom worship presets with the same YouTube policy', () => {
  const { normalizeCustomWorshipUrl } = loadFunctions(rendererSource, ['normalizeCustomWorshipUrl']);

  assert.equal(
    normalizeCustomWorshipUrl('https://youtu.be/abc'),
    'https://youtu.be/abc'
  );
  assert.equal(normalizeCustomWorshipUrl('http://youtube.com/watch?v=abc'), '');
  assert.equal(normalizeCustomWorshipUrl('https://youtube.com.evil.example/watch?v=abc'), '');
  assert.equal(normalizeCustomWorshipUrl('https://example.com/video'), '');
});

test('never combines a stale metadata result with a newer worship URL', async () => {
  const firstUrl = 'https://youtu.be/first11';
  const secondUrl = 'https://youtu.be/second22';
  const cfg = {
    useWorshipPreset: false,
    worshipUrl: firstUrl,
    worshipTitle: '',
    worshipTitleUrl: '',
    customWorshipPresets: []
  };
  const elements = {
    inWorshipUrl: { value: firstUrl },
    inWorshipTitle: { value: '', dataset: {} }
  };
  let lookupImplementation;
  let saveResolve = null;
  let delaySave = false;
  const document = { getElementById: () => ({ options: [], selectedOptions: [] }) };
  const functions = loadFunctions(
    rendererSource,
    [
      'youtubeVideoId',
      'normalizeWorshipTitle',
      'meaningfulWorshipTitle',
      'sameWorshipUrl',
      'currentWorshipAnnouncement',
      'ensureCurrentWorshipAnnouncementTitle'
    ],
    {
      cfg,
      document,
      $: (id) => elements[id],
      lookupWorshipTitle: (url) => lookupImplementation(url),
      customWorshipPresets: () => cfg.customWorshipPresets,
      updateCustomWorshipPresetTitle: () => '',
      toast() {},
      window: {
        api: {
          setConfig: async () => {
            if (!delaySave) return;
            await new Promise((resolve) => { saveResolve = resolve; });
          }
        }
      }
    }
  );

  let failLookup;
  lookupImplementation = () => new Promise((resolve) => { failLookup = resolve; });
  const failedRequest = functions.ensureCurrentWorshipAnnouncementTitle();
  cfg.worshipUrl = secondUrl;
  cfg.worshipTitle = '第二首歌';
  cfg.worshipTitleUrl = secondUrl;
  failLookup('');
  assert.deepEqual(plain(await failedRequest), { title: '第二首歌', url: secondUrl });

  cfg.worshipUrl = firstUrl;
  cfg.worshipTitle = '';
  cfg.worshipTitleUrl = firstUrl;
  elements.inWorshipUrl.value = firstUrl;
  elements.inWorshipTitle.value = '';
  lookupImplementation = async () => '第一首歌';
  delaySave = true;
  const savingRequest = functions.ensureCurrentWorshipAnnouncementTitle();
  while (!saveResolve) await new Promise((resolve) => setImmediate(resolve));
  cfg.worshipUrl = secondUrl;
  cfg.worshipTitle = '第二首歌';
  cfg.worshipTitleUrl = secondUrl;
  elements.inWorshipUrl.value = secondUrl;
  elements.inWorshipTitle.value = '第二首歌';
  saveResolve();
  assert.deepEqual(plain(await savingRequest), { title: '第二首歌', url: secondUrl });
});

test('does not mistake interrupted download fragments for final cache files', () => {
  const { isIncompleteCacheName } = loadFunctions(mainSource, ['isIncompleteCacheName']);

  for (const incomplete of [
    'video_hash.mp4.part',
    'video_hash.webm.ytdl',
    'video_hash.mp4.download',
    'video_hash.f137.webm',
    'video_hash.f140.m4a.part'
  ]) {
    assert.equal(isIncompleteCacheName(incomplete), true, incomplete);
  }
  assert.equal(isIncompleteCacheName('video_hash.mp4'), false);
  assert.equal(isIncompleteCacheName('audio_hash.m4a'), false);
});

test('cache cleanup leaves active downloads and Mac conversion files alone until their work finishes', async () => {
  const files = ['song.mp4', 'song.visual-only.tmp.mp4', 'hymn.audio-only.tmp.m4a', 'music.m4a.part', 'orphan.tmp.mp4'];
  const removed = [];
  const activeVideo = new Map([[path.resolve('cache', 'song.mp4'), true]]);
  const activeAudio = new Map([[path.resolve('cache', 'hymn.mp4'), true]]);
  const { cleanCache } = loadFunctions(mainSource, ['isIncompleteCacheName', 'cleanCache'], {
    path, CACHE_DIR: () => path.resolve('cache'), readConfig: async () => ({}),
    inflight: new Map([['music', true]]), visualOnlyInflight: activeVideo, audioOnlyInflight: activeAudio,
    FINAL_MEDIA_EXTENSIONS: new Set(['.mp4', '.m4a']),
    fsp: {
      readdir: async () => files.filter(file => !removed.includes(file)),
      stat: async () => ({ isFile: () => true, size: 10, mtimeMs: 0 }),
      unlink: async file => removed.push(path.basename(file))
    }
  });
  await cleanCache(0);
  assert.deepEqual(removed, ['orphan.tmp.mp4']);
  activeVideo.clear(); activeAudio.clear();
  await cleanCache(0);
  assert.deepEqual(removed, ['orphan.tmp.mp4', 'song.mp4', 'song.visual-only.tmp.mp4', 'hymn.audio-only.tmp.m4a']);
});

test('keeps video quality variants in separate cache entries', () => {
  const { cacheKey } = loadFunctions(mainSource, ['cacheKey'], { crypto });
  const url = 'https://www.youtube.com/watch?v=abc';

  assert.notEqual(cacheKey(url, 'video', 720), cacheKey(url, 'video', 1080));
  assert.equal(cacheKey(url, 'audio', 720), cacheKey(url, 'audio', 1080));
});

test('builds yt-dlp download args with YouTube client fallback and bounded sockets', () => {
  const { ytDlpDownloadArgs, isYtDlpForbiddenError, ytDlpForbiddenMessage, ytDlpProgressPhase } = loadFunctions(
    mainSource,
    ['ytDlpDownloadArgs', 'isYtDlpForbiddenError', 'ytDlpForbiddenMessage', 'ytDlpProgressPhase']
  );
  const videoArgs = ytDlpDownloadArgs('https://youtu.be/abc', 'video', 720, '/tmp/video.%(ext)s', '/tmp/bin');

  assert.ok(videoArgs.includes('--no-cache-dir'));
  assert.equal(videoArgs[videoArgs.indexOf('--output-na-placeholder') + 1], 'null', 'missing fields must remain valid JSON');
  assert.equal(videoArgs.includes('--check-formats'), false);
  assert.equal(videoArgs[videoArgs.indexOf('--socket-timeout') + 1], '20');
  assert.ok(videoArgs.includes('--force-ipv4'));
  assert.equal(videoArgs[videoArgs.indexOf('--extractor-args') + 1], 'youtube:player_client=web_embedded,default');
  assert.ok(videoArgs.includes('--retry-sleep'));
  assert.ok(videoArgs.includes('--ffmpeg-location'));
  const progressTemplate = videoArgs[videoArgs.indexOf('--progress-template') + 1];
  assert.match(progressTemplate, /%\(progress\.fragment_index\)j/);
  assert.match(progressTemplate, /%\(progress\.fragment_count\)j/);
  assert.equal(videoArgs[videoArgs.indexOf('-f') + 1], 'bestvideo[height<=720]+bestaudio/best[height<=720]/best');
  assert.deepEqual(plain(videoArgs.slice(-2)), ['--', 'https://youtu.be/abc']);

  const audioArgs = ytDlpDownloadArgs('https://youtu.be/abc', 'audio', 1080, '/tmp/audio.%(ext)s', '');
  assert.ok(audioArgs.includes('--no-cache-dir'));
  assert.equal(audioArgs.includes('--check-formats'), false);
  assert.equal(audioArgs[audioArgs.indexOf('--socket-timeout') + 1], '20');
  assert.ok(audioArgs.includes('--force-ipv4'));
  assert.equal(audioArgs[audioArgs.indexOf('--extractor-args') + 1], 'youtube:player_client=web_embedded,default');
  assert.equal(audioArgs.includes('--ffmpeg-location'), false);
  assert.deepEqual(plain(audioArgs.slice(-2)), ['--', 'https://youtu.be/abc']);

  assert.equal(isYtDlpForbiddenError(new Error('unable to download video data: HTTP Error 403: Forbidden')), true);
  assert.equal(isYtDlpForbiddenError(new Error('network timeout')), false);
  assert.match(
    ytDlpForbiddenMessage(new Error('HTTP Error 403: Forbidden'), { updated: false, current: '2026.07.04' }).message,
    /yt-dlp 已是最新版本/
  );
  assert.match(
    ytDlpForbiddenMessage(new Error('HTTP Error 403: Forbidden'), { updated: false, current: '2026.07.04' }).message,
    /不是 macOS 軟體更新檔下載失敗/
  );
  assert.match(
    ytDlpForbiddenMessage(new Error('HTTP Error 403: Forbidden'), { updated: true, to: '2026.08.18' }).message,
    /已自動更新 yt-dlp 至 2026\.08\.18/
  );
  assert.equal(ytDlpProgressPhase('[youtube] abc: Downloading webpage'), 'extract');
  assert.equal(ytDlpProgressPhase('[youtube] [jsc:deno] Solving JS challenges using deno'), 'extract');
  assert.equal(ytDlpProgressPhase('[info] Testing format 399'), 'check');
  assert.equal(ytDlpProgressPhase('[info] abc: Downloading 1 format(s): 399+251'), 'download');
  assert.equal(ytDlpProgressPhase('[Merger] Merging formats into "test.mp4"'), 'merge');
});

test('formats media progress phases before yt-dlp reports percentages', () => {
  const { mediaProgressLabel } = loadFunctions(rendererSource, ['mediaProgressLabel']);

  assert.equal(mediaProgressLabel('video', 0, 'prepare'), '敬拜影片準備中...');
  assert.equal(mediaProgressLabel('video', 0, 'extract', '載入'), '敬拜影片解析連結中...');
  assert.equal(mediaProgressLabel('video', 0, 'check'), '敬拜影片檢查格式中...');
  assert.equal(mediaProgressLabel('audio', 0, 'update'), '背景音樂更新下載工具中…');
  assert.equal(mediaProgressLabel('video', 0, 'fallback720'), '敬拜影片改用 720p 重新下載中…');
  assert.equal(mediaProgressLabel('video', 49.6, 'download', '載入'), '敬拜影片載入中 50%');
  assert.equal(mediaProgressLabel('video', 99, 'merge'), '敬拜影片合併檔案中...');
  assert.equal(mediaProgressLabel('video', 25, 'download', '下載', { downloadedBytes: 48 * 1024 ** 2 }),
    '敬拜影片下載中 25% · 已下載 48.0 MB');
  assert.equal(mediaProgressLabel('video', 0, 'download', '載入', { downloadedBytes: 712 }),
    '敬拜影片載入中 · 已下載 1 KB');
  assert.equal(mediaProgressLabel('video', 99, 'merge', '下載', { downloadedBytes: 48 * 1024 ** 2 }),
    '敬拜影片合併檔案中...');
});

test('falls back from high-resolution worship video downloads to 720p', async () => {
  const calls = [];
  const functions = loadFunctions(
    mainSource,
    ['isYtDlpForbiddenError', 'ytDlpForbiddenMessage', 'downloadMediaWithRecovery'],
    {
      VIDEO_FALLBACK_QUALITY: 720,
      downloadMedia: async (url, kind, quality, downloadQuality = quality) => {
        calls.push({ url, kind, quality, downloadQuality });
        if (downloadQuality === 1080) throw new Error('unable to download video data: HTTP Error 403: Forbidden');
        return `/cache/${kind}-q${quality}-downloaded-q${downloadQuality}.mp4`;
      },
      sendProgress() {},
      autoUpdateYtDlp: async () => ({ updated: false, current: '2026.07.04' })
    }
  );

  assert.equal(
    await functions.downloadMediaWithRecovery('https://youtu.be/abc', 'video', 1080),
    '/cache/video-q1080-downloaded-q720.mp4'
  );
  assert.deepEqual(plain(calls), [
    { url: 'https://youtu.be/abc', kind: 'video', quality: 1080, downloadQuality: 1080 },
    { url: 'https://youtu.be/abc', kind: 'video', quality: 1080, downloadQuality: 720 }
  ]);
});

test('retains the first 403 for download recovery when the 720p fallback fails for another reason', async () => {
  const qualities = [];
  const { downloadMediaWithRecovery } = loadFunctions(mainSource, ['isYtDlpForbiddenError', 'downloadMediaWithRecovery'], {
    VIDEO_FALLBACK_QUALITY: 720, sendProgress() {},
    autoUpdateYtDlp: async () => ({ updated: true }),
    downloadMedia: async (_url, _kind, _quality, downloadQuality) => {
      qualities.push(downloadQuality);
      if (qualities.length === 1) throw new Error('HTTP Error 403');
      if (qualities.length === 2) throw new Error('format unavailable');
      return 'cached.mp4';
    }
  });
  assert.equal(await downloadMediaWithRecovery('video', 'video', 1080), 'cached.mp4');
  assert.deepEqual(qualities, [1080, 720, 1080]);
});

test('uses Taipei date for cover labels and announcements', () => {
  const cfg = { dateAuto: true };
  const functions = loadFunctions(
    rendererSource,
    ['appDateParts', 'appDateKey', 'appWeekday', 'systemDateMD', 'systemDateChinese', 'todayCNDate'],
    {
      cfg,
      CN_WEEKDAYS: ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六']
    }
  );
  const taipeiMorningWhilePacificYesterday = new Date('2026-08-25T01:00:00.000Z');

  assert.equal(functions.appDateKey(taipeiMorningWhilePacificYesterday), '2026-08-25');
  assert.equal(functions.systemDateMD(taipeiMorningWhilePacificYesterday), '8/25');
  assert.equal(functions.systemDateChinese(taipeiMorningWhilePacificYesterday), '8月25日');
  assert.equal(functions.todayCNDate(taipeiMorningWhilePacificYesterday), '8月25日星期二');
});

test('keeps cover, announcement, host and refresh decisions on the next day from 17:30', () => {
  const functions = loadFunctions(rendererSource,
    ['appDateParts', 'appDateKey', 'appWeekday', 'systemDateMD', 'systemDateChinese', 'todayCNDate', 'needsDailyReadingRefresh'], {
      cfg: { dateAuto: true }, CN_WEEKDAYS: ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'],
      lastDailyRefreshDateKey: '2026-09-22', lastDailyRefreshOkDateKey: '2026-09-22'
    });
  const before = new Date('2026-09-22T09:29:59Z');
  const after = new Date('2026-09-22T09:30:00Z');
  assert.equal(functions.needsDailyReadingRefresh(before), false);
  assert.equal(functions.needsDailyReadingRefresh(after), true);
  assert.equal(functions.systemDateMD(after), '9/23');
  assert.equal(functions.systemDateChinese(after), '9月23日');
  assert.equal(functions.todayCNDate(after), '9月23日星期三');
  const { taipeiDateKey } = loadFunctions(fs.readFileSync(path.join(projectRoot, 'src/host/host.js'), 'utf8'), ['taipeiDateKey']);
  assert.equal(taipeiDateKey(after), functions.appDateKey(after));
  const prepared = loadFunctions(rendererSource, ['appDateParts', 'appDateKey', 'needsDailyReadingRefresh'], {
    lastDailyRefreshDateKey: '2026-09-23', lastDailyRefreshOkDateKey: '2026-09-23'
  });
  assert.equal(prepared.needsDailyReadingRefresh(new Date('2026-09-22T16:00:00Z')), false);
});

test('targets tomorrow scripture after 17:30 and reports a missing next-day schedule', async () => {
  const functions = loadFunctions(mainSource,
    ['cnToNum', 'parseCsvLine', 'datePartsInAppTimeZone', 'appDateKey', 'sheetCsvUrl', 'fetchScheduleToday'], {
      httpGetText: async () => '09/22,約翰壹書,一,1,二,6\n09/23,約翰壹書,二,7,二,29'
    });
  const url = 'https://docs.google.com/spreadsheets/d/example/edit';
  const before = await functions.fetchScheduleToday(url, new Date('2026-09-22T09:29:59Z'));
  const after = await functions.fetchScheduleToday(url, new Date('2026-09-22T09:30:00Z'));
  assert.equal(before.row.startV, 1);
  assert.equal(after.row.startV, 7);
  assert.equal(after.date, '2026-09-23');
  assert.equal((await functions.fetchScheduleToday(url, new Date('2026-09-23T09:30:00Z'))).found, false);
});

test('fetches the dated Utmost archive for preparation and rejects a homepage from another day', async () => {
  const urls = [];
  let correct = true;
  const functions = loadFunctions(mainSource, ['datePartsInAppTimeZone', 'todayChineseDate', 'fetchUtmostToday'], {
    httpGetText: async (url) => { urls.push(url); return 'html'; },
    parseUtmostHtml: () => ({ ok: true, date: correct ? '9月23日' : '9月22日', body: 'body' })
  });
  const now = new Date('2026-09-22T09:30:00Z');
  assert.equal((await functions.fetchUtmostToday(now)).ok, true);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/2020\/09\/23\/\?calendar-redirect=true/);
  correct = false;
  assert.equal((await functions.fetchUtmostToday(now)).ok, false);
});

test('does not load an old scripture reference when the devotional date has changed', async () => {
  const cfg = { scheduleEnabled: true, scriptureDateKey: '2026-09-22' };
  const functions = loadFunctions(rendererSource, ['scriptureIsCurrent', 'ensureScriptureData'], {
    cfg, appDateKey: () => '2026-09-23', systemDateMD: () => '9/23',
    window: { api: { biblePassage: () => assert.fail('old scripture was fetched') } }
  });
  assert.equal(functions.scriptureIsCurrent(), false);
  assert.equal((await functions.ensureScriptureData()).ok, false);
  cfg.scriptureDateKey = '2026-09-23';
  assert.equal(functions.scriptureIsCurrent(), true);
});

function dailyProjectionFixture() {
  const date = '2026-09-22';
  const cfg = {
    scheduleEnabled: true, scheduleUrl: 'schedule', scriptureDateKey: date, scriptureBook: '詩篇',
    scriptureStartCh: 1, scriptureStartV: 1, scriptureEndCh: 1, scriptureEndV: 3
  };
  const fixture = {
    date, cfg, endV: 3, bible: { ok: true, body: '甲|乙|丙' }, utmost: { ok: false },
    bibleRequests: 0, utmostRequests: 0, renders: 0
  };
  const api = {
    scheduleToday: async () => ({
      ok: true, found: true, date: fixture.date, row: { book: '詩篇', startCh: 1, startV: 1, endCh: 1, endV: fixture.endV }
    }),
    biblePassage: async () => { fixture.bibleRequests++; return { ...fixture.bible }; },
    utmostToday: async () => { fixture.utmostRequests++; return { ...fixture.utmost }; },
    setConfig: async () => ({ ok: true })
  };
  const context = vm.createContext({
    fixture, sendStage() {}, checkVideo() {}, pendingSettingsSave: 0, savedCutoff: undefined,
    document: { getElementById: () => ({ dataset: {}, classList: { contains() { return false; } } }) },
    window: { api, addEventListener() {}, AssignmentShared: require('../src/assignment-shared'), BIBLE: [{ n: '詩篇', v: [6] }] }
  });
  const run = (code) => vm.runInContext(code, context);
  run(rendererSource);
  run(`
    cfg = fixture.cfg;
    flowStep = 'scripture';
    appDateKey = () => fixture.date;
    systemDateMD = systemDateChinese = () => fixture.date;
    applyCover = fillScriptureControls = setFlowVisible = hideFlowFooterImmediately = () => {};
    waitForFlowLayout = fitCurrentFlowPageToScreen = async () => true;
    parseScriptureVerses = (body) => body.split('|');
    buildScripturePagesByFit = (verses) => verses;
    currentScriptureSegments = () => [];
    renderFlowPage = () => { fixture.renders++; };
  `);
  return { fixture, run };
}

test('keeps the projected Scripture page through partial outages and refreshes same-day changes in place', async () => {
  const { fixture, run } = dailyProjectionFixture();
  await run('showScriptureFlow(flowNavigationToken)');
  run('flowPageIndex = 2');
  const renders = fixture.renders;
  assert.equal(await run('refreshDailyReadingDataIfNeeded()'), false, 'Utmost unavailable');
  assert.equal(await run('refreshDailyReadingDataIfNeeded()'), false);
  assert.equal(run('flowPages[flowPageIndex]'), '丙');
  assert.equal(fixture.bibleRequests, 1);
  assert.equal(fixture.utmostRequests, 2);
  assert.equal(fixture.renders, renders);

  fixture.utmost = { ok: true, body: '今天的竭誠' };
  fixture.bible = { ok: false, error: 'offline' };
  assert.equal(await run('refreshDailyReadingData({ forceRefresh: true })'), false);
  assert.equal(fixture.renders, renders, 'failed manual refresh retains the good copy');
  assert.equal(run('flowPageIndex'), 2);
  fixture.bible = { ok: true, body: '甲|乙|丙修訂' };
  assert.equal(await run('refreshDailyReadingDataIfNeeded()'), true);
  assert.equal(run('flowPages[flowPageIndex]'), '丙修訂');
  assert.equal(fixture.utmostRequests, 3, 'online source is not repeatedly downloaded');
  await run('refreshDailyReadingData({ forceRefresh: true })');
  assert.equal(fixture.renders, renders + 1, 'identical manual refresh does not redraw');
  fixture.endV = 2;
  fixture.bible = { ok: true, body: '新甲|新乙' };
  await run('refreshDailyReadingData({ forceRefresh: true })');
  assert.equal(run('flowPages[flowPageIndex]'), '新甲', 'changed reference starts at the first page');
});

test('keeps same-day Utmost while offline and never projects a cached reading as the next day', async () => {
  const { fixture, run } = dailyProjectionFixture();
  fixture.utmost = { ok: true, title: '今日', body: '今天的竭誠' };
  await run("flowStep = 'utmost'; showUtmostFlow(flowNavigationToken)");
  fixture.utmost = { ok: false, error: 'offline' };
  await run('refreshDailyReadingData({ forceRefresh: true })');
  assert.deepEqual(plain(run('flowPages[0].paragraphs')), ['今天的竭誠']);
  fixture.date = '2026-09-23';
  fixture.bible = { ok: false, error: 'offline' };
  assert.equal(await run('refreshDailyReadingDataIfNeeded()'), false);
  assert.match(run('flowPages[0].paragraphs[0]'), /無法抓取/);
  await run("flowStep = 'scripture'; showScriptureFlow(flowNavigationToken)");
  assert.match(run('flowPages[0]'), /無法抓取/);
  fixture.bible = { ok: true, body: '明日經文' };
  fixture.utmost = { ok: true, body: '明日竭誠' };
  assert.equal(await run('refreshDailyReadingDataIfNeeded()'), true);
  assert.equal(run('flowPages[flowPageIndex]'), '明日經文');
  await run("flowStep = 'utmost'; showUtmostFlow(flowNavigationToken)");
  assert.deepEqual(plain(run('flowPages[0].paragraphs')), ['明日竭誠']);
});

test('aligns automatic date checks with 17:30 rather than app launch time', () => {
  const timers = [];
  let refreshes = 0;
  const { scheduleDailyReadingRefresh } = loadFunctions(rendererSource, ['scheduleDailyReadingRefresh'], {
    Date: { now: () => new Date('2026-09-22T09:29:45.123Z').getTime() },
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
    handleDailyReadingLifecycleWake: () => { refreshes++; }
  });
  scheduleDailyReadingRefresh();
  assert.equal(timers[0].delay, 14877);
  timers[0].callback();
  assert.equal(refreshes, 1);
  assert.equal(timers.length, 2);
});

test('looks up Scripture schedule rows by Taipei date', async () => {
  const functions = loadFunctions(
    mainSource,
    ['cnToNum', 'parseCsvLine', 'datePartsInAppTimeZone', 'appDateKey', 'sheetCsvUrl', 'fetchScheduleToday'],
    {
      httpGetText: async () => [
        '08/24,希伯來書,十二,1,十二,29',
        '08/25,希伯來書,十三,1,十三,25'
      ].join('\n')
    }
  );

  const result = await functions.fetchScheduleToday(
    'https://docs.google.com/spreadsheets/d/exampleSheetId/edit?gid=0',
    new Date('2026-08-25T01:00:00.000Z')
  );

  assert.deepEqual(plain(result), {
    ok: true,
    found: true,
    row: { book: '希伯來書', startCh: 13, startV: 1, endCh: 13, endV: 25 },
    date: '2026-08-25'
  });
});

test('applies the September 22 financial-numeral book name and splits all 16 verses', async () => {
  const bibleContext = vm.createContext({ window: {} });
  vm.runInContext(fs.readFileSync(path.join(projectRoot, 'src/renderer/bible.js'), 'utf8'), bibleContext);
  const bible = bibleContext.window.BIBLE;
  const assignment = require('../src/assignment-shared');
  const { fetchScheduleToday } = loadFunctions(mainSource,
    ['cnToNum', 'parseCsvLine', 'datePartsInAppTimeZone', 'appDateKey', 'sheetCsvUrl', 'fetchScheduleToday'],
    { httpGetText: async () => '09/22,約翰壹書,一,1,二,6\r\n09/23,約翰壹書,二,7,二,29' });
  const schedule = await fetchScheduleToday('https://docs.google.com/spreadsheets/d/example/edit',
    new Date('2026-09-22T00:30:00Z'));
  const cfg = { scriptureBook: '彼得前書', scriptureStartCh: 4, scriptureStartV: 1, scriptureEndCh: 4, scriptureEndV: 19 };
  let saved;
  const { applyScheduleRow, bookByName } = loadFunctions(rendererSource,
    ['applyScheduleRow', 'clampNum', 'bookByName', 'saveSettings'], {
      cfg, $: () => ({ classList: { contains() { return false; } } }),
      window: { BIBLE: bible, AssignmentShared: assignment, api: { setConfig: async (value) => { saved = { ...value }; } } },
      fillScriptureControls: () => {}, applyCover: () => {}, invalidateScriptureData: () => {}
    });
  assert.equal(applyScheduleRow(schedule.row, schedule.date), true);
  assert.deepEqual(saved, { scriptureBook: '約翰一書', scriptureDateKey: '2026-09-22', scriptureStartCh: 1, scriptureStartV: 1, scriptureEndCh: 2, scriptureEndV: 6 });
  assert.equal(bookByName('約翰壹書').n, '約翰一書');
  for (const [alias, canonical] of [['約翰壹書', '約翰一書'], ['約翰貳書', '約翰二書'], ['約翰參書', '約翰三書']]) {
    assert.equal(assignment.findBibleBook(` ${alias} `, bible).n, canonical);
    assert.equal(assignment.findBibleBook(canonical, bible).n, canonical);
  }
  assert.equal(applyScheduleRow({ ...schedule.row, book: '未知書卷' }, schedule.date), false);
  const segments = assignment.scriptureSegments(schedule, bible);
  assert.deepEqual(segments.map(({ label, count }) => ({ label, count })), [
    { label: '1:1–5', count: 5 }, { label: '1:6–10', count: 5 }, { label: '2:1–6', count: 6 }
  ]);
  assert.deepEqual(segments, assignment.scriptureSegments({ ...schedule.row, book: saved.scriptureBook }, bible));
  const hostSource = fs.readFileSync(path.join(projectRoot, 'src/host/host.js'), 'utf8');
  const { scriptureSegmentSummary } = loadFunctions(hostSource, ['scriptureSegmentSummary']);
  assert.equal(scriptureSegmentSummary(segments), '3 人較合適');
  assert.equal(scriptureSegmentSummary([{ count: 4 }]), '1 人較合適');
  assert.doesNotMatch(scriptureSegmentSummary([{ count: 0 }]), /1 人較合適/);
});

test('builds the announcement from the renderer implementation and current config', () => {
  const cfg = {
    dateAuto: true,
    zoomUrl: 'https://us06web.zoom.us/j/77730692079?pwd=EbYm30dRERJb8FI3GRHadpkqdNLfE4.1',
    scriptureBook: '提摩太後書',
    scriptureStartCh: 3,
    scriptureStartV: 1,
    scriptureEndCh: 3,
    scriptureEndV: 17,
    useWorshipPreset: true,
    worshipTitle: '讚美之泉（美好的創造）',
    worshipTitleUrl: 'https://youtu.be/7mrMh_2tXCI',
    worshipUrl: 'https://youtu.be/7mrMh_2tXCI?si=xiVMJ-2zx56L9oeW',
    customWorshipPresets: [{
      title: '讚美之泉（美好的創造）',
      url: 'https://www.youtube.com/watch?v=7mrMh_2tXCI'
    }]
  };
  const functions = loadFunctions(
    rendererSource,
    [
      'parseZoomUrl',
      'appDateParts',
      'appWeekday',
      'todayCNDate',
      'chineseChapterNumber',
      'formatScriptureAnnouncementRef',
      'youtubeVideoId',
      'normalizeWorshipTitle',
      'meaningfulWorshipTitle',
      'sameWorshipUrl',
      'currentWorshipAnnouncement',
      'buildAnnounceText'
    ],
    {
      cfg,
      CN_WEEKDAYS: ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'],
      ZOOM_MEETING_PASSCODE: '52141425',
      ZOOM_PASSCODE_HINT: '我愛耶穌耶穌愛我'
    }
  );
  const announcement = functions.buildAnnounceText(new Date('2026-07-17T01:00:00.000Z'));

  assert.equal(announcement, [
    '親愛的活水家人們，早安，',
    '今天是7月17日星期五。',
    '',
    '請預備大家的聖經',
    '【聖經】提摩太後書三：1-17',
    '【竭誠獻上】',
    '',
    '主題: 早靈修班',
    '時間: 週二-周五 8:30 am',
    '',
    '加入 Zoom 會議',
    'https://us06web.zoom.us/j/77730692079?pwd=EbYm30dRERJb8FI3GRHadpkqdNLfE4.1',
    '',
    '蘋果電腦平板手機，',
    '請手動輸入帳號密碼喔！',
    '帳號：777 3069 2079',
    '密碼：52141425',
    '(我愛耶穌耶穌愛我）',
    '',
    '敬拜詩歌：讚美之泉（美好的創造）',
    'https://youtu.be/7mrMh_2tXCI?si=xiVMJ-2zx56L9oeW'
  ].join('\n'));
});

test('formats manual announcement dates and Chinese scripture chapter numbers', () => {
  const cfg = {
    dateAuto: false,
    dateManual: '7/18',
    scriptureBook: '詩篇',
    scriptureStartCh: 119,
    scriptureStartV: 105,
    scriptureEndCh: 119,
    scriptureEndV: 106
  };
  const functions = loadFunctions(
    rendererSource,
    ['appDateParts', 'appWeekday', 'todayCNDate', 'chineseChapterNumber', 'formatScriptureAnnouncementRef'],
    {
      cfg,
      CN_WEEKDAYS: ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六']
    }
  );

  assert.equal(functions.todayCNDate(new Date('2026-01-01T01:00:00.000Z')), '7月18日星期六');
  assert.equal(functions.chineseChapterNumber(10), '十');
  assert.equal(functions.chineseChapterNumber(105), '一百零五');
  assert.equal(functions.chineseChapterNumber(119), '一百一十九');
  assert.equal(functions.formatScriptureAnnouncementRef(), '詩篇一百一十九：105-106');
  cfg.scriptureBook = '創世記';
  cfg.scriptureStartCh = 3;
  cfg.scriptureStartV = 17;
  cfg.scriptureEndCh = 4;
  cfg.scriptureEndV = 2;
  assert.equal(functions.formatScriptureAnnouncementRef(), '創世記三：17-四：2');
});

test('resolves manual worship announcement titles by YouTube video id and rejects stale titles', () => {
  const cfg = {
    useWorshipPreset: false,
    worshipUrl: 'https://youtu.be/7mrMh_2tXCI?si=current-share',
    worshipTitle: '讚美之泉（美好的創造）',
    worshipTitleUrl: 'https://www.youtube.com/watch?v=7mrMh_2tXCI',
    customWorshipPresets: []
  };
  const select = {
    options: [
      { value: '', textContent: '選擇敬拜影片' },
      {
        value: 'https://www.youtube.com/watch?v=7mrMh_2tXCI&list=example',
        textContent: '讚美之泉（美好的創造）'
      }
    ],
    selectedOptions: []
  };
  const document = { getElementById: () => select };
  const functions = loadFunctions(
    rendererSource,
    ['youtubeVideoId', 'normalizeWorshipTitle', 'meaningfulWorshipTitle', 'sameWorshipUrl',
      'currentWorshipAnnouncement'],
    { cfg, document }
  );

  assert.equal(functions.youtubeVideoId(cfg.worshipUrl), '7mrMh_2tXCI');
  assert.deepEqual(plain(functions.currentWorshipAnnouncement()), {
    title: '讚美之泉（美好的創造）',
    url: cfg.worshipUrl
  });

  cfg.worshipTitle = '今天要顯示的自訂歌名';
  cfg.worshipTitleUrl = 'https://www.youtube.com/watch?v=7mrMh_2tXCI';
  assert.deepEqual(plain(functions.currentWorshipAnnouncement()), {
    title: '今天要顯示的自訂歌名',
    url: cfg.worshipUrl
  }, 'manual announcement title must override a matching built-in option');

  cfg.worshipUrl = '';
  cfg.worshipPreset = 'https://youtu.be/old-selection';
  cfg.worshipTitle = '不應套用到空網址';
  assert.deepEqual(plain(functions.currentWorshipAnnouncement()), { title: '', url: '' });

  cfg.worshipUrl = 'https://youtu.be/manual123?si=today';
  cfg.worshipTitle = '自行加入的敬拜歌曲';
  cfg.worshipTitleUrl = 'https://www.youtube.com/watch?v=manual123';
  assert.deepEqual(plain(functions.currentWorshipAnnouncement()), {
    title: '自行加入的敬拜歌曲',
    url: cfg.worshipUrl
  });

  cfg.worshipUrl = 'https://youtu.be/different1';
  assert.deepEqual(plain(functions.currentWorshipAnnouncement()), {
    title: '',
    url: cfg.worshipUrl
  }, 'a title saved for another URL must not leak into today\'s announcement');

  cfg.worshipTitle = '';
  cfg.worshipTitleUrl = '';
  cfg.customWorshipPresets = [{ title: '自訂敬拜影片 1', url: cfg.worshipUrl }];
  assert.deepEqual(plain(functions.currentWorshipAnnouncement()), {
    title: '',
    url: cfg.worshipUrl
  }, 'legacy placeholder titles should be treated as unresolved');

  cfg.useWorshipPreset = true;
  cfg.worshipUrl = 'https://youtu.be/duplicate1?si=selected';
  cfg.customWorshipPresets = [
    { title: '另一筆已有的歌名', url: 'https://youtu.be/duplicate1?si=older' },
    { title: '自訂敬拜影片 2', url: cfg.worshipUrl }
  ];
  const selectedPlaceholder = {
    value: cfg.worshipUrl,
    textContent: '自訂敬拜影片 2',
    dataset: { index: '1' },
    selected: true
  };
  select.options = [selectedPlaceholder];
  select.selectedOptions = [selectedPlaceholder];
  assert.deepEqual(plain(functions.currentWorshipAnnouncement()), {
    title: '',
    url: cfg.worshipUrl
  }, 'a selected legacy duplicate must not borrow another preset title');
});

test('parses scripture verses across chapter boundaries without losing chapter identity', () => {
  const { parseScriptureVerses } = loadFunctions(
    rendererSource,
    ['parseScriptureVerses'],
    {
      window: {
        BIBLE: [
          { n: '測試書', v: [31, 25, 25, 25, 25, 25, 25, 25, 28, 18] },
          { n: '長測試書', v: [31, 25, 25, 25, 25, 25, 25, 25, 41, 10] }
        ]
      }
    }
  );
  const ref = { book: '測試書', startCh: 1, startV: 30, endCh: 2, endV: 2 };
  const verses = plain(parseScriptureVerses(
    '30 第一章第三十節\n31 第一章第三十一節\n1 第二章第一節\n2 第二章第二節',
    ref
  ));

  assert.deepEqual(
    verses.map(({ chapter, number }) => [chapter, number]),
    [[1, 30], [1, 31], [2, 1], [2, 2]]
  );
  assert.deepEqual(
    verses.map(({ startsChapter }) => startsChapter),
    [false, false, true, false]
  );
  assert.deepEqual(
    verses.map(({ continuation }) => continuation),
    [false, false, false, false]
  );
  assert.equal(new Set(verses.map(({ key }) => key)).size, verses.length);

  // If an upstream passage omits intervening verses, matching must search
  // forward by verse number instead of assigning chapters positionally.
  const withMissingVerses = plain(parseScriptureVerses(
    '30 第一章第三十節\n2 第二章第二節',
    ref
  ));
  assert.deepEqual(
    withMissingVerses.map(({ chapter, number }) => [chapter, number]),
    [[1, 30], [2, 2]]
  );
  assert.equal(withMissingVerses[1].startsChapter, true);

  const withStandaloneChapterMarker = plain(parseScriptureVerses(
    '30 第一章第三十節\n31 第一章第三十一節 2\n1 第二章第一節\n2 第二章第二節',
    ref
  ));
  assert.equal(withStandaloneChapterMarker[1].text, '第一章第三十一節');
  assert.deepEqual(
    withStandaloneChapterMarker.map(({ chapter, number }) => [chapter, number]),
    [[1, 30], [1, 31], [2, 1], [2, 2]]
  );

  const chapterTenMarkerAsVerseText = plain(parseScriptureVerses(
    '40 第九章第四十節\n41 第九章第四十一節\n10第十章第一節\n2 第十章第二節\n10 第十章第十節',
    { book: '長測試書', startCh: 9, startV: 40, endCh: 10, endV: 10 }
  ));
  assert.deepEqual(
    chapterTenMarkerAsVerseText.map(({ chapter, number, text }) => [chapter, number, text]),
    [
      [9, 40, '第九章第四十節'],
      [9, 41, '第九章第四十一節'],
      [10, 1, '第十章第一節'],
      [10, 2, '第十章第二節'],
      [10, 10, '第十章第十節']
    ]
  );
  assert.deepEqual(
    chapterTenMarkerAsVerseText.map(({ startsChapter }) => startsChapter),
    [false, false, true, false, false]
  );

  const fullPassage = plain(parseScriptureVerses(
    [
      '23 第九章第二十三節',
      '24 第九章第二十四節',
      '25 第九章第二十五節',
      '26 第九章第二十六節',
      '27 第九章第二十七節',
      '28 第九章第二十八節',
      '10律法既是將來美事的影兒',
      '2 第十章第二節',
      '3 第十章第三節',
      '4 第十章第四節',
      '5 第十章第五節',
      '6 第十章第六節',
      '7 第十章第七節',
      '8 第十章第八節',
      '9 第十章第九節',
      '10 第十章第十節',
      '11 第十章第十一節',
      '12 第十章第十二節',
      '13 第十章第十三節',
      '14 第十章第十四節',
      '15 第十章第十五節',
      '16 第十章第十六節',
      '17 第十章第十七節',
      '18 第十章第十八節'
    ].join('\n'),
    { book: '測試書', startCh: 9, startV: 23, endCh: 10, endV: 18 }
  ));
  const segments = scriptureSegments(
    { book: '測試書', startCh: 9, startV: 23, endCh: 10, endV: 18 },
    [{ n: '測試書', v: [31, 25, 25, 25, 25, 25, 25, 25, 28, 18] }]
  );
  assert.deepEqual(segments.map((segment) => segment.label), ['9:23–28', '10:1–6', '10:7–12', '10:13–18']);
  assert.ok(
    fullPassage.slice(6, 12).every((verse) =>
      verse.chapter === 10 &&
      verse.number >= 1 &&
      verse.number <= 6
    ),
    'chapter 10 opening verses must stay in the second reader segment'
  );
  const { buildScripturePagesByFit } = loadScripturePaginationFunctions(() => true);
  const pages = plain(buildScripturePagesByFit(fullPassage, () => true, segments));
  assert.deepEqual(
    pages.flatMap((page) => page.readerMarkers.map((marker) => marker.label)),
    ['9:23–28', '10:1–6', '10:7–12', '10:13–18']
  );
});

test('does not render a leading chapter number as the first verse number', () => {
  const { normalizeBibleLeadingReferenceLine } = loadFunctions(
    mainSource,
    ['normalizeBibleLeadingReferenceLine']
  );
  const ref = { book: '約翰福音', startCh: 4, startV: 1, endCh: 4, endV: 2 };
  assert.equal(normalizeBibleLeadingReferenceLine('4 1 第一節內容', ref, true), '1 第一節內容');
  assert.equal(normalizeBibleLeadingReferenceLine('4 第一節內容', ref, true), '1 第一節內容');
  assert.equal(normalizeBibleLeadingReferenceLine('4 1 第一節內容', ref, false), '4 1 第一節內容');

  const { parseScriptureVerses } = loadFunctions(
    rendererSource,
    ['parseScriptureVerses'],
    { window: { BIBLE: [{ n: '約翰福音', v: [51, 25, 36, 54] }] } }
  );
  const verses = plain(parseScriptureVerses('4 1 第一節內容\n2 第二節內容', ref));
  assert.deepEqual(verses.map(({ chapter, number, text }) => [chapter, number, text]), [
    [4, 1, '第一節內容'],
    [4, 2, '第二節內容']
  ]);
  const chapterNumberOnly = plain(parseScriptureVerses('4 第一節內容\n2 第二節內容', ref));
  assert.deepEqual(chapterNumberOnly.map(({ chapter, number, text }) => [chapter, number, text]), [
    [4, 1, '第一節內容'],
    [4, 2, '第二節內容']
  ]);
});

test('fills each Scripture page to measured capacity before starting the next', () => {
  const measuredCapacity = 9;
  const pageFits = (verses) => verses.length <= measuredCapacity;
  const { buildScripturePagesByFit } = loadScripturePaginationFunctions(pageFits);
  const verseCounts = [6, 7, 8, 9, 10, 14, 19, 25];

  for (const verseCount of verseCounts) {
    const input = scriptureFixture(verseCount);
    const pages = plain(buildScripturePagesByFit(input));
    const distribution = pages.map((page) => new Set(page.verses.map((verse) => verse.key)).size);
    assert.equal(pages.length, Math.ceil(verseCount / measuredCapacity), `${verseCount} verses used extra pages`);
    assert.ok(distribution.every((count) => count <= measuredCapacity), `${verseCount} verses exceeds measured capacity`);
    assert.ok(
      distribution.slice(0, -1).every((count) => count === measuredCapacity),
      `${verseCount} verses left avoidable space before the final page: ${distribution.join(', ')}`
    );
    assert.deepEqual(
      pages.flatMap((page) => page.verses.map((verse) => verse.key)),
      input.map((verse) => verse.key),
      `${verseCount} verses changed order or content membership`
    );
  }
});

test('obeys measured scripture capacity even on a small viewport', () => {
  const pageFits = (verses) => verses.length <= 3;
  const { buildScripturePagesByFit } = loadScripturePaginationFunctions(pageFits);
  const input = scriptureFixture(8);
  const pages = plain(buildScripturePagesByFit(input));

  assert.deepEqual(pages.map((page) => page.verses.length), [3, 3, 2]);
  assert.ok(pages.every((page) => page.verses.length <= 3));
  assert.deepEqual(
    pages.flatMap((page) => page.verses.map((verse) => verse.key)),
    input.map((verse) => verse.key)
  );
});

test('keeps reader assignments visible without forcing extra reader-boundary pages', () => {
  const pageFits = (verses) => verses.length <= 5;
  const { buildScripturePagesByFit } = loadScripturePaginationFunctions(pageFits);
  const input = scriptureFixture(22);
  const segments = scriptureSegments(
    { book: '測試書', startCh: 1, startV: 1, endCh: 1, endV: 22 },
    [{ n: '測試書', v: [22] }]
  );
  const pages = plain(buildScripturePagesByFit(input, pageFits, segments));

  assert.deepEqual(segments.map((segment) => segment.label), ['1–5 節', '6–10 節', '11–16 節', '17–22 節']);
  assert.deepEqual(pages.map((page) => page.verses.map((verse) => verse.number)), [
    [1, 2, 3, 4, 5],
    [6, 7, 8, 9, 10],
    [11, 12, 13, 14, 15],
    [16, 17, 18, 19, 20],
    [21, 22]
  ]);
  assert.deepEqual(pages[2].readerMarkers.map((marker) => marker.label), ['11–16 節']);
  assert.deepEqual(pages[3].readerMarkers.map((marker) => marker.label), [
    '11–16 節（續）',
    '17–22 節'
  ]);
  assert.deepEqual(pages[4].readerMarkers.map((marker) => marker.label), ['17–22 節（續）']);
  assert.equal(pages[3].verses[0].readerIndex, 3);
  assert.equal(pages[3].verses[1].readerIndex, 4);
  assert.equal(pages.length, 5, 'reader boundaries must not create extra visual pages');
  assert.ok(pages.every((page) => new Set(page.verses.map((verse) => verse.key)).size <= 5));
});

test('uses full chapter references when a reader segment itself crosses chapters', () => {
  const pageFits = (verses) => verses.length <= 2;
  const { buildScripturePagesByFit } = loadScripturePaginationFunctions(pageFits);
  const input = [
    ...scriptureFixture(2).map((verse, index) => ({ ...verse, chapter: 1, number: 30 + index, key: `1:${30 + index}:${index}` })),
    ...scriptureFixture(5).map((verse, index) => ({ ...verse, chapter: 2, number: index + 1, key: `2:${index + 1}:${index + 2}` }))
  ];
  const segments = scriptureSegments(
    { book: '測試書', startCh: 1, startV: 30, endCh: 2, endV: 5 },
    [{ n: '測試書', v: [31, 25] }]
  );
  const pages = plain(buildScripturePagesByFit(input, pageFits, segments));

  assert.deepEqual(segments.map((segment) => segment.label), ['1:30–2:1', '2:2–5']);
  assert.deepEqual(pages[0].readerMarkers.map((marker) => marker.label), ['1:30–2:1']);
  assert.deepEqual(pages[1].readerMarkers.map((marker) => marker.label), [
    '1:30–2:1（續）',
    '2:2–5'
  ]);
});

test('marks an oversized verse as continuing within the same reader segment', () => {
  const fits = (verses) => verses.length === 1 && Array.from(verses[0].text).length <= 4;
  const functions = loadFunctions(
    rendererSource,
    [
      'scriptureSentenceTokens',
      'largestFittingVersePrefix',
      'splitOversizedScriptureVerse',
      'buildScripturePagesByFit'
    ],
    { scripturePageFits: fits }
  );
  const verse = {
    chapter: 1,
    number: 1,
    text: '甲乙丙丁戊己庚辛',
    continuation: false,
    startsChapter: true,
    key: '1:1:0'
  };
  const segments = [{
    label: '1–1 節',
    start: { chapter: 1, verse: 1 },
    end: { chapter: 1, verse: 1 },
    count: 1
  }];
  const pages = plain(functions.buildScripturePagesByFit([verse], fits, segments));

  assert.ok(pages.length > 1);
  assert.deepEqual(pages[0].readerMarkers.map((marker) => marker.label), ['1–1 節']);
  assert.deepEqual(pages[1].readerMarkers.map((marker) => marker.label), ['1–1 節（續）']);
  assert.equal(pages.flatMap((page) => page.verses).map((part) => part.text).join(''), verse.text);
});

test('scales the fixed reading canvas without changing its logical dimensions', () => {
  const properties = new Map();
  const rootProperties = new Map();
  const screen = { style: { setProperty: (name, value) => properties.set(name, value) } };
  const { updateFlowDisplayScale } = loadFunctions(
    rendererSource,
    ['updateFlowDisplayScale'],
    {
      $: (id) => id === 'flowScreen' ? screen : null,
      document: { documentElement: { style: { setProperty: (name, value) => rootProperties.set(name, value) } } },
      window: { innerWidth: 608, innerHeight: 1080 },
      COVER_LAYOUT_WIDTH: 1280,
      COVER_LAYOUT_HEIGHT: 720,
      FLOW_LAYOUT_WIDTH: 405,
      FLOW_LAYOUT_HEIGHT: 720,
      FLOW_MIN_CONTROL_SIZE: 44,
      FLOW_MIN_ICON_SIZE: 19,
      MAIN_TOOLBAR_SCALE_MIN: 0.5,
      MAIN_TOOLBAR_SCALE_MAX: 1.25
    }
  );

  assert.equal(updateFlowDisplayScale(), 1.5);
  assert.equal(rootProperties.get('--toolbar-display-scale'), '0.500000');
  assert.equal(rootProperties.get('--settings-panel-scale'), (608 * .96 / 1060).toFixed(6));
  assert.equal(properties.get('--flow-display-scale'), '1.500000');
  assert.equal(properties.get('--flow-control-min-size'), '29.333px');
  assert.equal(properties.get('--flow-icon-min-size'), '12.667px');
});

test('splits an oversized scripture verse without losing text or chapter context', () => {
  const maxCharacters = 8;
  const scripturePageFits = (verses) => (
    verses.length === 1 && Array.from(verses[0].text).length <= maxCharacters
  );
  const { splitOversizedScriptureVerse } = loadFunctions(
    rendererSource,
    ['scriptureSentenceTokens', 'largestFittingVersePrefix', 'splitOversizedScriptureVerse'],
    { scripturePageFits }
  );
  const original = {
    chapter: 2,
    number: 1,
    text: '起初神創造天地。地是空虛混沌。淵面黑暗。',
    continuation: false,
    startsChapter: true,
    key: '2:1:0'
  };
  const parts = plain(splitOversizedScriptureVerse(original));

  assert.ok(parts.length > 1);
  assert.equal(parts.map((part) => part.text).join(''), original.text);
  assert.deepEqual(parts.map((part) => part.chapter), parts.map(() => original.chapter));
  assert.deepEqual(parts.map((part) => part.number), parts.map(() => original.number));
  assert.deepEqual(parts.map((part) => part.key), parts.map(() => original.key));
  assert.equal(parts[0].continuation, false);
  assert.ok(parts.slice(1).every((part) => part.continuation));
  assert.equal(parts[0].startsChapter, true);
  assert.ok(parts.slice(1).every((part) => !part.startsChapter));
  assert.ok(parts.every((part) => part.text && Array.from(part.text).length <= maxCharacters));

  const shortVerse = { ...original, text: '短經文。' };
  assert.deepEqual(plain(splitOversizedScriptureVerse(shortVerse)), [shortVerse]);
});

test('uses code points when splitting an unpunctuated oversized verse', () => {
  const maxCharacters = 3;
  const scripturePageFits = (verses) => (
    verses.length === 1 && Array.from(verses[0].text).length <= maxCharacters
  );
  const { splitOversizedScriptureVerse } = loadFunctions(
    rendererSource,
    ['scriptureSentenceTokens', 'largestFittingVersePrefix', 'splitOversizedScriptureVerse'],
    { scripturePageFits }
  );
  const original = {
    chapter: 1,
    number: 1,
    text: '甲乙😀丙丁戊己庚辛壬癸',
    continuation: false,
    startsChapter: true,
    key: '1:1:0'
  };
  const parts = plain(splitOversizedScriptureVerse(original));

  assert.equal(parts.map((part) => part.text).join(''), original.text);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => Array.from(part.text).length <= maxCharacters));
  assert.ok(parts.slice(1).every((part) => part.continuation));
});

test('builds one structured Utmost page with distinct heading, verse and body paragraphs', () => {
  const { createUtmostPage } = loadFunctions(
    rendererSource,
    ['splitUtmostVerseCitation', 'createUtmostPage'],
    { systemDateChinese: () => '7月19日' }
  );
  const maliciousText = '<img src=x onerror=alert(1)>';
  const page = plain(createUtmostPage({
    date: '7月19日',
    title: `信心的操練 ${maliciousText}`,
    verse: '你們要休息，要知道我是神。',
    body: '第一段正文。\n\n第二段正文。\n第三段正文。'
  }));

  assert.deepEqual(page, {
    type: 'utmost',
    date: '7月19日',
    title: `信心的操練 ${maliciousText}`,
    verse: {
      text: '你們要休息，要知道我是神。',
      quote: '你們要休息，要知道我是神。',
      citation: ''
    },
    paragraphs: ['第一段正文。', '第二段正文。', '第三段正文。']
  });
  assert.equal(Array.isArray(page), false, 'Utmost must be represented by one page object');
  assert.equal(page.paragraphs.join(''), '第一段正文。第二段正文。第三段正文。');

  const emptyBody = plain(createUtmostPage({ date: '7月19日', title: '', verse: '', body: '' }));
  assert.equal(emptyBody.type, 'utmost');
  assert.equal(emptyBody.title, '竭誠獻上');
  assert.deepEqual(emptyBody.paragraphs, ['今天暫時沒有正文內容。']);
});

test('keeps the complete Utmost citation together after the final dash', () => {
  const { splitUtmostVerseCitation } = loadFunctions(rendererSource, ['splitUtmostVerseCitation']);
  const cases = [
    ['你們要心裡不要憂愁。—約翰福音', '你們要心裡不要憂愁。', '—約翰福音'],
    ['他說—不要怕—路加福音八章五十節', '他說—不要怕', '—路加福音八章五十節'],
    ['平安留給你們。–約翰福音十四章', '平安留給你們。', '–約翰福音十四章'],
    ['你們要喜樂。 - Philippians 4:4', '你們要喜樂。', '- Philippians 4:4'],
    ['約翰福音 3-16', '約翰福音 3-16', '']
  ];
  for (const [value, quote, citation] of cases) {
    assert.deepEqual(plain(splitUtmostVerseCitation(value)), { text: value, quote, citation });
  }
});

test('uses arrow keys for reading while optionally blocking Scripture-to-worship back navigation', () => {
  const calls = [];
  const cfg = { preventLeftArrowWorship: true };
  let settingsOpen = false;
  const elements = {
    flowScreen: { classList: { contains: (name) => name === 'hidden' ? false : false } },
    settingsPanel: { classList: { contains: (name) => name === 'hidden' ? !settingsOpen : false } }
  };
  const { handleFlowArrowNavigation } = loadFunctions(
    rendererSource,
    ['isEditableFlowNavigationTarget', 'handleFlowArrowNavigation'],
    {
      $: (id) => elements[id],
      cfg,
      flowStep: 'scripture',
      flowPageIndex: 0,
      worshipActive: false,
      flowTransitioning: false,
      flowLoading: false,
      nextFlowPageOrStep: (source) => calls.push(['next', source]),
      prevFlowPageOrStep: (source) => calls.push(['prev', source])
    }
  );
  const target = { tagName: 'DIV', isContentEditable: false, closest: () => null };
  const arrowEvent = (key, overrides = {}) => {
    let prevented = false;
    const event = {
      key,
      repeat: false,
      isComposing: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      target,
      preventDefault: () => { prevented = true; },
      ...overrides
    };
    return { event, prevented: () => prevented };
  };

  const right = arrowEvent('ArrowRight');
  assert.equal(handleFlowArrowNavigation(right.event), true);
  assert.equal(right.prevented(), true);
  const left = arrowEvent('ArrowLeft');
  assert.equal(handleFlowArrowNavigation(left.event), true);
  assert.equal(left.prevented(), true);
  assert.deepEqual(calls, [['next', 'keyboard']], 'left arrow should be consumed on the first Scripture page');

  cfg.preventLeftArrowWorship = false;
  const unlockedLeft = arrowEvent('ArrowLeft');
  assert.equal(handleFlowArrowNavigation(unlockedLeft.event), true);
  assert.equal(unlockedLeft.prevented(), true);
  assert.deepEqual(calls, [['next', 'keyboard'], ['prev', 'keyboard']], 'disabling the safeguard should restore keyboard back navigation');

  for (const blocked of [
    arrowEvent('ArrowRight', { repeat: true }),
    arrowEvent('ArrowRight', { metaKey: true }),
    arrowEvent('ArrowLeft', { target: { tagName: 'INPUT', closest: () => null } }),
    arrowEvent('ArrowLeft', { target: { tagName: 'DIV', isContentEditable: true, closest: () => null } })
  ]) {
    assert.equal(handleFlowArrowNavigation(blocked.event), false);
    assert.equal(blocked.prevented(), false);
  }
  settingsOpen = true;
  const inSettings = arrowEvent('ArrowRight');
  assert.equal(handleFlowArrowNavigation(inSettings.event), false);
  assert.equal(inSettings.prevented(), false);
  assert.deepEqual(calls, [['next', 'keyboard'], ['prev', 'keyboard']]);

  settingsOpen = false;
  const laterCalls = [];
  const laterNavigation = loadFunctions(
    rendererSource,
    ['isEditableFlowNavigationTarget', 'handleFlowArrowNavigation'],
    {
      $: (id) => elements[id],
      cfg: { preventLeftArrowWorship: true },
      flowStep: 'scripture',
      flowPageIndex: 1,
      worshipActive: false,
      flowTransitioning: false,
      flowLoading: false,
      nextFlowPageOrStep: (source) => laterCalls.push(['next', source]),
      prevFlowPageOrStep: (source) => laterCalls.push(['prev', source])
    }
  );
  const laterLeft = arrowEvent('ArrowLeft');
  assert.equal(laterNavigation.handleFlowArrowNavigation(laterLeft.event), true);
  assert.equal(laterLeft.prevented(), true);
  assert.deepEqual(laterCalls, [['prev', 'keyboard']], 'left arrow must still move between Scripture pages without showing footer controls');
  const utmostCalls = [];
  const utmostNavigation = loadFunctions(
    rendererSource,
    ['isEditableFlowNavigationTarget', 'handleFlowArrowNavigation'],
    {
      $: (id) => elements[id],
      cfg: { preventLeftArrowWorship: true },
      flowStep: 'utmost',
      flowPageIndex: 0,
      worshipActive: false,
      flowTransitioning: false,
      flowLoading: false,
      nextFlowPageOrStep: (source) => utmostCalls.push(['next', source]),
      prevFlowPageOrStep: (source) => utmostCalls.push(['prev', source])
    }
  );
  const utmostRight = arrowEvent('ArrowRight');
  assert.equal(utmostNavigation.handleFlowArrowNavigation(utmostRight.event), true);
  assert.equal(utmostRight.prevented(), true);
  const utmostLeft = arrowEvent('ArrowLeft');
  assert.equal(utmostNavigation.handleFlowArrowNavigation(utmostLeft.event), true);
  assert.equal(utmostLeft.prevented(), true);
  assert.deepEqual(utmostCalls, [['next', 'right'], ['prev', 'keyboard']]);
});

test('uses right arrow as a global flow shortcut on cover and worship', () => {
  const target = { tagName: 'DIV', isContentEditable: false, closest: () => null };
  const arrowEvent = (overrides = {}) => {
    let prevented = false;
    const event = {
      key: 'ArrowRight',
      repeat: false,
      isComposing: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      target,
      preventDefault: () => { prevented = true; },
      ...overrides
    };
    return { event, prevented: () => prevented };
  };
  const elements = {
    flowScreen: { classList: { contains: (name) => name === 'hidden' } },
    settingsPanel: { classList: { contains: (name) => name === 'hidden' } }
  };
  const coverCalls = [];
  const coverNavigation = loadFunctions(
    rendererSource,
    ['isEditableFlowNavigationTarget', 'handleFlowArrowNavigation'],
    {
      $: (id) => elements[id],
      flowStep: 'cover',
      worshipActive: false,
      flowTransitioning: false,
      flowLoading: false,
      nextFlowStep: () => coverCalls.push('worship')
    }
  );
  const coverRight = arrowEvent();
  assert.equal(coverNavigation.handleFlowArrowNavigation(coverRight.event), true);
  assert.equal(coverRight.prevented(), true);
  assert.deepEqual(coverCalls, ['worship']);

  const worshipCalls = [];
  const worshipNavigation = loadFunctions(
    rendererSource,
    ['isEditableFlowNavigationTarget', 'handleFlowArrowNavigation'],
    {
      $: (id) => elements[id],
      flowStep: 'worship',
      worshipActive: true,
      flowTransitioning: false,
      flowLoading: false,
      backToCover: (options) => worshipCalls.push(plain(options))
    }
  );
  const seekRight = arrowEvent({ target: { id: 'wSeek', tagName: 'INPUT', closest: () => null } });
  assert.equal(worshipNavigation.handleFlowArrowNavigation(seekRight.event), false);
  assert.equal(seekRight.prevented(), false);
  assert.deepEqual(worshipCalls, []);
  const worshipRight = arrowEvent();
  assert.equal(worshipNavigation.handleFlowArrowNavigation(worshipRight.event), true);
  assert.equal(worshipRight.prevented(), true);
  assert.deepEqual(worshipCalls, [{ nextAfterWorship: true }]);
});

test('does not reveal Utmost footer when keyboard advances from the final Scripture page', () => {
  const calls = [];
  const elements = {
    flowScreen: { classList: { contains: (name) => name === 'hidden' ? false : false } }
  };
  const { nextFlowPageOrStep } = loadFunctions(
    rendererSource,
    ['nextFlowPageOrStep'],
    {
      $: (id) => elements[id],
      flowTransitioning: false,
      flowStep: 'scripture',
      flowPageIndex: 1,
      flowPages: [{ type: 'scripture' }, { type: 'scripture' }],
      FLOW_ORDER: ['cover', 'worship', 'scripture', 'utmost'],
      requestFlowReturnToCover: (source) => calls.push(['return', source]),
      nextFlowStep: (source) => calls.push(['next-step', source]),
      renderFlowPage: (options) => calls.push(['render', plain(options)])
    }
  );

  nextFlowPageOrStep('keyboard');
  assert.deepEqual(calls, [['next-step', 'keyboard']]);
});

test('space toggles worship playback even when the seek bar keeps focus', () => {
  let toggles = 0;
  let paused = false;
  let prevented = false;
  const video = {
    get paused() { return paused; },
    pause() { paused = true; }
  };
  const elements = {
    settingsPanel: { classList: { contains: (name) => name === 'hidden' } },
    worshipVideo: video,
    worshipLoading: { textContent: '', classList: { remove() {} } }
  };
  const { handleSpacePlaybackToggle } = loadFunctions(
    rendererSource,
    ['isWorshipSeekTarget', 'handleSpacePlaybackToggle'],
    {
      $: (id) => elements[id],
      flowStep: 'worship',
      worshipActive: true,
      setWorshipPlaybackDesired: () => {},
      toggleWorshipPlayback: () => { toggles++; },
      toggleMusicPlayPause: () => assert.fail('worship space should not toggle cover music'),
      toast: () => {}
    }
  );
  const event = {
    code: 'Space',
    target: { id: 'wSeek', tagName: 'INPUT', closest: (selector) => selector === '#wSeek' ? event.target : null },
    preventDefault: () => { prevented = true; }
  };

  assert.equal(handleSpacePlaybackToggle(event), true);
  assert.equal(prevented, true);
  assert.equal(toggles, 1);
  handleSpacePlaybackToggle({ ...event, repeat: true });
  assert.equal(toggles, 1, 'holding Space must not toggle playback repeatedly');
});

test('treats one inertial wheel gesture as at most one reading-page action', () => {
  let settingsOpen = false;
  let nextTimerId = 1;
  const timers = new Map();
  const calls = [];
  const elements = {
    flowScreen: { classList: { contains: (name) => name === 'hidden' ? false : false } },
    settingsPanel: { classList: { contains: (name) => name === 'hidden' ? !settingsOpen : false } }
  };
  const functions = loadFunctions(
    rendererSource,
    [
      'isEditableFlowNavigationTarget',
      'resetFlowWheelGesture',
      'normalizedFlowWheelDelta',
      'handleFlowWheelNavigation'
    ],
    {
      $: (id) => elements[id],
      window: { innerHeight: 720 },
      setTimeout: (run, milliseconds) => {
        const id = nextTimerId++;
        timers.set(id, { run, milliseconds });
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
      flowStep: 'scripture',
      worshipActive: false,
      flowTransitioning: false,
      flowLoading: false,
      flowWheelDelta: 0,
      flowWheelGestureLocked: false,
      flowWheelResetTimer: null,
      FLOW_WHEEL_THRESHOLD: 36,
      FLOW_WHEEL_IDLE_MS: 300,
      nextFlowPageOrStep: (source) => calls.push(['next', source]),
      prevFlowPageOrStep: () => calls.push(['prev'])
    }
  );
  const wheelEvent = (deltaY, overrides = {}) => {
    let prevented = false;
    const event = {
      deltaY,
      deltaX: 0,
      deltaMode: 0,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      target: { tagName: 'DIV', isContentEditable: false, closest: () => null },
      preventDefault: () => { prevented = true; },
      ...overrides
    };
    return { event, prevented: () => prevented };
  };
  const runIdleTimer = () => {
    assert.equal(timers.size, 1, 'wheel gesture should have one debounced idle timer');
    const [id, timer] = timers.entries().next().value;
    timers.delete(id);
    assert.equal(timer.milliseconds, 300);
    timer.run();
  };

  for (const delta of [10, 11, 16]) {
    const wheel = wheelEvent(delta);
    assert.equal(functions.handleFlowWheelNavigation(wheel.event), true);
    assert.equal(wheel.prevented(), true);
  }
  assert.deepEqual(calls, [['next', 'wheel']]);

  for (const inertialTail of [80, 30, 8, 2]) {
    functions.handleFlowWheelNavigation(wheelEvent(inertialTail).event);
  }
  assert.deepEqual(calls, [['next', 'wheel']], 'inertial tail flipped more than one page');
  runIdleTimer();

  const lineModeWheel = wheelEvent(-3, { deltaMode: 1 });
  assert.equal(functions.handleFlowWheelNavigation(lineModeWheel.event), true);
  assert.deepEqual(calls, [['next', 'wheel'], ['prev']]);
  runIdleTimer();

  settingsOpen = true;
  const settingsWheel = wheelEvent(100);
  assert.equal(functions.handleFlowWheelNavigation(settingsWheel.event), false);
  assert.equal(settingsWheel.prevented(), false, 'settings scrolling must retain its native behavior');
  settingsOpen = false;
  const inputWheel = wheelEvent(100, { target: { tagName: 'TEXTAREA', closest: () => null } });
  assert.equal(functions.handleFlowWheelNavigation(inputWheel.event), false);
  assert.equal(inputWheel.prevented(), false);
});

test('ignores repeated Escape keydown events during reading completion confirmation', () => {
  let returnRequests = 0;
  const elements = {
    settingsPanel: { classList: { contains: (name) => name === 'hidden' } },
    flowScreen: { classList: { contains: (name) => name === 'hidden' ? false : false } }
  };
  const { handleEscapeNavigation } = loadFunctions(rendererSource, ['handleEscapeNavigation'], {
    $: (id) => elements[id],
    flowStep: 'utmost',
    worshipActive: false,
    closeSettings: () => assert.fail('hidden settings panel was closed'),
    requestFlowReturnToCover: (source) => {
      assert.equal(source, 'escape');
      returnRequests++;
    }
  });
  const escapeEvent = (overrides = {}) => {
    let prevented = false;
    const event = {
      key: 'Escape',
      repeat: false,
      isComposing: false,
      preventDefault: () => { prevented = true; },
      ...overrides
    };
    return { event, prevented: () => prevented };
  };

  const first = escapeEvent();
  assert.equal(handleEscapeNavigation(first.event), true);
  assert.equal(first.prevented(), true);
  assert.equal(returnRequests, 1);

  for (const ignored of [escapeEvent({ repeat: true }), escapeEvent({ isComposing: true })]) {
    assert.equal(handleEscapeNavigation(ignored.event), false);
    assert.equal(ignored.prevented(), false);
  }
  assert.equal(returnRequests, 1, 'one held Escape key armed and completed the flow');
});

test('reports the current reading page and progress percentage', () => {
  const cases = [
    { index: 0, total: 3, text: '1 / 3', percentage: 100 / 3, section: '經文' },
    { index: 1, total: 3, text: '2 / 3', percentage: 200 / 3, section: '經文' },
    { index: 2, total: 3, text: '3 / 3', percentage: 100, section: '經文' },
    { index: 0, total: 1, text: '1 / 1', percentage: 100, section: '竭誠獻上', step: 'utmost' }
  ];

  for (const item of cases) {
    const properties = {};
    const attributes = {};
    const info = {
      textContent: '',
      style: { setProperty: (name, value) => { properties[name] = value; } },
      setAttribute: (name, value) => { attributes[name] = value; }
    };
    const { updateFlowPageProgress } = loadFunctions(rendererSource, ['updateFlowPageProgress'], {
      $: () => info,
      flowPages: Array.from({ length: item.total }, () => ({ type: item.step || 'scripture' })),
      flowPageIndex: item.index,
      flowStep: item.step || 'scripture'
    });

    updateFlowPageProgress();
    assert.equal(info.textContent, item.text);
    assert.ok(Math.abs(Number.parseFloat(properties['--flow-page-progress']) - item.percentage) < 0.001);
    assert.match(attributes['aria-label'], new RegExp(`${item.section}.*第 ${item.index + 1} 頁.*共 ${item.total} 頁`));
  }
});

function loadUtmostConfirmationHarness() {
  let now = 1000;
  let nextTimerId = 1;
  const timers = new Map();
  const calls = { returned: 0, quit: 0, revealed: 0, toasts: [], steps: [] };
  const elements = {
    flowScreen: { classList: { contains: (name) => name === 'hidden' ? false : false } },
    flowNextPage: { textContent: '閱讀完畢' }
  };
  const functions = loadFunctions(
    rendererSource,
    [
      'setFlowButtonLabel',
      'isUtmostFinalPage',
      'resetUtmostFinishConfirmation',
      'requestUtmostFinishConfirmation',
      'requestFlowReturnToCover',
      'prevFlowPageOrStep'
    ],
    {
      $: (id) => elements[id],
      Date: { now: () => now },
      setTimeout: (run, milliseconds) => {
        const id = nextTimerId++;
        timers.set(id, { run, milliseconds });
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
      flowStep: 'utmost',
      flowPages: [{ type: 'utmost' }],
      flowPageIndex: 0,
      flowTransitioning: false,
      utmostFinishConfirmUntil: 0,
      utmostFinishConfirmTimer: null,
      utmostFinishConfirmCount: 0,
      utmostFinishConfirmSource: '',
      window: { api: { quitApp: () => { calls.quit++; return Promise.resolve(); } } },
      UTMOST_FINISH_CONFIRM_MS: 3500,
      revealFlowFooter: () => { calls.revealed++; },
      scheduleFlowFooterHide: () => {},
      toast: (message, milliseconds) => calls.toasts.push([message, milliseconds]),
      returnToMainCover: () => { calls.returned++; },
      prevFlowStep: () => calls.steps.push('previous-step'),
      renderFlowPage: () => calls.steps.push('render'),
      goFlowStep: (step) => {
        calls.steps.push(step);
        return Promise.resolve(false);
      }
    }
  );
  return {
    ...functions,
    calls,
    elements,
    timers,
    advanceTime(milliseconds) { now += milliseconds; },
    runOnlyTimer() {
      assert.equal(timers.size, 1, 'expected one pending confirmation timer');
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      timer.run();
      return timer.milliseconds;
    }
  };
}

test('requires three deliberate right-arrow actions to quit without returning home', () => {
  const harness = loadUtmostConfirmationHarness();
  assert.equal(harness.requestFlowReturnToCover('right'), false);
  assert.equal(harness.calls.quit, 0);
  assert.equal(harness.elements.flowNextPage.textContent, '→ 再按 2 下');
  assert.equal(harness.requestFlowReturnToCover('right'), false);
  assert.equal(harness.calls.quit, 0);
  assert.equal(harness.elements.flowNextPage.textContent, '→ 再按 1 下');
  assert.equal(harness.requestFlowReturnToCover('right'), true);
  assert.equal(harness.calls.quit, 1);
  assert.equal(harness.calls.returned, 0);
  assert.equal(harness.timers.size, 0);
});

test('down arrows, buttons and wheel input cannot quit and reset right-arrow confirmation', () => {
  for (const source of ['keyboard', 'button', 'wheel', 'host']) {
    const harness = loadUtmostConfirmationHarness();
    harness.requestFlowReturnToCover('right');
    for (let i = 0; i < 3; i++) harness.requestFlowReturnToCover(source);
    assert.equal(harness.elements.flowNextPage.textContent, '閱讀完畢');
    assert.equal(harness.timers.size, 0);
    assert.equal(harness.calls.quit, 0);
    harness.requestFlowReturnToCover('right');
    assert.equal(harness.elements.flowNextPage.textContent, '→ 再按 2 下');
  }
});

test('does not let inertial wheel scrolling confirm or finish Utmost', () => {
  const harness = loadUtmostConfirmationHarness();
  harness.requestFlowReturnToCover('right');
  assert.equal(harness.requestFlowReturnToCover('wheel'), false);
  assert.equal(harness.calls.quit, 0);
  assert.equal(harness.timers.size, 0, 'wheel input must cancel the completion deadline');
  assert.match(harness.calls.toasts.at(-1)[0], /方向鍵/);
  assert.equal(harness.requestFlowReturnToCover('right'), false);
  assert.equal(harness.requestFlowReturnToCover('right'), false);
  assert.equal(harness.calls.quit, 0);
  assert.equal(harness.requestFlowReturnToCover('right'), true);
  assert.equal(harness.calls.quit, 1);
});

test('expires the Utmost confirmation after two actions and restores its label', () => {
  const harness = loadUtmostConfirmationHarness();
  harness.requestUtmostFinishConfirmation();
  harness.advanceTime(1000);
  harness.requestUtmostFinishConfirmation();
  harness.advanceTime(2500);
  assert.equal(harness.runOnlyTimer(), 2500);
  assert.equal(harness.elements.flowNextPage.textContent, '閱讀完畢');
  assert.equal(harness.requestUtmostFinishConfirmation(), false);
  assert.equal(harness.elements.flowNextPage.textContent, '→ 再按 2 下');
});

test('uses the first left action to cancel an armed Utmost completion', () => {
  const harness = loadUtmostConfirmationHarness();
  harness.requestUtmostFinishConfirmation();
  harness.prevFlowPageOrStep();
  assert.deepEqual(harness.calls.steps, []);
  assert.equal(harness.elements.flowNextPage.textContent, '閱讀完畢');
  harness.prevFlowPageOrStep();
  assert.deepEqual(harness.calls.steps, ['scripture']);
});

test('Escape or Home returns from the final Utmost page without quitting, even after two right arrows', () => {
  for (const source of ['escape', 'home']) {
    const harness = loadUtmostConfirmationHarness();
    harness.requestFlowReturnToCover('right');
    harness.requestFlowReturnToCover('right');
    assert.equal(harness.requestFlowReturnToCover(source), true);
    assert.equal(harness.calls.returned, 1);
    assert.equal(harness.calls.quit, 0);
    assert.equal(harness.timers.size, 0);
  }
});

test('publishes the actual worship playback range and paused position for the host countdown', () => {
  const published = [];
  const video = { currentTime: 50, duration: 300, paused: false, seeking: false, readyState: 4 };
  const { publishWorshipPlayback } = loadFunctions(rendererSource, ['publishWorshipPlayback'], {
    $: () => video, worshipActive: true, activeWorshipRange: { start: 20, end: 100 },
    window: { api: { publishWorshipPlayback: (value) => published.push(plain(value)) } }
  });
  publishWorshipPlayback();
  assert.deepEqual(published.at(-1), { active: true, position: 50, duration: 300, end: 100, paused: false, preview: false });
  video.currentTime = 75; video.paused = true;
  publishWorshipPlayback();
  assert.equal(published.at(-1).position, 75);
  assert.equal(published.at(-1).paused, true);
});

test('keeps the cover silent after Utmost while preserving manual music playback', () => {
  const audio = {
    paused: false,
    volume: 0.9,
    pauseCalls: 0,
    pause() { this.paused = true; this.pauseCalls++; }
  };
  const switchStates = [];
  let clearedFade = 0;
  let playRequests = 0;
  const elements = {
    bgAudio: audio,
    flowScreen: { classList: { contains: (name) => name === 'hidden' } }
  };
  const { resumeMusicOnCover, toggleMusic } = loadFunctions(
    rendererSource,
    ['stopNativeMusic', 'resumeMusicOnCover', 'isMainCover', 'toggleMusic'],
    {
      $: (id) => elements[id],
      cfg: { autoPlayMusic: true, musicUrl: 'file:///music.mp3', musicVolume: 0.42 },
      flowReachedUtmost: true,
      flowStep: 'cover',
      flowTransitioning: false,
      worshipActive: false,
      musicResumeOnCover: true,
      musicDesired: true,
      musicPlaying: true,
      musicRequestToken: 7,
      musicFadeTimer: 99,
      nativeMusicLoaded: false,
      USE_NATIVE_MAC_AUDIO: false,
      clearInterval: () => { clearedFade++; },
      setMusicSwitchState: (on) => switchStates.push(on),
      sendNativeAudio: () => {},
      resolveAndPlayMusic: () => { playRequests++; },
      fadeOutMusic: () => assert.fail('manual playback was mistaken for a fade-out')
    }
  );

  resumeMusicOnCover();
  assert.equal(audio.pauseCalls, 1);
  assert.equal(audio.volume, 0.42);
  assert.equal(clearedFade, 1);
  assert.equal(playRequests, 0, 'auto-play must not override the post-Utmost silence');
  assert.deepEqual(switchStates, [false]);

  toggleMusic();
  assert.equal(playRequests, 1, 'the user must still be able to start music manually');
  assert.deepEqual(switchStates, [false, true]);
});

test('blocks manual music controls until the cover window transition is settled', () => {
  const elements = {
    flowScreen: { classList: { contains: (name) => name === 'hidden' } }
  };
  let playRequests = 0;
  const musicGlobals = (flowTransitioning) => ({
    $: (id) => elements[id],
    cfg: { musicUrl: 'file:///music.mp3' },
    flowTransitioning,
    flowStep: 'cover',
    worshipActive: false,
    musicResumeOnCover: false,
    musicDesired: false,
    musicPlaying: false,
    musicRequestToken: 0,
    musicFadeTimer: null,
    setMusicSwitchState: () => {},
    resolveAndPlayMusic: () => { playRequests++; },
    fadeOutMusic: () => assert.fail('inactive music should not fade')
  });
  const transitioning = loadFunctions(
    rendererSource,
    ['isMainCover', 'toggleMusic'],
    musicGlobals(true)
  );
  const settled = loadFunctions(
    rendererSource,
    ['isMainCover', 'toggleMusic'],
    musicGlobals(false)
  );

  transitioning.toggleMusic();
  assert.equal(playRequests, 0);
  settled.toggleMusic();
  assert.equal(playRequests, 1);
});

test('updates paused native music volume without touching the renderer audio element', () => {
  const nativeCommands = [];
  let domAudioLookups = 0;
  let savedVolume;
  const { onSettingsChanged } = loadFunctions(rendererSource, ['onSettingsChanged', 'saveSettings'], {
    $: (id) => {
      if (['settingsSaveHint','retrySave'].includes(id)) return { classList: { contains() { return false; } } };
      if (id === 'bgAudio') domAudioLookups++;
      return id === 'manualDateFields' ? { hidden: false } : null;
    },
    cfg: { musicVolume: 0.28 },
    USE_NATIVE_MAC_AUDIO: true,
    nativeMusicLoaded: true,
    musicPlaying: false,
    collectSettings: () => {},
    applyCover: () => {},
    sendNativeAudio: (channel, action, options) => nativeCommands.push({ channel, action, options }),
    window: { api: { setConfig: async (cfg) => { savedVolume = cfg.musicVolume; } } }
  });

  onSettingsChanged();
  assert.equal(savedVolume, 0.28, 'hand edits to the main process before the window can close');
  assert.equal(domAudioLookups, 0);
  assert.deepEqual(plain(nativeCommands), [{ channel: 'music', action: 'volume', options: { volume: 0.28 } }]);
});

test('keeps macOS background music out of the renderer audio element', async () => {
  let sourceAssignments = 0;
  const nativeCommands = [];
  const audio = {
    _src: '',
    volume: 1,
    pauseCalls: 0,
    playCalls: 0,
    get src() { return this._src; },
    set src(value) { this._src = value; sourceAssignments++; },
    pause() { this.pauseCalls++; },
    play() { this.playCalls++; return Promise.resolve(); }
  };
  const elements = {
    flowScreen: { classList: { contains: (name) => name === 'hidden' } },
    bgAudio: audio
  };
  const { resolveAndPlayMusic } = loadFunctions(
    rendererSource,
    ['isMainCover', 'normalizeMediaUrl', 'resolveAndPlayMusic'],
    {
      $: (id) => elements[id],
      window: {
        location: { href: 'file:///Applications/Lingxiu.app/Contents/Resources/app/index.html' },
        api: {
          mediaStatus: async () => ({ cached: true }),
          ensureMedia: async () => ({ ok: true, path: 'file:///tmp/music.m4a' })
        }
      },
      cfg: { musicUrl: 'https://youtu.be/music', musicVolume: 0.37 },
      flowStep: 'cover',
      worshipActive: false,
      musicDesired: false,
      musicPlaying: false,
      musicFadeTimer: null,
      musicRequestToken: 0,
      nativeMusicLoaded: false,
      USE_NATIVE_MAC_AUDIO: true,
      nativeAudioCommand: async (channel, action, options) => {
        nativeCommands.push({ channel, action, options });
        return { ok: true };
      },
      stopNativeMusic: () => {},
      setMusicSwitchState: () => {},
      showBadge: () => {},
      hideBadge: () => {},
      toast: () => {},
      openSettings: () => {}
    }
  );

  await resolveAndPlayMusic();
  assert.equal(sourceAssignments, 0, 'macOS must never assign bgAudio.src');
  assert.equal(audio.src, '');
  assert.equal(audio.playCalls, 0, 'macOS must never play through HTMLAudioElement');
  assert.equal(audio.pauseCalls, 0, 'macOS must not touch a source-less HTMLAudioElement');
  assert.equal(nativeCommands.length, 1);
  assert.equal(nativeCommands[0].channel, 'music');
  assert.equal(nativeCommands[0].action, 'load');
  assert.equal(nativeCommands[0].options.source, 'file:///tmp/music.m4a');
});

for (const native of [true, false]) {
  test(`${native ? 'macOS' : 'Windows'} keeps newer cover music playing and cancels pending starts when stopped`, async () => {
    const cfg = { musicUrl: '', musicVolume: 0.5 };
    const pending = [];
    const errors = [];
    let audible = '';
    let switchedOn = false;
    function startPlayback(source) {
      audible = source;
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    }
    const audio = { src: '', play() { return startPlayback(this.src); }, pause() { audible = ''; } };
    const controls = loadFunctions(rendererSource,
      ['resolveAndPlayMusic', 'stopMusicImmediately', 'toggleMusic', 'pauseMusicForFlow'], {
        cfg, USE_NATIVE_MAC_AUDIO: native, flowTransitioning: false, musicResumeOnCover: false,
        musicRequestToken: 0, musicDesired: false, musicPlaying: false, musicFadeTimer: null, nativeMusicLoaded: false,
        $: () => audio, isMainCover: () => true, normalizeMediaUrl: (path) => path,
        window: { api: { mediaStatus: async () => ({ cached: true }), ensureMedia: async (path) => ({ ok: true, path }) } },
        nativeAudioCommand: (_channel, _action, options) => startPlayback(options.source),
        stopNativeMusic: () => { audible = ''; }, setMusicSwitchState: (on) => { switchedOn = on; },
        toast: (message) => errors.push(message)
      });
    function play(source) {
      cfg.musicUrl = source;
      return controls.resolveAndPlayMusic();
    }
    const first = play('A');
    await new Promise(setImmediate);
    const second = play('B');
    await new Promise(setImmediate);
    pending.shift().resolve({ ok: true });
    await first;
    assert.equal(audible, 'B', 'an older success cannot stop a newer song');
    const third = play('C');
    await new Promise(setImmediate);
    pending.shift().reject(new Error('superseded'));
    await second;
    assert.equal(audible, 'C', 'an older failure cannot stop a newer song');
    controls.toggleMusic();
    assert.equal(audible, '', 'OFF takes effect without waiting for the player');
    pending.shift().resolve({ ok: true });
    await third;
    assert.equal(switchedOn, false);

    const leaving = play('D');
    await new Promise(setImmediate);
    controls.pauseMusicForFlow();
    pending.shift().resolve({ ok: true });
    await leaving;
    assert.equal(audible, '', 'music cannot start after leaving the cover');
    assert.equal(switchedOn, false);
    const current = play('E');
    await new Promise(setImmediate);
    pending.shift().resolve({ ok: true });
    await current;
    assert.equal(audible, 'E');
    assert.equal(switchedOn, true);
    assert.deepEqual(errors, []);
  });
}

test('stops and releases native music when the macOS fade completes', () => {
  let tick = null;
  let now = 0;
  const nativeActions = [];
  const audio = {
    volume: 1,
    pauseCalls: 0,
    pause() { this.pauseCalls++; }
  };
  const { fadeOutMusic } = loadFunctions(
    rendererSource,
    ['stopNativeMusic', 'fadeOutMusic'],
    {
      Date: { now: () => now },
      $: () => audio,
      cfg: { musicVolume: 0.6 },
      USE_NATIVE_MAC_AUDIO: true,
      musicDesired: true,
      musicPlaying: true,
      musicRequestToken: 0,
      musicFadeTimer: null,
      nativeMusicLoaded: true,
      setInterval: (callback) => { tick = callback; return 77; },
      clearInterval: () => {},
      sendNativeAudio: (_channel, action) => nativeActions.push(action),
      setMusicSwitchState: () => {}
    }
  );

  fadeOutMusic();
  now = 999; tick();
  assert.equal(nativeActions.includes('stop'), false);
  now = 1000; tick();
  assert.equal(nativeActions.at(-1), 'stop');
  assert.equal(nativeActions.includes('pause'), false, 'fade completion must release rather than pause the native output queue');
  assert.equal(audio.pauseCalls, 0);
});

test('keeps the Windows DOM audio source reusable after a fade', () => {
  let tick = null;
  let now = 0;
  const nativeActions = [];
  const audio = {
    src: 'file:///D:/cache/music.mp3',
    volume: 0.6,
    pauseCalls: 0,
    pause() { this.pauseCalls++; }
  };
  const { fadeOutMusic } = loadFunctions(
    rendererSource,
    ['stopNativeMusic', 'fadeOutMusic'],
    {
      Date: { now: () => now },
      $: () => audio,
      cfg: { musicVolume: 0.6 },
      USE_NATIVE_MAC_AUDIO: false,
      musicDesired: true,
      musicPlaying: true,
      musicRequestToken: 0,
      musicFadeTimer: null,
      nativeMusicLoaded: false,
      setInterval: (callback) => { tick = callback; return 88; },
      clearInterval: () => {},
      sendNativeAudio: (_channel, action) => nativeActions.push(action),
      setMusicSwitchState: () => {}
    }
  );

  fadeOutMusic();
  now = 500; tick();
  assert.equal(audio.volume, 0.3);
  assert.equal(audio.pauseCalls, 0);
  now = 1000; tick();
  assert.equal(audio.pauseCalls, 1);
  assert.equal(audio.src, 'file:///D:/cache/music.mp3');
  assert.equal(audio.volume, 0.6);
  assert.deepEqual(nativeActions, []);
});

test('still completes the programmatic music resume while the cover window settles', async () => {
  const audio = {
    src: '',
    volume: 1,
    playCalls: 0,
    pauseCalls: 0,
    play() { this.playCalls++; return Promise.resolve(); },
    pause() { this.pauseCalls++; }
  };
  const elements = {
    flowScreen: { classList: { contains: (name) => name === 'hidden' } },
    bgAudio: audio
  };
  const { resumeMusicOnCover } = loadFunctions(
    rendererSource,
    ['isMainCover', 'normalizeMediaUrl', 'resolveAndPlayMusic', 'resumeMusicOnCover'],
    {
      $: (id) => elements[id],
      window: {
        location: { href: 'file:///D:/zoomshare/src/renderer/index.html' },
        api: {
          mediaStatus: async () => ({ cached: true }),
          ensureMedia: async () => ({ ok: true, path: 'file:///D:/cache/music.mp3' })
        }
      },
      cfg: { autoPlayMusic: true, musicUrl: 'https://youtu.be/music', musicVolume: 0.37 },
      flowTransitioning: true,
      flowStep: 'cover',
      flowReachedUtmost: false,
      worshipActive: false,
      musicResumeOnCover: true,
      musicDesired: false,
      musicPlaying: false,
      musicRequestToken: 0,
      musicFadeTimer: null,
      USE_NATIVE_MAC_AUDIO: false,
      nativeAudioCommand: async () => ({ ok: true }),
      sendNativeAudio: () => {},
      setMusicSwitchState: () => {},
      showBadge: () => {},
      hideBadge: () => {},
      toast: () => {},
      openSettings: () => {}
    }
  );

  resumeMusicOnCover();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(audio.playCalls, 1, 'programmatic cover resume was blocked by the transition guard');
  assert.equal(audio.pauseCalls, 0);
  assert.equal(audio.volume, 0.37);
  assert.equal(audio.src, 'file:///D:/cache/music.mp3');
});

test('retains the previous cover music resume behavior before Utmost is reached', () => {
  let playRequests = 0;
  const { resumeMusicOnCover } = loadFunctions(rendererSource, ['resumeMusicOnCover'], {
    $: () => ({ paused: true, volume: 1 }),
    cfg: { autoPlayMusic: true, musicUrl: 'file:///music.mp3', musicVolume: 0.5 },
    flowReachedUtmost: false,
    musicResumeOnCover: false,
    musicDesired: false,
    musicPlaying: false,
    musicRequestToken: 0,
    musicFadeTimer: null,
    setMusicSwitchState: () => {},
    resolveAndPlayMusic: () => { playRequests++; }
  });

  resumeMusicOnCover();
  assert.equal(playRequests, 1);
});

test('keeps the post-Utmost silence latch when navigating back before the cover', async () => {
  const audio = {
    volume: 1,
    pauseCalls: 0,
    pause() { this.pauseCalls++; }
  };
  let playRequests = 0;
  const classList = { remove: () => {}, contains: (name) => name === 'hidden' ? false : false };
  const elements = {
    toolbar: { classList },
    worshipControls: { classList },
    flowScreen: { dataset: {}, classList },
    bgAudio: audio
  };
  const { goFlowStep } = loadFunctions(rendererSource, ['stopNativeMusic', 'resumeMusicOnCover', 'goFlowStep'], {
    $: (id) => elements[id],
    cfg: { autoPlayMusic: true, musicUrl: 'file:///music.mp3', musicVolume: 0.36 },
    window: { api: { setWindowMode: async () => {} } },
    FLOW_ORDER: ['cover', 'worship', 'scripture', 'utmost'],
    flowStep: 'cover',
    flowReachedUtmost: false,
    flowNavigationToken: 0,
    flowTransitioning: false,
    flowLoading: false,
    worshipActive: false,
    musicResumeOnCover: false,
    musicDesired: false,
    musicPlaying: false,
    musicRequestToken: 0,
    musicFadeTimer: null,
    nativeMusicLoaded: false,
    USE_NATIVE_MAC_AUDIO: false,
    resetUtmostFinishConfirmation: () => false,
    isReadingFlowStep: (step) => step === 'scripture' || step === 'utmost',
    hideFlowFooterImmediately: () => {},
    stopWorshipPlayback: () => {},
    pauseMusicForFlow: () => {},
    setFlowVisible: () => {},
    updateFlowDisplayScale: () => 1,
    waitForFlowLayout: async () => true,
    showScriptureFlow: async () => true,
    showUtmostFlow: async () => true,
    startWorship: async () => true,
    showToolbar: () => {},
    setMusicSwitchState: () => {},
    sendNativeAudio: () => {},
    resolveAndPlayMusic: () => { playRequests++; }
  });

  assert.equal(await goFlowStep('utmost'), true);
  assert.equal(await goFlowStep('scripture'), true);
  assert.equal(await goFlowStep('cover'), true);
  assert.equal(audio.pauseCalls, 1);
  assert.equal(audio.volume, 0.36);
  assert.equal(playRequests, 0, 'backtracking must not discard the Utmost silence latch');

  assert.equal(await goFlowStep('scripture'), true);
  assert.equal(await goFlowStep('cover'), true);
  assert.equal(playRequests, 1, 'a later flow that never reaches Utmost keeps the previous resume behavior');
});

for (const native of [false, true]) {
  for (const input of ['click', 'space']) {
    test(`${native ? 'Mac' : 'Windows'} music ${input} fades for one second and can cancel a pending fade`, () => {
      let now = 0;
      let tick;
      let cleared = 0;
      let volume = 0.6;
      let stops = 0;
      const audio = { volume, pause() { stops++; } };
      const controls = loadFunctions(rendererSource,
        ['toggleMusic', 'toggleMusicPlayPause', 'isEditableFlowNavigationTarget', 'handleSpacePlaybackToggle', 'fadeOutMusic'], {
          $: (id) => id === 'bgAudio' ? audio : { classList: { contains: () => true } },
          Date: { now: () => now },
          cfg: { musicVolume: 0.6, musicUrl: 'file:///music.mp3' },
          USE_NATIVE_MAC_AUDIO: native,
          flowStep: 'cover', flowTransitioning: false, worshipActive: false,
          musicDesired: true, musicPlaying: true, musicFadeTimer: null,
          musicRequestToken: 0, musicResumeOnCover: false,
          isMainCover: () => true,
          setMusicSwitchState() {},
          setInterval(callback) { tick = callback; return 1; },
          clearInterval() { cleared++; },
          sendNativeAudio(_channel, _action, payload) { volume = payload.volume; },
          stopNativeMusic() { stops++; },
          resolveAndPlayMusic() { assert.fail('a pending fade should resume without restarting'); }
        });
      const toggle = () => input === 'click' ? controls.toggleMusic() : controls.handleSpacePlaybackToggle({
        code: 'Space', target: { tagName: 'BODY' }, preventDefault() {}
      });
      toggle();
      now = 500; tick();
      assert.equal(native ? volume : audio.volume, 0.3);
      assert.equal(stops, 0);
      toggle();
      assert.equal(cleared, 1);
      assert.equal(native ? volume : audio.volume, 0.6);
      toggle();
      now = 1499; tick();
      assert.equal(stops, 0);
      now = 1500; tick();
      assert.equal(stops, 1);
    });

    test(`${native ? 'Mac' : 'Windows'} worship ${input} fades, resumes and keeps a seek paused`, async () => {
      let now = 0;
      let tick;
      let nativeVolume = 1;
      let desired = true;
      let cleared = 0;
      const elements = {};
      const element = () => ({
        listeners: {},
        addEventListener(type, handler) { this.listeners[type] = handler; },
        classList: { contains: () => true, add() {}, remove() {} }
      });
      for (const id of ['wTryIn', 'wTryOut', 'tryIn', 'tryOut', 'editTrial', 'worshipVideo', 'wSeek', 'wPlay', 'worshipControls', 'wBackTop', 'wReturn', 'worshipLoading', 'settingsPanel']) {
        elements[id] = element();
      }
      const video = Object.assign(elements.worshipVideo, {
        volume: 1, paused: false, currentTime: 24,
        pause() { this.paused = true; },
        async play() { this.paused = false; }
      });
      const controls = loadFunctions(rendererSource, [
        'setupWorshipControls', 'handleSpacePlaybackToggle', 'toggleWorshipPlayback',
        'fadeOutWorship', 'cancelWorshipFade', 'resumeWorshipPlayback', 'beginWorshipSeek'
      ], {
        $: (id) => elements[id], Date: { now: () => now },
        USE_NATIVE_MAC_AUDIO: native, worshipActive: true, flowStep: 'worship',
        worshipMetadataCancel: null, currentWorshipAudioSrc: 'file:///cache/worship.m4a',
        worshipFadeTimer: null, worshipSeeking: false, worshipSeekResumeAfterCommit: false,
        setWorshipPlaybackDesired(value) { desired = value; },
        setWorshipPlayState() {}, resetWorshipSeekState() {},
        setInterval(callback) { tick = callback; return 1; },
        clearInterval() { cleared++; },
        stopNativeWorshipAudio() {},
        sendNativeAudio(_channel, _action, payload) { nativeVolume = payload.volume; },
        async loadNativeWorshipAudio(position) {
          assert.equal(position, 24);
          nativeVolume = 1;
          return { ok: true };
        },
        toast(message) { assert.fail(message); }
      });
      controls.setupWorshipControls();
      const toggle = () => input === 'click' ? elements.wPlay.listeners.click() : controls.handleSpacePlaybackToggle({
        code: 'Space', target: { tagName: 'BODY' }, preventDefault() {}
      });
      await toggle();
      assert.equal(desired, false, 'automatic recovery must not undo a requested pause');
      now = 500; tick();
      assert.equal(native ? nativeVolume : video.volume, 0.5);
      assert.equal(video.paused, false);
      await toggle();
      await new Promise(setImmediate);
      assert.equal(cleared, 1);
      assert.equal(desired, true);
      assert.equal(native ? nativeVolume : video.volume, 1);
      await toggle();
      now = 1499; tick();
      assert.equal(video.paused, false);
      now = 1500; tick();
      assert.equal(video.paused, true);
      await toggle();
      await new Promise(setImmediate);
      await toggle();
      controls.beginWorshipSeek(video);
      assert.equal(video.paused, true, 'seeking during a requested pause must not resume playback');
      assert.equal(cleared, 3, 'seeking must cancel the pending fade timer');
    });
  }
}

test('keeps concurrent download progress and pending consumers from resetting another request', () => {
  const states = new Map();
  const badges = [];
  const timers = [];
  const cfg = { worshipUrl: 'video', musicUrl: 'audio', videoQuality: 1080 };
  const functions = loadFunctions(rendererSource, ['handleMediaProgress', 'mediaProgressLabel'], {
    cfg, downloadProgressStates: states, sameWorshipUrl: (left, right) => left === right,
    $: () => ({ classList: { contains: () => true } }),
    showBadge: (text) => badges.push(text), hideBadge: () => badges.push('hidden'),
    setTimeout: (callback) => { timers.push(callback); return timers.length; }, clearTimeout() {}
  });
  functions.handleMediaProgress({ kind: 'video', percent: 5, phase: 'download', url: 'video', requestId: 'v1', downloadedBytes: 4 * 1024 ** 2 });
  functions.handleMediaProgress({ kind: 'video', percent: 0, phase: 'prepare', url: 'video' });
  assert.match(badges.at(-1), /5%/);
  functions.handleMediaProgress({ kind: 'audio', percent: 2, phase: 'download', url: 'audio', requestId: 'a1' });
  assert.match(badges.at(-1), /敬拜影片下載中 5% · 已下載 4.0 MB · 背景音樂下載中 2%/);
  functions.handleMediaProgress({ kind: 'video', percent: 100, phase: 'done', url: 'video', requestId: 'v1' });
  functions.handleMediaProgress({ kind: 'video', percent: 1, phase: 'download', url: 'video', requestId: 'v2' });
  timers[0]();
  assert.equal(states.get('video').percent, 1);
  functions.handleMediaProgress({ kind: 'video', percent: 90, phase: 'download', url: 'old-video', requestId: 'old' });
  assert.equal(states.get('video').percent, 1);
});

test('migrates the active legacy worship source and title without reviving the removed presets', () => {
  const defaults = vm.runInNewContext(mainSource.match(/const DEFAULT_CONFIG = \{[\s\S]*?\n\};/)[0] + '\nDEFAULT_CONFIG');
  const functions = loadFunctions(mainSource, ['isPlainObject', 'boundedString', 'boundedInteger', 'isSafeBackgroundFileName', 'sanitizeConfig'], {
    DEFAULT_CONFIG: defaults, path, BACKGROUND_EXTENSIONS: new Set(['.png']),
    BIBLE_GATEWAY_BOOKS: { '提摩太前書': '1+Timothy' },
    normalizeMediaRequest: (url) => ({ url }), sanitizeMediaTitle: (title) => String(title || '')
  });
  const saved = functions.sanitizeConfig({ useWorshipPreset: true, worshipPreset: 'https://youtu.be/current1111', worshipUrl: 'https://youtu.be/current1111',
    worshipTitleUrl: 'https://youtu.be/old1111', worshipTitle: '舊的歌名',
    customWorshipPresets: [{ title: '今天的歌名', url: 'https://youtu.be/current1111' }] });
  assert.equal(saved.worshipUrl, 'https://youtu.be/current1111');
  assert.equal(defaults.pinToolbar, false);
  assert.equal(saved.pinToolbar, false);
  assert.equal(functions.sanitizeConfig({ ...saved, pinToolbar: true }).pinToolbar, true);
  assert.equal(functions.sanitizeConfig({ ...saved, pinToolbar: false }).pinToolbar, false);
  assert.equal(saved.worshipTitle, '今天的歌名');
  assert.equal(saved.worshipTitleUrl, saved.worshipUrl);
  assert.equal(saved.worshipStartSeconds, 0);
  assert.equal(saved.worshipEndSeconds, null);
  assert.equal(saved.worshipFadeInSeconds, 1);
  assert.equal(saved.worshipFadeOutSeconds, 1);
  assert.ok(!('useWorshipPreset' in saved));
  assert.ok(!('customWorshipPresets' in saved));
});

test('daily worship slots round-trip through the real config file independently from the default and Monday progress', async () => {
  const fsp = fs.promises;
  const dir = await fsp.mkdtemp(path.join(require('node:os').tmpdir(), 'course-settings-'));
  const defaults = vm.runInNewContext(mainSource.match(/const DEFAULT_CONFIG = \{[\s\S]*?\n\};/)[0] + '\nDEFAULT_CONFIG');
  function fresh() {
    return loadFunctions(mainSource, ['isPlainObject', 'boundedString', 'boundedInteger', 'isSafeBackgroundFileName',
      'sanitizeMediaTitle', 'sanitizeConfig', 'readConfigFile', 'readConfig', 'queueConfigChange', 'writeConfigFile',
      'replaceFileSafely', 'writeConfig'], {
      fsp, path, process, Buffer, setTimeout, configWriteQueue:null, pendingSettings:null,
      DEFAULT_CONFIG:defaults, BACKGROUND_EXTENSIONS:new Set(['.png']), BIBLE_GATEWAY_BOOKS:{'提摩太前書':'1+Timothy'},
      normalizeMediaRequest:url=>({url}), USER_DATA:()=>dir, CONFIG_PATH:()=>path.join(dir,'config.json'), sendHostScriptureConfig() {}
    });
  }
  try {
    const song = { worshipUrl:'https://youtu.be/aaaaaaaaaaa', worshipTitleUrl:'https://youtu.be/aaaaaaaaaaa',
      worshipTitle:'預設', worshipStartSeconds:1, worshipEndSeconds:90, worshipFadeInSeconds:1, worshipFadeOutSeconds:2 };
    const tue = { ...song, worshipTitle:'週二', worshipStartSeconds:12, worshipEndSeconds:192 };
    const wed = { ...song, worshipTitle:'週三', worshipStartSeconds:23, worshipEndSeconds:205 };
    await fresh().writeConfig({ ...song, scriptureDateKey:'2026-12-28', worshipByDate:{
      '2026-12-29':tue, '2026-12-30':wed, '2026-12-28':tue, '2027-02-31':wed, other:{} } });
    const loaded = await fresh().readConfig();
    assert.deepEqual(plain(loaded.worshipByDate),{'2026-12-29':tue,'2026-12-30':wed});
    assert.equal(loaded.scriptureDateKey,'2026-12-28');
    for (const key of Object.keys(song)) assert.equal(loaded[key],song[key]);
    const file = 'bg_123_01234567.png';
    const photoFrame = { file, x: .26, y: .8, whole: true };
    await fsp.writeFile(path.join(dir, 'config.json'), JSON.stringify({ ...loaded, backgroundFile: file }));
    await fresh().writeConfig({ ...loaded, backgroundFile: file, photoFrame });
    const framed = await fresh().readConfig();
    assert.deepEqual(plain(framed.photoFrame), photoFrame);
    assert.deepEqual(plain(framed.worshipByDate), plain(loaded.worshipByDate));
    assert.equal(fresh().sanitizeConfig({ ...framed, backgroundFile: 'bg_987.png' }).photoFrame, null);
    assert.deepEqual(plain(fresh().sanitizeConfig({ ...framed, photoFrame: { file, x: -3, y: 2, whole: 'false' } }).photoFrame),
      { file, x: 0, y: 1, whole: false });
  } finally { await fsp.rm(dir,{recursive:true,force:true}); }
});

test('host reading arrows only forward from the host renderer without moving focus', () => {
  const sent = [];
  const host = { isDestroyed: () => false, webContents: {} };
  const projection = { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) }, focus: () => assert.fail('paging must not steal focus') };
  const { forwardHostReadingArrow } = loadFunctions(mainSource, ['forwardHostReadingArrow'], { mainWindow: projection, hostWindow: host });
  assert.equal(forwardHostReadingArrow({ sender: host.webContents }, 'ArrowRight'), true);
  assert.equal(forwardHostReadingArrow({ sender: host.webContents }, 'ArrowLeft'), true);
  assert.equal(forwardHostReadingArrow({ sender: projection.webContents }, 'ArrowRight'), false);
  for (const key of ['ArrowDown', 'Escape', null, {}]) assert.equal(forwardHostReadingArrow({ sender: host.webContents }, key), false);
  projection.isDestroyed = () => true;
  assert.equal(forwardHostReadingArrow({ sender: host.webContents }, 'ArrowRight'), false);
  assert.deepEqual(sent, [['flow:host-arrow', 'ArrowRight'], ['flow:host-arrow', 'ArrowLeft']]);
});

test('host arrows turn reading pages but cannot enter worship, skip video, or arm app exit', () => {
  for (const step of ['cover', 'worship', 'scripture', 'utmost']) {
    for (const key of ['ArrowLeft', 'ArrowRight']) {
      const calls = [];
      const { handleHostReadingArrow } = loadFunctions(rendererSource,
        ['handleHostReadingArrow', 'handleFlowArrowNavigation', 'isEditableFlowNavigationTarget'], {
          $: (id) => ({ classList: { contains: () => id === 'settingsPanel' } }),
          flowStep: step, flowPageIndex: 1, flowLoading: false, flowTransitioning: false,
          worshipActive: step === 'worship', cfg: { preventLeftArrowWorship: false },
          nextFlowPageOrStep: (source) => calls.push(['next', source]),
          prevFlowPageOrStep: (source) => calls.push(['prev', source]),
          nextFlowStep: () => assert.fail('host must not enter worship'),
          backToCover: () => assert.fail('host must not skip worship')
        });
      const reading = ['scripture', 'utmost'].includes(step);
      assert.equal(handleHostReadingArrow(key), reading);
      assert.deepEqual(calls, reading ? [[key === 'ArrowRight' ? 'next' : 'prev', 'host']] : []);
      assert.equal(handleHostReadingArrow('Escape'), false);
    }
  }
  const calls = [];
  const { handleHostReadingArrow } = loadFunctions(rendererSource,
    ['handleHostReadingArrow', 'handleFlowArrowNavigation', 'isEditableFlowNavigationTarget'], {
      $: (id) => ({ classList: { contains: () => id === 'settingsPanel' } }),
      flowStep: 'scripture', flowPageIndex: 0, flowLoading: false, flowTransitioning: false,
      worshipActive: false, cfg: { preventLeftArrowWorship: false },
      prevFlowPageOrStep: () => calls.push('back')
    });
  assert.equal(handleHostReadingArrow('ArrowLeft'), true);
  assert.deepEqual(calls, [], 'host left arrow must stop at the first Scripture page');
});

test('bringing either app window forward raises its companion and preserves the selected window focus', () => {
  for (const active of ['cover', 'host']) {
    const calls = [];
    let focused = active;
    const makeWindow = (name) => ({
      isDestroyed: () => false, isFocused: () => focused === name,
      isVisible: () => false,
      isMinimized: () => name !== active,
      restore: () => { calls.push([name, 'restore']); focused = name; },
      showInactive: () => calls.push([name, 'showInactive']),
      moveTop: () => calls.push([name, 'moveTop']),
      focus: () => { calls.push([name, 'focus']); focused = name; }
    });
    const mainWindow = makeWindow('cover'), hostWindow = makeWindow('host');
    const { raiseWindowPair } = loadFunctions(mainSource, ['raiseWindowPair'], { mainWindow, hostWindow, raisingWindowPair: false, process:{platform:'win32'} });
    raiseWindowPair(active === 'cover' ? mainWindow : hostWindow);
    assert.equal(focused, active);
    assert.deepEqual(calls.map((call) => call[1]), ['restore', 'showInactive', 'moveTop', 'moveTop', 'focus']);
    assert.equal(calls[0][0], active === 'cover' ? 'host' : 'cover');
    hostWindow.isDestroyed = () => true;
    calls.length = 0;
    raiseWindowPair(mainWindow);
    assert.deepEqual(calls, [], 'closed host must not be recreated');
  }
});

test('automatic focus after minimize leaves the companion tucked away until a real cover click', () => {
  const { EventEmitter } = require('node:events');
  for (const platform of ['win32','darwin']) {
    const mainWindow = new EventEmitter(), hostWindow = new EventEmitter();
    const pending = [];
    let minimized = true, focusable = true, target = mainWindow, moved = 0;
    for (const window of [mainWindow,hostWindow]) Object.assign(window, {
      webContents:new EventEmitter(),isDestroyed:()=>false,isFocused:()=>window===target,
      isMinimized:()=>window===hostWindow && minimized,isVisible:()=>true,
      isFocusable:()=>focusable, setFocusable:value=>{focusable=value},
      restore(){ minimized=false; if (focusable) target=window; },
      focus(){target=window},moveTop(){moved++}
    });
    const {attachCoordinatedWindowLayoutEvents} = loadFunctions(mainSource,
      ['raiseWindowPair','attachCoordinatedWindowLayoutEvents'], {
        mainWindow,hostWindow,raisingWindowPair:false,dismissedCompanion:null,performance,
        process:{platform},setImmediate:callback=>pending.push(callback),scheduleCoordinatedWindowLayout(){}
      });
    attachCoordinatedWindowLayoutEvents(mainWindow,'cover');
    attachCoordinatedWindowLayoutEvents(hostWindow,'host');
    hostWindow.emit('minimize');mainWindow.emit('focus');mainWindow.emit('resize');
    const mouse=(type,button)=>mainWindow.webContents.emit('before-mouse-event',{}, {type,button});
    mouse('mouseMove','left');mouse('mouseDown','right');
    assert.ok(minimized);assert.equal(moved,0);
    mouse('mouseDown','left');
    assert.equal(minimized,false);assert.equal(target,mainWindow);assert.equal(moved,2);
    if(platform==='darwin')assert.equal(focusable,false);
    target=null;
    for(const callback of pending)callback();
    assert.equal(focusable,true);assert.equal(target,null,'no delayed refocus in the background');
    mouse('mouseDown','left');assert.equal(moved,2);
    let restores = 0;
    hostWindow.webContents.isFocused = () => restores > 0;
    hostWindow.webContents.focus = () => { restores++; };
    const pick = () => hostWindow.webContents.emit('before-mouse-event', {}, {type:'mouseDown',button:'left'});
    pick();
    assert.equal(restores, 0, 'no keyboard capture outside the host');
    target = hostWindow;
    pick(); pick();
    assert.equal(restores, 1, 'restore the keyboard only when the active host lost web focus');
  }
});

test('companion window raising ignores reentrant and stale focus events', () => {
  const window = { isDestroyed: () => false, isFocused: () => true };
  const { raiseWindowPair } = loadFunctions(mainSource, ['raiseWindowPair'], {
    mainWindow: window, hostWindow: { isDestroyed: () => assert.fail('reentrant call should return immediately') }, raisingWindowPair: true
  });
  raiseWindowPair(window);
  const { raiseWindowPair: staleRaise } = loadFunctions(mainSource, ['raiseWindowPair'], {
    mainWindow: { ...window, isFocused: () => false }, hostWindow: null, raisingWindowPair: false
  });
  staleRaise({ ...window, isFocused: () => false });
});

async function runTests() {
  let passed = 0;
  for (const { name, run } of tests) {
    try {
      await run();
      passed += 1;
      console.log(`ok ${passed} - ${name}`);
    } catch (error) {
      console.error(`not ok ${passed + 1} - ${name}`);
      throw error;
    }
  }
  console.log(`\n${passed} runtime tests passed`);
}

runTests().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
