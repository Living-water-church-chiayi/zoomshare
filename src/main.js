'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, clipboard, screen, session, powerSaveBlocker, systemPreferences } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const https = require('https');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { fileURLToPath, pathToFileURL } = require('url');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);
const { autoUpdater } = require('electron-updater');
const { createAppUpdates } = require('./app-updates');
const { PresenceManager, pairingStartup } = require('./presence');
const { readingJoins } = require('./assignment-shared');
const { createReader, dailyBread } = require('./devotional');
const { manualReader } = require('./prayer-manual');
const DevotionalDate = require('./devotional-date');
const { DownloadProgress } = require('./download-progress');
const { countdownState } = require('./worship-shared');
const { HOST_MIN_HEIGHT, watchZoomPanels, layoutAroundPanels, restoreHostHeight } = require('./zoom-panels');

// Keep the existing settings, cached media and host pairing across the display-name change.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', path.join(app.getPath('appData'), require('../package.json').name));
}
const LOCAL_TRIAL = !app.isPackaged && process.argv.includes('--local-trial');
if (LOCAL_TRIAL) {
  const originalData = app.getPath('userData');
  const trialData = path.join(app.getPath('appData'), 'lingxiu-cover-local-trial');
  fs.mkdirSync(trialData, { recursive: true });
  // APFS clones keep the installed app's settings and media independent.
  for (const name of ['config.json', 'presence-device.json', 'presence-cache.json', 'backgrounds', 'media', ytDlpBinName()]) {
    const source = path.join(originalData, name);
    const target = path.join(trialData, name);
    if (fs.existsSync(source) && !fs.existsSync(target)) fs.cpSync(source, target, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  }
  app.setPath('userData', trialData);
}
const storageStartup = pairingStartup(app);
const presenceManager = new PresenceManager({ localTrial: LOCAL_TRIAL, startup: storageStartup });
let startupComplete = false;
const APP_ICON_PATH = path.join(__dirname, 'renderer', 'images', 'app-icon.png');
const ROSTER_SHEET_URL = 'https://docs.google.com/spreadsheets/d/11O0As3DWpT45otcL5T7BadMpPVWcWKAoiZ5OUPocMpA/edit#gid=20260720';

// macOS 上 Zoom「分享聲音」可能讓 Chromium 將虛擬音訊裝置當成輸入端。
// 本程式只播放媒體，因此在 AudioManager 建立前強制所有輸入串流使用假裝置，
// 保留正常音訊輸出，同時避免觸發系統麥克風權限。
function configurePlaybackOnlyAudio(electronApp, platform = process.platform) {
  if (platform === 'darwin') electronApp.commandLine.appendSwitch('disable-audio-input');
}
configurePlaybackOnlyAudio(app);

// 允許背景音樂與敬拜影片在沒有使用者手勢時自動播放。
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.exit(0);
}

const USER_DATA = () => app.getPath('userData');
const CONFIG_PATH = () => path.join(USER_DATA(), 'config.json');
const BG_DIR = () => path.join(USER_DATA(), 'backgrounds');
const CACHE_DIR = () => path.join(USER_DATA(), 'media'); // 避免使用 cache，以免在 Windows 與 Electron 的 Cache 目錄衝突。

const HTTP_TIMEOUT_MS = 20_000;
const HTTP_MAX_REDIRECTS = 5;
const HTTP_MAX_JSON_BYTES = 2 * 1024 * 1024;
const HTTP_MAX_TEXT_BYTES = 8 * 1024 * 1024;
const HTTP_MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024;
const YOUTUBE_OEMBED_TIMEOUT_MS = 5_000;
const YOUTUBE_METADATA_TIMEOUT_MS = 15_000;
const VIDEO_FALLBACK_QUALITY = 720;

const DEFAULT_CONFIG = {
  title1: '靈修班即將開始',
  title2: '歡迎聖靈與我們同在',
  title3: '讓我們一起預備聖經',
  scriptureLabel: '本日經文：',
  scriptureBook: '提摩太前書',
  scriptureStartCh: 5, scriptureStartV: 1,
  scriptureEndCh: 5, scriptureEndV: 25,
  readingExtra: '竭誠獻上',
  coverMaterialAuto: true,
  dateAuto: true,
  dateManual: '',
  backgroundFile: '',
  fillMode: 'cover',
  musicUrl: '',
  worshipUrl: '',
  worshipTitle: '',
  worshipTitleUrl: '',
  worshipStartSeconds: 0,
  worshipEndSeconds: null,
  worshipFadeInSeconds: 1,
  worshipFadeOutSeconds: 1,
  musicVolume: 0.8,
  autoPlayMusic: true,
  preventLeftArrowWorship: true,
  pinToolbar: false,
  videoQuality: 1080,
  preparationTime: '10:00',
  cacheKeepDays: 30,
  fontFamily: 'sans-bold',
  zoomUrl: 'https://us06web.zoom.us/j/77730692079?pwd=EbYm30dRERJb8FI3GRHadpkqdNLfE4.1',
  // 開機自動依日期抓取經文的 Google 試算表。
  scheduleEnabled: true,
  scheduleUrl: 'https://docs.google.com/spreadsheets/d/11O0As3DWpT45otcL5T7BadMpPVWcWKAoiZ5OUPocMpA/edit?usp=sharing',
};

// ---------- 二進位工具位置（yt-dlp / deno / ffmpeg） ----------
function ytDlpBinName() {
  return process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp_macos';
}
function bundledBinDir() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'bin');
  const plat = process.platform === 'win32' ? 'win' : 'mac';
  return path.join(__dirname, '..', 'resources', 'bin', plat);
}
function userBinPath() {
  return path.join(USER_DATA(), ytDlpBinName());
}
function resolveYtDlpPath() {
  const userCopy = userBinPath();
  if (fs.existsSync(userCopy)) return userCopy;
  const bundled = path.join(bundledBinDir(), ytDlpBinName());
  if (fs.existsSync(bundled)) return bundled;
  return process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
}
function spawnEnv() {
  const sep = process.platform === 'win32' ? ';' : ':';
  // 關閉 ANSI 顏色，並讓 yt-dlp 找得到內附的 deno 與 ffmpeg。
  return { ...process.env, NO_COLOR: '1', PATH: bundledBinDir() + sep + (process.env.PATH || '') };
}

// macOS renderer 不建立有來源的 DOM 音訊管線；聲音只交給 output-only
// CoreAudio 原生小幫手。實機 TCC 採證顯示權限提示歸屬原生小幫手，因此這項隔離
// 不把 Chromium 誤判為已證實的提示來源。
function nativeAudioActionStartsHelper(action) {
  return action === 'load';
}

function parseNativeAudioMessage(line) {
  try {
    const value = JSON.parse(String(line || ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (typeof value.event !== 'string') return null;
    if (value.requestId !== undefined && (!Number.isSafeInteger(value.requestId) || value.requestId < 1)) return null;
    return value;
  } catch {
    return null;
  }
}

class NativeMacAudioController {
  constructor(options = {}) {
    this.platform = options.platform || process.platform;
    this.spawnProcess = options.spawnProcess || spawn;
    this.exists = options.exists || fs.existsSync;
    this.commandTimeoutMs = options.commandTimeoutMs || 15_000;
    this.child = null;
    this.stdoutBuffer = '';
    this.nextRequestId = 1;
    this.pending = new Map();
  }

  helperPath() {
    if (app.isPackaged) return path.join(process.resourcesPath, 'bin', 'lingxiu-audio-player');
    return path.join(__dirname, '..', 'resources', 'bin', 'mac', 'lingxiu-audio-player');
  }

  available() {
    return this.platform === 'darwin' && this.exists(this.helperPath());
  }

  ensureProcess() {
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.child;
    if (!this.available()) throw new Error('找不到 macOS 原生音訊播放器');
    const child = this.spawnProcess(this.helperPath(), [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.child = child;
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => this.consumeStdout(chunk));
    child.stderr.on('data', (chunk) => {
      const message = String(chunk || '').trim();
      if (message) console.warn('原生音訊播放器：', message);
    });
    child.on('error', (error) => {
      console.warn('原生音訊播放器啟動失敗：', error.message);
      if (this.child === child) {
        this.child = null;
        this.failPending(error.message);
      }
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.failPending(`原生音訊播放器已結束 (${signal || code || 0})`);
      }
    });
    return child;
  }

  consumeStdout(chunk) {
    this.stdoutBuffer += String(chunk || '');
    let newline = this.stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      const message = parseNativeAudioMessage(line);
      if (message && message.requestId) this.settlePending(message);
      newline = this.stdoutBuffer.indexOf('\n');
    }
  }

  settlePending(message) {
    const pending = this.pending.get(message.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.requestId);
    if (message.event === 'ack') {
      pending.resolve({ ok: true });
    } else if (message.event === 'error') {
      pending.resolve({ ok: false, error: String(message.message || '原生音訊播放器命令失敗') });
    }
  }

  failPending(message) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: String(message || '原生音訊播放器已結束') });
    }
    this.pending.clear();
    this.stdoutBuffer = '';
  }

  send(command) {
    let child = this.child && this.child.exitCode === null && !this.child.killed
      ? this.child
      : null;
    if (!child && !nativeAudioActionStartsHelper(command.action)) {
      if (command.action === 'play' || command.action === 'seek') {
        return { ok: false, idle: true, error: '原生音訊播放器尚未載入' };
      }
      return { ok: true, idle: true };
    }
    if (!child) child = this.ensureProcess();
    const requestId = this.nextRequestId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve({ ok: false, error: '原生音訊播放器回應逾時' });
      }, this.commandTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(requestId, { resolve, timer });
      try {
        child.stdin.write(`${JSON.stringify({ ...command, requestId })}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        resolve({ ok: false, error: error.message });
      }
    });
  }

  close() {
    const child = this.child;
    this.child = null;
    this.failPending('原生音訊播放器已關閉');
    if (!child || child.killed) return;
    try { child.stdin.write('{"action":"shutdown"}\n'); } catch {}
    try { child.stdin.end(); } catch {}
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 800);
    if (typeof timer.unref === 'function') timer.unref();
  }
}

const nativeMacAudio = new NativeMacAudioController();

// ---------- yt-dlp 自動更新 ----------
async function ensureWritableYtDlp() {
  const userCopy = userBinPath();
  await fsp.mkdir(USER_DATA(), { recursive: true });
  if (fs.existsSync(userCopy)) {
    if (process.platform !== 'win32') await fsp.chmod(userCopy, 0o755).catch(() => {});
    return;
  }
  const backup = userCopy + '.old';
  if (fs.existsSync(backup)) {
    try {
      await fsp.rename(backup, userCopy);
      if (process.platform !== 'win32') await fsp.chmod(userCopy, 0o755);
      return;
    } catch {}
  }
  const bundled = path.join(bundledBinDir(), ytDlpBinName());
  if (fs.existsSync(bundled)) {
    try {
      await fsp.copyFile(bundled, userCopy);
      if (process.platform !== 'win32') await fsp.chmod(userCopy, 0o755);
    } catch (e) { console.warn('複製 yt-dlp 失敗：', e.message); }
  }
}

function parseHttpsUrl(value, base) {
  let parsed;
  try { parsed = new URL(String(value), base); }
  catch { throw new Error('無效的網址'); }
  if (parsed.protocol !== 'https:') throw new Error('只允許 HTTPS 網址');
  if (parsed.username || parsed.password) throw new Error('網址不可包含帳號或密碼');
  return parsed;
}

function getHttpsResponse(url, headers, redirectCount = 0, timeoutMs = HTTP_TIMEOUT_MS) {
  const target = parseHttpsUrl(url);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const request = https.get(target, { headers }, (response) => {
      const status = Number(response.statusCode || 0);
      if (status >= 300 && status < 400) {
        const location = response.headers.location;
        response.resume();
        if (!location) return finishReject(new Error(`HTTP ${status} 未提供轉址位置`));
        if (redirectCount >= HTTP_MAX_REDIRECTS) return finishReject(new Error('HTTP 轉址次數過多'));
        let next;
        try { next = parseHttpsUrl(location, target); }
        catch (error) { return finishReject(error); }
        settled = true;
        getHttpsResponse(next, headers, redirectCount + 1, timeoutMs).then(resolve, reject);
        return;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        return finishReject(new Error(`HTTP ${status || '錯誤'}`));
      }
      settled = true;
      resolve(response);
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`連線逾時（${timeoutMs / 1000} 秒）`)));
    request.on('error', finishReject);
  });
}

async function readHttpsBody(url, headers, maxBytes, timeoutMs = HTTP_TIMEOUT_MS) {
  const response = await getHttpsResponse(url, headers, 0, timeoutMs);
  const declaredLength = Number(response.headers['content-length'] || 0);
  if (declaredLength > maxBytes) {
    response.destroy();
    throw new Error('伺服器回應超過允許大小');
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      response.destroy();
      reject(error);
    };
    response.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) return fail(new Error('伺服器回應超過允許大小'));
      chunks.push(chunk);
    });
    response.on('aborted', () => fail(new Error('伺服器中斷連線')));
    response.on('error', fail);
    response.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total).toString('utf8'));
    });
  });
}

async function httpGetJson(url, timeoutMs = HTTP_TIMEOUT_MS) {
  const text = await readHttpsBody(url, {
    'User-Agent': 'lingxiu-cover',
    Accept: 'application/vnd.github+json, application/json'
  }, HTTP_MAX_JSON_BYTES, timeoutMs);
  try { return JSON.parse(text); }
  catch { throw new Error('伺服器回傳的 JSON 格式不正確'); }
}

function httpGetText(url) {
  return readHttpsBody(url, {
    'User-Agent': 'Mozilla/5.0 lingxiu-cover',
    'Accept-Encoding': 'identity',
    'Cache-Control': 'no-cache, no-store, max-age=0',
    Pragma: 'no-cache'
  }, HTTP_MAX_TEXT_BYTES);
}

// ---------- 依日期自動抓取經文（Google 試算表 CSV） ----------
// 中文數字轉阿拉伯數字，支援章節常見的一、十、百位寫法。
function cnToNum(str) {
  str = String(str || '').trim();
  if (str === '') return NaN;
  if (/^\d+$/.test(str)) return parseInt(str, 10);
  const d = { 零: 0, 〇: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const u = { 十: 10, 百: 100 };
  let total = 0, cur = 0;
  for (const ch of str) {
    if (ch in d) cur = d[ch];
    else if (ch in u) { total += (cur === 0 ? 1 : cur) * u[ch]; cur = 0; }
  }
  total += cur;
  return total || NaN;
}
function parseCsvLine(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur); return out;
}

function decodeHtml(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCharCode(parseInt(n, 16)));
}
function htmlToText(html) {
  return decodeHtml(String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<sup\b[^>]*class\s*=\s*["'][^"']*\bversenum\b[^"']*["'][^>]*>\s*(\d+)\s*<\/sup>/gi, '\n$1')
    .replace(/<span\b[^>]*class\s*=\s*["'][^"']*\bchapternum\b[^"']*["'][^>]*>\s*(\d+)\s*<\/span>/gi, '\n$1')
    .replace(/<h[1-6][^>]*>/gi, '\n')
    .replace(/<\/p>|<br\s*\/?>|<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim());
}

function trimBetween(text, startRe, endRe) {
  const start = text.search(startRe);
  if (start < 0) return '';
  const rest = text.slice(start);
  const end = rest.search(endRe);
  return end > 0 ? rest.slice(0, end).trim() : rest.trim();
}

function cleanBibleText(text, ref) {
  return cleanBibleTextV2(text, ref);
}

function normalizeBibleLeadingReferenceLine(line, ref, beforeFirstVerse) {
  if (!beforeFirstVerse) return line;
  const startChapter = Math.max(1, Number(ref && ref.startCh) || 1);
  const startVerse = Math.max(1, Number(ref && ref.startV) || 1);
  const combinedStart = String(line || '').match(/^(\d+)\s+(\d+)\s+(.+)$/);
  if (combinedStart && startChapter !== startVerse
    && Number(combinedStart[1]) === startChapter && Number(combinedStart[2]) === startVerse) {
    return `${combinedStart[2]} ${combinedStart[3]}`;
  }
  const chapterOnlyStart = String(line || '').match(/^(\d+)\s+(.+)$/);
  if (chapterOnlyStart && startVerse === 1 && startChapter !== 1 && Number(chapterOnlyStart[1]) === startChapter) {
    return `1 ${chapterOnlyStart[2]}`;
  }
  return line;
}

function cleanBibleTextV2(text, ref) {
  const navRe = /^(menu|account|read|study|plus|Bible Gateway|Available Versions|Audio Bibles|Reading Plans|Advanced Search|Read full chapter|Next|Previous|Prev)$/i;
  const stopRe = /^(?:Footnotes?|Cross references?|Crossrefs?|腳註|註腳|串珠|交叉參照|交叉引用)(?:\b|$|[:：])/i;
  const headingRe = /^[^\d，。；：！？、,.!?"'「」『』（）()]{2,24}$/;
  const lines = String(text || '')
    .split(/\n+/)
    .map((line) => line.replace(/\[[a-z]\]/gi, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const verses = [];
  let cur = '';
  const startChapter = Math.max(1, Number(ref && ref.startCh) || 1);
  const endChapter = Math.max(startChapter, Number(ref && ref.endCh) || startChapter);
  let chapter = startChapter;
  let previousNumber = null;
  for (const originalLine of lines) {
    let line = normalizeBibleLeadingReferenceLine(originalLine, ref, !cur);
    if (stopRe.test(line)) break;
    if (navRe.test(line)) continue;
    const standaloneChapter = line.match(/^(\d+)$/);
    if (
      standaloneChapter &&
      previousNumber !== null &&
      Number(standaloneChapter[1]) === chapter + 1 &&
      chapter < endChapter
    ) {
      chapter += 1;
      continue;
    }
    const expectedNextChapter = previousNumber !== null && chapter < endChapter ? chapter + 1 : null;
    const combinedChapterVerse = line.match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (
      combinedChapterVerse &&
      Number(combinedChapterVerse[1]) === expectedNextChapter &&
      Number(combinedChapterVerse[2]) === 1
    ) {
      chapter = expectedNextChapter;
      line = `1 ${combinedChapterVerse[3]}`;
    } else {
      const chapterWithVerseText = line.match(/^(\d+)\s+(.+)$/);
      if (
        chapterWithVerseText &&
        Number(chapterWithVerseText[1]) === expectedNextChapter &&
        Number(chapterWithVerseText[1]) < previousNumber
      ) {
        chapter = expectedNextChapter;
        line = `1 ${chapterWithVerseText[2]}`;
      } else {
        const compactChapterWithVerseText = line.match(/^(\d+)([^\d\s].+)$/);
        if (
          compactChapterWithVerseText &&
          Number(compactChapterWithVerseText[1]) === expectedNextChapter &&
          Number(compactChapterWithVerseText[1]) < previousNumber
        ) {
          chapter = expectedNextChapter;
          line = `1 ${compactChapterWithVerseText[2].trim()}`;
        }
      }
    }
    if (/^\d+\s*\S/.test(line)) {
      if (cur) verses.push(cur);
      cur = line;
      const verseNumber = Number((line.match(/^(\d+)/) || [])[1]);
      if (verseNumber === 1 && previousNumber !== null && previousNumber > 1 && chapter < endChapter) chapter += 1;
      previousNumber = verseNumber;
    } else if (cur && !headingRe.test(line)) {
      cur += ' ' + line;
    }
  }
  if (cur) verses.push(cur);
  return verses.join('\n').trim();
}

const BIBLE_GATEWAY_BOOKS = {
  創世記: 'Genesis', 出埃及記: 'Exodus', 利未記: 'Leviticus', 民數記: 'Numbers', 申命記: 'Deuteronomy',
  約書亞記: 'Joshua', 士師記: 'Judges', 路得記: 'Ruth', 撒母耳記上: '1 Samuel', 撒母耳記下: '2 Samuel',
  列王紀上: '1 Kings', 列王紀下: '2 Kings', 歷代志上: '1 Chronicles', 歷代志下: '2 Chronicles',
  以斯拉記: 'Ezra', 尼希米記: 'Nehemiah', 以斯帖記: 'Esther', 約伯記: 'Job', 詩篇: 'Psalm',
  箴言: 'Proverbs', 傳道書: 'Ecclesiastes', 雅歌: 'Song of Songs', 以賽亞書: 'Isaiah', 耶利米書: 'Jeremiah',
  耶利米哀歌: 'Lamentations', 以西結書: 'Ezekiel', 但以理書: 'Daniel', 何西阿書: 'Hosea', 約珥書: 'Joel',
  阿摩司書: 'Amos', 俄巴底亞書: 'Obadiah', 約拿書: 'Jonah', 彌迦書: 'Micah', 那鴻書: 'Nahum',
  哈巴谷書: 'Habakkuk', 西番雅書: 'Zephaniah', 哈該書: 'Haggai', 撒迦利亞書: 'Zechariah', 瑪拉基書: 'Malachi',
  馬太福音: 'Matthew', 馬可福音: 'Mark', 路加福音: 'Luke', 約翰福音: 'John', 使徒行傳: 'Acts',
  羅馬書: 'Romans', 哥林多前書: '1 Corinthians', 哥林多後書: '2 Corinthians', 加拉太書: 'Galatians',
  以弗所書: 'Ephesians', 腓立比書: 'Philippians', 歌羅西書: 'Colossians',
  帖撒羅尼迦前書: '1 Thessalonians', 帖撒羅尼迦後書: '2 Thessalonians',
  提摩太前書: '1 Timothy', 提摩太後書: '2 Timothy', 提多書: 'Titus', 腓利門書: 'Philemon',
  希伯來書: 'Hebrews', 雅各書: 'James', 彼得前書: '1 Peter', 彼得後書: '2 Peter',
  約翰一書: '1 John', 約翰二書: '2 John', 約翰三書: '3 John', 猶大書: 'Jude', 啟示錄: 'Revelation'
};
function datePartsInAppTimeZone(date = new Date()) {
  const { year, month, day } = DevotionalDate.dateParts(date);
  return { year, month, day };
}

function appDateKey(date = new Date()) {
  const { year, month, day } = datePartsInAppTimeZone(date);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function todayChineseDate(date = new Date()) {
  const { month, day } = datePartsInAppTimeZone(date);
  return `${month}月${day}日`;
}

function parseUtmostHtml(html, source) {
  const dateMatch = html.match(/class=['"]calendar-toggle['"][^>]*>([\s\S]*?)<span/i);
  const titleMatch = html.match(/<h2[^>]*class=["'][^"']*entry-title[^"']*["'][^>]*>[\s\S]*?<span>([\s\S]*?)<\/span>\s*<\/h2>/i);
  const readingMatch = html.match(/id=["']bible-in-a-year-box["'][^>]*>([\s\S]*?)<\/p>/i);
  const verseMatch = html.match(/id=["']key-verse-box["'][^>]*>[\s\S]*?<h4>([\s\S]*?)<\/h4>/i);
  const contentMatch = html.match(/<section[^>]*class=["'][^"']*entry-content[^"']*["'][^>]*>([\s\S]*?)<\/section>/i);
  if (dateMatch || titleMatch || verseMatch || contentMatch) {
    const date = htmlToText(dateMatch ? dateMatch[1] : '').trim();
    const title = htmlToText(titleMatch ? titleMatch[1] : '').trim();
    const reading = htmlToText(readingMatch ? readingMatch[1] : '').replace(/^全年讀經：\s*/, '').trim();
    const verse = htmlToText(verseMatch ? verseMatch[1] : '').trim();
    const contentHtml = (contentMatch ? contentMatch[1] : '').split(/<div[^>]*class=["'][^"']*wisdom-wrapper/i)[0];
    const body = htmlToText(contentHtml)
      .replace(/^反思與禱告[\s\S]*$/m, '')
      .replace(/Twitter|Facebook|Telegram|LINE|Email/gi, '')
      .replace(/-->\s*$/g, '')
      .trim();
    return { ok: !!body, date, title, reading, verse, body, source, error: body ? '' : '今天的竭誠獻上內容還沒有抓到' };
  }

  const text = htmlToText(html);
  const lines = text.split(/\n+/).map((line) => line.replace(/^#+\s*/, '').trim()).filter(Boolean);
  const dateIndex = lines.findIndex((line) => /^\d{1,2}月\d{1,2}日$/.test(line));
  const date = dateIndex >= 0 ? lines[dateIndex] : '';
  const title = lines.slice(Math.max(dateIndex + 1, 0)).find((line) =>
    line.length <= 24 &&
    !/^(日|一|二|三|四|五|六|全年讀經|國語|廣東話|下載MP3|Facebook|Twitter|電子郵件|列印)$/.test(line) &&
    !/^約|^\d{1,2}月|^Today|竭誠獻上/.test(line)
  ) || '';
  const reading = ((text.match(/全年讀經：\s*([^\n]+)/) || [,''])[1] || '').trim();
  const verseIndex = lines.findIndex((line) => /[—-].+\d+章\d+節/.test(line));
  if (verseIndex < 0) {
    return { ok: false, date, title, reading, verse: '', body: '', source, error: '今天的竭誠獻上內容還沒有抓到' };
  }
  const verse = verseIndex >= 0 ? lines[verseIndex] : '';
  const bodyLines = [];
  for (const line of lines.slice(verseIndex + 1)) {
    if (/^(反思與禱告|與朋友分享今日的靈修|每日接收智慧的話語|My Utmost for His Highest|©|Loading|You must be|登入|使用者帳號|密碼|訂閱|地區|Δ)$/.test(line)) break;
    if (/^(Facebook|Twitter|電子郵件|列印|\*)$/.test(line)) continue;
    bodyLines.push(line);
  }
  const cleanBody = bodyLines
    .join('\n\n')
    .replace(/Twitter|Facebook|Telegram|LINE|Email/gi, '')
    .replace(/-->\s*$/g, '')
    .trim();
  return { ok: !!cleanBody, date, title, reading, verse, body: cleanBody, source, error: cleanBody ? '' : '今天的竭誠獻上內容還沒有抓到' };
}

async function fetchUtmostToday(now = new Date()) {
  const base = 'https://traditional-utmost.org/';
  const stamp = Date.now();
  const today = todayChineseDate(now);
  const { month, day } = datePartsInAppTimeZone(now);
  const urls = [
    // The site's recurring devotional calendar uses its 2020 archive, including February 29.
    `${base}2020/${String(month).padStart(2, '0')}/${String(day).padStart(2, '0')}/?calendar-redirect=true&post-type=post`,
    `${base}?today=${encodeURIComponent(today)}&t=${stamp}`,
    `${base}?t=${stamp}`,
    base
  ];
  let best = null;
  let lastError = null;
  for (const url of urls) {
    try {
      const parsed = parseUtmostHtml(await httpGetText(url), base);
      if (parsed.ok && parsed.date === today) return parsed;
      if (!best || (parsed.body || '').length > (best.body || '').length) best = parsed;
    } catch (error) {
      lastError = error;
    }
  }
  if (best && best.ok && best.date && best.date !== today) {
    return {
      ...best,
      ok: false,
      error: `竭誠獻上網站仍回傳 ${best.date}，尚未更新到 ${today}`
    };
  }
  return {
    ok: false, date: '', title: '', reading: '', verse: '', body: '', source: base,
    error: lastError ? `讀取竭誠獻上失敗：${lastError.message}` : '今天的竭誠獻上內容還沒有抓到'
  };
}

const dailyBackup = require('./daily-backup')(() => app.getPath('userData'));
const readDevotional = createReader({
  backup: dailyBackup,
  getText: httpGetText,
  utmost: fetchUtmostToday,
  bread: key => dailyBread(key, httpGetText, htmlToText),
  manual: manualReader(() => app.getPath('userData'), downloadTo)
});

async function devotionalToday(peer) {
  const config = await readConfig();
  const workbook = config.scheduleEnabled && config.scheduleUrl;
  const day = appDateKey();
  const result = workbook && sheetCsvUrl(workbook)?.split('?')[0] === sheetCsvUrl(DEFAULT_CONFIG.scheduleUrl).split('?')[0]
    ? await readDevotional(workbook)
    : { ...await dailyBackup.fetch('utmost', day, '', fetchUtmostToday), label: '竭誠獻上', dateKey: day };
  if (day === appDateKey() && peer && !peer.isDestroyed()) peer.webContents.send('devotional:changed', result);
  return result;
}

async function fetchBiblePassage(ref) {
  ref = normalizeBibleRef(ref);
  const book = BIBLE_GATEWAY_BOOKS[ref.book] || ref.book;
  const endRef = ref.startCh === ref.endCh ? String(ref.endV) : `${ref.endCh}:${ref.endV}`;
  const query = `${book} ${ref.startCh}:${ref.startV}-${endRef}`;
  const displayRef = `${ref.book} ${ref.startCh}:${ref.startV}-${endRef}`;
  const url = 'https://www.biblegateway.com/passage/?search=' + encodeURIComponent(query) + '&version=CUVMPT';
  const html = await httpGetText(url);
  const passageMatch = html.match(/<div[^>]*class="[^"]*passage-text[^"]*"[^>]*>([\s\S]*?)<div[^>]*class="[^"]*publisher-info-bottom/);
  const passageHtml = String(passageMatch ? passageMatch[1] : html)
    .replace(/<sup[^>]*(?:footnote|crossreference)[^>]*>[\s\S]*?<\/sup>/gi, '')
    .replace(/<a[^>]*(?:footnote|crossreference)[^>]*>[\s\S]*?<\/a>/gi, '')
    .replace(/<(?:div|section)[^>]*(?:footnotes?|crossrefs?|cross-references?)[^>]*>[\s\S]*$/gi, '');
  let body = htmlToText(passageHtml);
  body = body
    .replace(/^.*Bible Gateway\s*/is, '')
    .replace(/^[\s\S]*?Update\s*/i, '')
    .replace(/(?:Footnotes?|Cross references?|Crossrefs?|腳註|註腳|串珠|交叉參照|交叉引用)[\s\S]*$/i, '')
    .replace(/Chinese Union Version.*$/gis, '')
    .replace(/Read full chapter.*$/gis, '')
    .replace(/\bdropdown\b.*$/gis, '')
    .replace(/^\s*[\u3400-\u9fff，。：「」『』；！？、（）\s]{2,40}\n(?=\s*\d+\s*\S)/, '')
    .trim();
  body = cleanBibleTextV2(body, ref);
  if (!body) return { ok: false, title: displayRef, query, body: '', source: url, error: '無法取得指定的經文內容' };
  return { ok: true, title: displayRef, query, body, source: url };
}
function sheetCsvUrl(url) {
  const m = String(url || '').match(/\/spreadsheets\/d\/([a-zA-Z0-9\-_]+)/);
  if (!m) return null;
  const g = String(url).match(/[#&?]gid=(\d+)/);
  return `https://docs.google.com/spreadsheets/d/${m[1]}/export?format=csv&gid=${g ? g[1] : '0'}`;
}
// 讀取試算表並找出今天的列，回傳書卷與起訖章節。
async function fetchScheduleToday(url, now = new Date()) {
  const csvUrl = sheetCsvUrl(url);
  if (!csvUrl) return { ok: false, error: '無法解析試算表連結' };
  let text;
  const today = datePartsInAppTimeZone(now);
  const ty = today.year;
  const tm = today.month;
  const td = today.day;
  const date = appDateKey(now);
  try { text = await httpGetText(csvUrl); } catch (e) { return { ok: false, error: e.message }; }
  const mkRow = (c) => ({ book: c[1], startCh: cnToNum(c[2]), startV: cnToNum(c[3]), endCh: cnToNum(c[4]), endV: cnToNum(c[5]) });
  let exact = null;
  let loose = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = parseCsvLine(line).map((s) => s.trim());
    if (cols.length < 6) continue;
    const parts = cols[0].split(/[\/\-.]/).map((s) => parseInt(s, 10)).filter((n) => !isNaN(n));
    if (parts.length < 2) continue;
    let yr = null;
    const md = [];
    for (const p of parts) { if (p >= 1000 && yr === null) yr = p; else md.push(p); }
    if (md.length < 2) continue;
    const mo = md[0];
    const da = md[1];
    if (yr !== null) {
      if (yr === ty && mo === tm && da === td && !exact) exact = mkRow(cols);
    } else if (mo === tm && da === td && !loose) {
      loose = mkRow(cols);
    }
  }
  const row = exact || loose;
  return row ? { ok: true, found: true, row, date } : { ok: true, found: false, date };
}
function sizeLimitTransform(maxBytes) {
  let total = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.length;
      if (total > maxBytes) callback(new Error('下載檔案超過允許大小'));
      else callback(null, chunk);
    }
  });
}

async function downloadTo(url, dest, maxBytes = HTTP_MAX_DOWNLOAD_BYTES) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const response = await getHttpsResponse(url, { 'User-Agent': 'lingxiu-cover' });
  const declaredLength = Number(response.headers['content-length'] || 0);
  if (declaredLength > maxBytes) {
    response.destroy();
    throw new Error('下載檔案超過允許大小');
  }
  try {
    await pipeline(response, sizeLimitTransform(maxBytes), fs.createWriteStream(dest, { flags: 'w' }));
    const stat = await fsp.stat(dest);
    if (!stat.isFile() || stat.size === 0) throw new Error('下載到的檔案是空的');
  } catch (error) {
    await fsp.unlink(dest).catch(() => {});
    throw error;
  }
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const input = fs.createReadStream(filePath);
    input.on('error', reject);
    input.on('data', (chunk) => hash.update(chunk));
    input.on('end', () => resolve(hash.digest('hex')));
  });
}

async function replaceFileSafely(tempPath, destinationPath, backupSuffix = '.old') {
  try {
    await fsp.rename(tempPath, destinationPath);
    return;
  } catch (error) {
    if (process.platform !== 'win32' || !['EACCES', 'EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
  }

  // Windows 有時無法直接覆蓋既有檔案；保留備份，失敗時立即還原。
  const backupPath = destinationPath + backupSuffix;
  await fsp.unlink(backupPath).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  let movedExisting = false;
  try {
    await fsp.rename(destinationPath, backupPath);
    movedExisting = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try {
    await fsp.rename(tempPath, destinationPath);
  } catch (error) {
    if (movedExisting) await fsp.rename(backupPath, destinationPath).catch(() => {});
    throw error;
  }
  if (movedExisting) await fsp.unlink(backupPath).catch(() => {});
}

async function localYtDlpVersion() {
  try {
    const { stdout } = await execFileP(resolveYtDlpPath(), ['--version'], { windowsHide: true, env: spawnEnv(), timeout: 30000 });
    return stdout.trim();
  } catch { return null; }
}

let ytDlpUpdatePromise = null;
let ytDlpStatus = { current: null, latest: null, checkedAt: '', error: '' };

async function readYtDlpStatus(check = false) {
  const current = await localYtDlpVersion();
  ytDlpStatus = { ...ytDlpStatus, current };
  if (check) {
    try {
      const release = await httpGetJson('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest');
      const latest = String(release && release.tag_name || '').trim();
      if (!latest) throw new Error('無法確認最新版本');
      ytDlpStatus = { current, latest, checkedAt: new Date().toISOString(), error: '' };
    } catch (error) { ytDlpStatus = { ...ytDlpStatus, error: error.message }; }
  }
  return { ...ytDlpStatus, updating: !!ytDlpUpdatePromise };
}

async function performAutoUpdateYtDlp() {
  const tmp = process.platform === 'win32'
    ? `${userBinPath()}.download-${process.pid}.exe`
    : `${userBinPath()}.download-${process.pid}`;
  try {
    const release = await httpGetJson('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest');
    const latest = ((release && release.tag_name) || '').trim();
    if (!latest) return { updated: false, reason: 'no-tag' };
    const current = await localYtDlpVersion();
    ytDlpStatus = { current, latest, checkedAt: new Date().toISOString(), error: '' };
    if (current && current === latest) return { updated: false, current };
    const asset = (release.assets || []).find((a) => a.name === ytDlpBinName());
    if (!asset) return { updated: false, reason: 'no-asset' };
    const digestMatch = String(asset.digest || '').match(/^sha256:([a-f0-9]{64})$/i);
    if (!digestMatch) throw new Error('yt-dlp 發行檔缺少 SHA-256 驗證碼');
    await downloadTo(asset.browser_download_url, tmp);
    const actualDigest = await sha256File(tmp);
    if (actualDigest.toLowerCase() !== digestMatch[1].toLowerCase()) {
      throw new Error('yt-dlp 下載檔案的 SHA-256 驗證失敗');
    }
    if (process.platform !== 'win32') await fsp.chmod(tmp, 0o755);
    const stat = await fsp.stat(tmp);
    if (!stat.isFile() || stat.size < 100_000) throw new Error('下載的 yt-dlp 檔案不完整');
    const { stdout } = await execFileP(tmp, ['--version'], { windowsHide: true, env: spawnEnv() });
    if (String(stdout || '').trim() !== latest) throw new Error('下載的 yt-dlp 版本與發行版不符');
    await replaceFileSafely(tmp, userBinPath(), '.old');
    ytDlpStatus = { ...ytDlpStatus, current: latest };
    return { updated: true, from: current, to: latest };
  } catch (e) {
    ytDlpStatus = { ...ytDlpStatus, error: e.message };
    return { updated: false, error: e.message };
  } finally {
    await fsp.unlink(tmp).catch(() => {});
  }
}

function autoUpdateYtDlp() {
  if (!ytDlpUpdatePromise) {
    ytDlpUpdatePromise = performAutoUpdateYtDlp().finally(() => { ytDlpUpdatePromise = null; });
  }
  return ytDlpUpdatePromise;
}

// ---------- 媒體下載與快取 ----------
function cacheKey(url, kind, quality) {
  const h = crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
  const qualitySuffix = kind === 'video' ? `_q${quality || 1080}` : '';
  return `${kind}_${h}${qualitySuffix}`;
}

const FINAL_MEDIA_EXTENSIONS = new Set([
  '.aac', '.flac', '.m4a', '.mkv', '.mov', '.mp3', '.mp4', '.ogg', '.opus', '.wav', '.webm'
]);

function normalizeMediaRequest(url, kind, quality) {
  if (kind !== 'audio' && kind !== 'video') throw new Error('媒體類型必須是 audio 或 video');
  if (typeof url !== 'string' || url.length === 0 || url.length > 4096) throw new Error('請輸入有效的 YouTube 網址');
  let parsed;
  try { parsed = new URL(url.trim()); }
  catch { throw new Error('請輸入有效的 YouTube 網址'); }
  const host = parsed.hostname.toLowerCase();
  const isYouTube = host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com') ||
    host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com');
  if (parsed.protocol !== 'https:' || !isYouTube || parsed.username || parsed.password) {
    throw new Error('請輸入有效的 HTTPS YouTube 網址');
  }
  let normalizedQuality = 1080;
  if (kind === 'video' && quality != null) {
    normalizedQuality = Number(quality);
    if (!Number.isFinite(normalizedQuality) || !Number.isInteger(normalizedQuality) || normalizedQuality < 144 || normalizedQuality > 2160) {
      throw new Error('影片畫質必須是 144 到 2160 的整數');
    }
  }
  return { url: parsed.href, kind, quality: normalizedQuality };
}

function sanitizeMediaTitle(value) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 128);
}

function stripWorshipTitleNoise(value) {
  const noise = '(?:(?:\\bofficial(?:\\s+(?:music\\s+)?video|\\s+mv|\\s+audio)?\\b|\\blyrics?\\b|\\blyric\\s+video\\b|\\bmusic\\s+video\\b|\\bmv\\b|\\bm\\/v\\b|\\blive(?:\\s+(?:session|version|worship))?\\b|\\b4k\\b|\\bhd\\b)|中英字幕|中文字幕|動態歌詞|歌詞版(?:mv)?|官方(?:動態)?歌詞(?:版)?(?:mv)?|官方(?:音樂)?(?:錄影帶|影片|mv|版)?|現場版)';
  let title = sanitizeMediaTitle(value);
  if (!title) return '';
  title = title
    .replace(new RegExp(`[\\[(（【《][^\\]\\)）】》]{0,80}${noise}[^\\]\\)）】》]{0,80}[\\]\\)）】》]`, 'gi'), ' ')
    .replace(/^[【\[][^】\]]{0,40}(?:敬拜|讚美|詩歌)[^】\]]{0,40}[】\]]\s*/i, '')
    .replace(new RegExp(`\\s*(?:[-–—―－|｜／/]\\s*)?${noise}(?:\\s+${noise})*\\s*$`, 'i'), '')
    .replace(/\s+(?:album|專輯)\s*$/i, '')
    .replace(/^\s*[-–—―－|｜／/]+|[-–—―－|｜／/]+\s*$/g, ' ')
    .replace(/^[【《\[(（]\s*([^】》\])）]+)\s*[】》\])）]$/u, '$1');
  return sanitizeMediaTitle(title);
}

function worshipTitleIdentity(value) {
  return stripWorshipTitleNoise(value)
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function worshipMetadataPart(value, knownValues) {
  let residual = worshipTitleIdentity(value);
  if (!residual) return true;
  for (const knownValue of knownValues) {
    const known = worshipTitleIdentity(knownValue);
    if (known.length >= 2 && residual.includes(known)) residual = residual.split(known).join('');
    for (const token of known.match(/\p{Script=Han}{3,}/gu) || []) {
      if (residual.includes(token)) residual = residual.split(token).join('');
    }
  }
  residual = residual
    .replace(/(?:album|專輯|music|official|channel|頻道|records?|worship|敬拜|讚美)/gu, '')
    .replace(/\d+$/u, '');
  return residual.length === 0;
}

function inferWorshipSongTitle(metadata) {
  const source = metadata && typeof metadata === 'object' ? metadata : {};
  const track = stripWorshipTitleNoise(source.track);
  if (track) return { title: track, confident: true };

  let title = stripWorshipTitleNoise(source.title);
  if (!title) return { title: '', confident: false };
  const knownValues = [source.artist, source.album, source.uploader, source.channel, source.authorName]
    .map((item) => sanitizeMediaTitle(item))
    .filter(Boolean);
  for (const knownValue of knownValues) {
    for (const token of knownValue.match(/\p{Script=Han}{3,}/gu) || []) {
      const index = title.indexOf(token);
      if (index <= 0) continue;
      const suffix = title.slice(index);
      if (/(?:專輯|album|官方頻道|official\s+channel)/iu.test(suffix)) {
        title = stripWorshipTitleNoise(title.slice(0, index));
      }
    }
  }

  const hanRuns = [...title.matchAll(/\p{Script=Han}{2,16}/gu)];
  if (hanRuns.length >= 2 && hanRuns[0].index === 0) {
    const firstEnd = hanRuns[0][0].length;
    const between = title.slice(firstEnd, hanRuns[1].index);
    const afterSecond = title.slice(hanRuns[1].index + hanRuns[1][0].length);
    if (/[A-Za-z]/.test(between) && /[A-Za-z]/.test(afterSecond)) {
      return { title: hanRuns[0][0], confident: true };
    }
  }

  const parts = title
    .split(/\s+[-–—―－]\s+|\s*[|｜]\s*|\s+[／/]\s+/u)
    .map((part) => stripWorshipTitleNoise(part))
    .filter(Boolean);
  if (parts.length <= 1) return { title, confident: true };

  const remaining = parts.filter((part) => !worshipMetadataPart(part, knownValues));
  if (remaining.length === 1 && remaining.length < parts.length) {
    return { title: remaining[0], confident: true };
  }
  if (remaining.length && remaining.length < parts.length) {
    return { title: sanitizeMediaTitle(remaining.join(' – ')), confident: false };
  }
  return { title, confident: false };
}

function parseYtDlpWorshipMetadata(output) {
  const text = String(output || '').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === 'string') return { title: sanitizeMediaTitle(parsed) };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return {
      title: sanitizeMediaTitle(parsed.title),
      track: sanitizeMediaTitle(parsed.track),
      artist: sanitizeMediaTitle(parsed.artist),
      album: sanitizeMediaTitle(parsed.album),
      uploader: sanitizeMediaTitle(parsed.uploader),
      channel: sanitizeMediaTitle(parsed.channel)
    };
  } catch {
    return { title: sanitizeMediaTitle(text) };
  }
}

async function fetchYtDlpWorshipMetadata(url) {
  const { stdout } = await execFileP(resolveYtDlpPath(), [
    '--no-cache-dir',
    '--no-playlist',
    '--skip-download',
    '--no-warnings',
    '--socket-timeout', '10',
    '--extractor-retries', '1',
    '--print', '%(.{title,track,artist,album,uploader,channel})j',
    '--', url
  ], {
    windowsHide: true,
    env: spawnEnv(),
    timeout: YOUTUBE_METADATA_TIMEOUT_MS,
    maxBuffer: 512 * 1024
  });
  return parseYtDlpWorshipMetadata(stdout);
}

async function fetchYouTubeMetadata(value) {
  const url = normalizeMediaRequest(value, 'video').url;
  const oEmbedUrl = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`;
  let oEmbedMetadata = {};
  try {
    const metadata = await httpGetJson(oEmbedUrl, YOUTUBE_OEMBED_TIMEOUT_MS);
    oEmbedMetadata = {
      title: sanitizeMediaTitle(metadata && metadata.title),
      authorName: sanitizeMediaTitle(metadata && metadata.author_name)
    };
  } catch {}

  const quickCandidate = inferWorshipSongTitle(oEmbedMetadata);
  if (quickCandidate.title && quickCandidate.confident) return { title: quickCandidate.title, url };

  let detailedMetadata = {};
  try {
    detailedMetadata = await fetchYtDlpWorshipMetadata(url);
  } catch {}

  const detailedCandidate = inferWorshipSongTitle({
    ...oEmbedMetadata,
    ...detailedMetadata,
    title: detailedMetadata.title || oEmbedMetadata.title,
    authorName: oEmbedMetadata.authorName
  });
  const title = detailedCandidate.title || quickCandidate.title;
  if (title) return { title, url };
  throw new Error('無法取得 YouTube 影片名稱，請手動輸入公告歌名');
}

function isIncompleteCacheName(name) {
  return /\.(?:part|ytdl|tmp|temp|download)(?:\.|$)/i.test(name) || /\.f\d+\.[^.]+(?:\.part)?$/i.test(name);
}

// 只回傳非空的最終媒體檔；順便移除中斷下載留下的片段。
function findCachedFile(url, kind, quality) {
  const base = cacheKey(url, kind, quality) + '.';
  try {
    const completed = [];
    for (const name of fs.readdirSync(CACHE_DIR())) {
      if (!name.startsWith(base)) continue;
      if (name.includes('.visual-only.') || name.includes('.audio-only.')) continue;
      const filePath = path.join(CACHE_DIR(), name);
      let stat;
      try { stat = fs.statSync(filePath); } catch { continue; }
      const valid = stat.isFile() && stat.size > 0 && !isIncompleteCacheName(name) && FINAL_MEDIA_EXTENSIONS.has(path.extname(name).toLowerCase());
      if (!valid) continue;
      completed.push({ filePath, mtimeMs: stat.mtimeMs });
    }
    completed.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return completed.length ? completed[0].filePath : null;
  } catch { return null; }
}
function fileUrl(p) { return pathToFileURL(p).href; }

const inflight = new Map(); // cacheKey -> Promise<path>
const visualOnlyInflight = new Map(); // 原始影片路徑 -> Promise<無音軌影片路徑>
const audioOnlyInflight = new Map(); // 原始影片路徑 -> Promise<AAC 音軌路徑>

function ytDlpDownloadArgs(url, kind, quality, outputTemplate, ffmpegDir) {
  const retry = [
    '--retries', '20',
    '--fragment-retries', '20',
    '--extractor-retries', '3',
    '--retry-sleep', 'fragment:exp=1:20'
  ];
  const common = [
    '--no-cache-dir',
    '--no-playlist',
    '--newline',
    '--progress', '--no-simulate',
    '--output-na-placeholder', 'null',
    '--print', 'before_dl:__LINGXIU_FORMATS__%(requested_formats)j',
    '--no-quiet',
    '--progress-template', 'download:__LINGXIU_PROGRESS__{"format_id":%(info.format_id)j,"downloaded":%(progress.downloaded_bytes)j,"total":%(progress.total_bytes)j,"estimate":%(progress.total_bytes_estimate)j,"fragment_index":%(progress.fragment_index)j,"fragment_count":%(progress.fragment_count)j,"status":%(progress.status)j}',
    '--socket-timeout', '20',
    '--force-ipv4',
    '--extractor-args', 'youtube:player_client=web_embedded,default',
    ...retry
  ];
  if (kind === 'video') {
    const maxHeight = quality || 1080;
    const ffmpegArgs = ffmpegDir ? ['--ffmpeg-location', ffmpegDir] : [];
    return [
      '-f', `bestvideo[height<=${maxHeight}]+bestaudio/best[height<=${maxHeight}]/best`,
      '--merge-output-format', 'mp4',
      ...common,
      ...ffmpegArgs,
      '-o', outputTemplate,
      '--', url
    ];
  }
  return ['-f', 'bestaudio[ext=m4a]/bestaudio/best', ...common, '-o', outputTemplate, '--', url];
}

function isYtDlpForbiddenError(error) {
  const message = String(error && error.message ? error.message : error || '');
  return /\bHTTP Error 403\b|\b403:\s*Forbidden\b|\b403 Forbidden\b/i.test(message);
}

function ytDlpForbiddenMessage(error, updateResult, retriedAfterUpdate = false) {
  const base = String(error && error.message ? error.message : error || 'YouTube 回傳 403 Forbidden');
  let detail = '這是 YouTube 拒絕媒體下載請求（HTTP 403），不是 macOS 軟體更新檔下載失敗。yt-dlp 已是最新版本。';
  if (updateResult && updateResult.updated) {
    detail = `這是 YouTube 拒絕媒體下載請求（HTTP 403），不是 macOS 軟體更新檔下載失敗。已自動更新 yt-dlp 至 ${updateResult.to} 後重試，仍被 YouTube 拒絕。`;
  } else if (updateResult && updateResult.error) {
    detail = `這是 YouTube 拒絕媒體下載請求（HTTP 403），不是 macOS 軟體更新檔下載失敗。嘗試自動更新 yt-dlp 失敗：${updateResult.error}。`;
  } else if (retriedAfterUpdate) {
    detail = '這是 YouTube 拒絕媒體下載請求（HTTP 403），不是 macOS 軟體更新檔下載失敗。已重新嘗試下載，仍被 YouTube 拒絕。';
  }
  return new Error(`${base}\n${detail}請稍後再試，或先降低敬拜影片畫質。`);
}

async function waitForPendingYtDlpUpdate() {
  const pending = ytDlpUpdatePromise;
  return pending ? pending.catch(() => null) : null;
}

function cleanIncompleteFilesForKey(key) {
  const prefix = key + '.';
  try {
    for (const name of fs.readdirSync(CACHE_DIR())) {
      if (!name.startsWith(prefix)) continue;
      const filePath = path.join(CACHE_DIR(), name);
      let stat;
      try { stat = fs.statSync(filePath); } catch { continue; }
      if (stat.isFile() && (stat.size === 0 || isIncompleteCacheName(name) || !FINAL_MEDIA_EXTENSIONS.has(path.extname(name).toLowerCase()))) {
        try { fs.unlinkSync(filePath); } catch {}
      }
    }
  } catch {}
}

function sendProgress(kind, percent, phase, request = {}) {
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.webContents.send('media:progress', { kind, percent, phase, ...request });
}

function ytDlpProgressPhase(output) {
  const text = String(output || '');
  if (/\[Merger\]|\[ExtractAudio\]/.test(text)) return 'merge';
  if (/\[download\]\s+Destination:|\[info\].*Downloading\s+\d+\s+format\(s\)/.test(text)) return 'download';
  if (/\[info\]\s+Testing format|Checking format/i.test(text)) return 'check';
  if (/\[youtube\].*(Extracting URL|Downloading webpage|Downloading .*client config|Downloading player|player API JSON|Solving JS challenges)/i.test(text)) {
    return 'extract';
  }
  return '';
}

function downloadMedia(url, kind, quality, downloadQuality = quality, progress = null) {
  return new Promise((resolve, reject) => {
    const key = cacheKey(url, kind, quality);
    const tmpl = path.join(CACHE_DIR(), `${key}.%(ext)s`);
    const ffmpegName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    const ffmpegDir = fs.existsSync(path.join(bundledBinDir(), ffmpegName)) ? bundledBinDir() : '';
    const args = ytDlpDownloadArgs(url, kind, downloadQuality, tmpl, ffmpegDir);

    const usingFallbackQuality = kind === 'video' && downloadQuality !== quality;
    const reporter = progress || new DownloadProgress((percent, phase, details) => sendProgress(kind, percent, phase, { ...details, url, quality }));
    reporter.emit(0, usingFallbackQuality ? 'fallback720' : 'prepare');
    const child = spawn(resolveYtDlpPath(), args, { windowsHide: true, env: spawnEnv() });
    let stderr = '';
    let settled = false;
    child.stdout.on('data', (data) => reporter.consume(data, 'stdout'));
    child.stderr.on('data', (data) => {
      stderr = (stderr + String(data)).slice(-64 * 1024);
      reporter.consume(data, 'stderr');
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanIncompleteFilesForKey(key);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanIncompleteFilesForKey(key);
      const out = findCachedFile(url, kind, quality);
      reporter.flush();
      if (code === 0 && out) { reporter.emit(100, 'done'); resolve(out); }
      else reject(new Error(stderr.split(/\r?\n/).filter(Boolean).pop() || (`yt-dlp 下載失敗（代碼 ${code}）`)));
    });
  });
}

async function downloadMediaWithRecovery(url, kind, quality) {
  const requestId = crypto.randomUUID();
  const progress = new DownloadProgress((percent, phase, details) => sendProgress(kind, percent, phase, { ...details, url, quality, requestId }));
  try {
    return await downloadMedia(url, kind, quality, quality, progress);
  } catch (error) {
    let retryQuality = quality;
    if (kind === 'video' && Number(quality) > VIDEO_FALLBACK_QUALITY) {
      try {
        return await downloadMedia(url, kind, quality, VIDEO_FALLBACK_QUALITY, progress);
      } catch (fallbackError) {
        if (isYtDlpForbiddenError(fallbackError)) {
          error = fallbackError;
          retryQuality = VIDEO_FALLBACK_QUALITY;
        } else if (!isYtDlpForbiddenError(error)) {
          throw fallbackError;
        }
      }
    }
    if (!isYtDlpForbiddenError(error)) throw error;
    progress.emit(0, 'update');
    const updateResult = await autoUpdateYtDlp();
    if (!updateResult || !updateResult.updated) throw ytDlpForbiddenMessage(error, updateResult);
    progress.emit(0, 'retry');
    try {
      return await downloadMedia(url, kind, quality, retryQuality, progress);
    } catch (retryError) {
      if (isYtDlpForbiddenError(retryError)) throw ytDlpForbiddenMessage(retryError, updateResult, true);
      throw retryError;
    }
  }
}

async function ensureMedia(url, kind, quality) {
  ({ url, kind, quality } = normalizeMediaRequest(url, kind, quality));
  await fsp.mkdir(CACHE_DIR(), { recursive: true });
  const key = cacheKey(url, kind, quality);
  if (inflight.has(key)) return inflight.get(key);
  const out = findCachedFile(url, kind, quality);
  if (out) {
    fsp.utimes(out, new Date(), new Date()).catch(() => {}); // 以 mtime 記錄最後使用時間。
    return out;
  }
  cleanIncompleteFilesForKey(key);
  const p = (async () => {
    await waitForPendingYtDlpUpdate();
    return downloadMediaWithRecovery(url, kind, quality);
  })().catch((error) => {
    sendProgress(kind, 0, 'error', { url, quality });
    throw error;
  }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

async function ensureVisualOnlyVideo(sourcePath) {
  if (process.platform !== 'darwin') return sourcePath;
  const ext = path.extname(sourcePath).toLowerCase();
  if (!FINAL_MEDIA_EXTENSIONS.has(ext)) throw new Error('敬拜影片格式無法建立純畫面版本');
  const destination = sourcePath.slice(0, -ext.length) + `.visual-only${ext}`;
  try {
    const stat = await fsp.stat(destination);
    if (stat.isFile() && stat.size > 0) return destination;
  } catch {}
  if (visualOnlyInflight.has(sourcePath)) return visualOnlyInflight.get(sourcePath);

  const operation = (async () => {
    const ffmpegPath = path.join(bundledBinDir(), 'ffmpeg');
    if (!fs.existsSync(ffmpegPath)) throw new Error('找不到 macOS 影片處理工具');
    const temporary = sourcePath.slice(0, -ext.length) + `.visual-only.tmp${ext}`;
    await fsp.unlink(temporary).catch(() => {});
    try {
      const args = [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', sourcePath,
        '-map', '0:v:0', '-c:v', 'copy', '-an'
      ];
      if (['.mp4', '.mov', '.m4v'].includes(ext)) args.push('-movflags', '+faststart');
      args.push(temporary);
      await execFileP(ffmpegPath, args, {
        windowsHide: true,
        env: spawnEnv(),
        timeout: 120_000,
        maxBuffer: 2 * 1024 * 1024
      });
      const stat = await fsp.stat(temporary);
      if (!stat.isFile() || stat.size === 0) throw new Error('純畫面影片輸出為空');
      await fsp.rename(temporary, destination);
      return destination;
    } finally {
      await fsp.unlink(temporary).catch(() => {});
    }
  })().finally(() => visualOnlyInflight.delete(sourcePath));
  visualOnlyInflight.set(sourcePath, operation);
  return operation;
}

async function ensureAudioOnlyTrack(sourcePath) {
  if (process.platform !== 'darwin') return sourcePath;
  const ext = path.extname(sourcePath).toLowerCase();
  if (!FINAL_MEDIA_EXTENSIONS.has(ext)) throw new Error('敬拜影片格式無法建立音訊版本');
  const destination = sourcePath.slice(0, -ext.length) + '.audio-only.m4a';
  try {
    const stat = await fsp.stat(destination);
    if (stat.isFile() && stat.size > 0) return destination;
  } catch {}
  if (audioOnlyInflight.has(sourcePath)) return audioOnlyInflight.get(sourcePath);

  const operation = (async () => {
    const ffmpegPath = path.join(bundledBinDir(), 'ffmpeg');
    if (!fs.existsSync(ffmpegPath)) throw new Error('找不到 macOS 音訊處理工具');
    const temporary = sourcePath.slice(0, -ext.length) + '.audio-only.tmp.m4a';
    await fsp.unlink(temporary).catch(() => {});
    try {
      await execFileP(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', sourcePath,
        '-map', '0:a:0',
        '-vn',
        '-c:a', 'aac',
        '-b:a', '160k',
        '-movflags', '+faststart',
        temporary
      ], {
        windowsHide: true,
        env: spawnEnv(),
        timeout: 120_000,
        maxBuffer: 2 * 1024 * 1024
      });
      const stat = await fsp.stat(temporary);
      if (!stat.isFile() || stat.size === 0) throw new Error('音訊輸出為空');
      await fsp.rename(temporary, destination);
      return destination;
    } finally {
      await fsp.unlink(temporary).catch(() => {});
    }
  })().finally(() => audioOnlyInflight.delete(sourcePath));
  audioOnlyInflight.set(sourcePath, operation);
  return operation;
}

// ---------- 快取管理 ----------
async function cacheSize() {
  try {
    const files = await fsp.readdir(CACHE_DIR());
    let total = 0;
    for (const f of files) {
      try { total += (await fsp.stat(path.join(CACHE_DIR(), f))).size; } catch {}
    }
    return total;
  } catch { return 0; }
}
async function cleanCache(keepDays) {
  const result = { removed: 0, freed: 0 };
  let files;
  try { files = await fsp.readdir(CACHE_DIR()); } catch { return result; }
  const cfg = await readConfig();
  const keepPrefixes = [];
  if (cfg.musicUrl) {
    try { keepPrefixes.push(cacheKey(normalizeMediaRequest(cfg.musicUrl, 'audio').url, 'audio') + '.'); } catch {}
  }
  const scheduled = Object.entries(cfg.worshipByDate || {}).filter(([day]) => day >= DevotionalDate.dateKey()).map(([, song]) => song.worshipUrl);
  for (const url of new Set([cfg.worshipUrl, ...scheduled].filter(Boolean))) {
    try {
      const request = normalizeMediaRequest(url, 'video', cfg.videoQuality);
      keepPrefixes.push(cacheKey(request.url, request.kind, request.quality) + '.');
    } catch {}
  }
  const now = Date.now();
  const cutoff = keepDays > 0 ? now - keepDays * 86400000 : now + 1; // keepDays <= 0 代表全部過期。
  for (const f of files) {
    const fp = path.join(CACHE_DIR(), f);
    try {
      const st = await fsp.stat(fp);
      if (!st.isFile()) continue;
      const key = f.split('.')[0];
      if (inflight.has(key)) continue;
      const converting = [...visualOnlyInflight.keys(), ...audioOnlyInflight.keys()]
        .some((source) => path.parse(source).name === key);
      if (converting) continue;
      if (isIncompleteCacheName(f) || st.size === 0 || !FINAL_MEDIA_EXTENSIONS.has(path.extname(f).toLowerCase())) {
        await fsp.unlink(fp);
        result.removed++;
        result.freed += st.size;
        continue;
      }
      if (keepPrefixes.some((p) => f.startsWith(p))) continue;
      const lastUsed = st.mtimeMs;
      if (lastUsed < cutoff) {
        await fsp.unlink(fp);
        result.removed++;
        result.freed += st.size;
      }
    } catch {}
  }
  return result;
}

// ---------- 設定 ----------
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.prototype.toString.call(value) === '[object Object]';
}

function boundedString(value, fallback, maxLength) {
  return typeof value === 'string' ? value.slice(0, maxLength) : fallback;
}

function boundedInteger(value, fallback, min, max) {
  const number = Number(value);
  return Number.isInteger(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

const BACKGROUND_EXTENSIONS = new Set(['.bmp', '.gif', '.jpeg', '.jpg', '.png', '.webp']);

function isSafeBackgroundFileName(fileName) {
  return typeof fileName === 'string' && fileName.length <= 128 && path.basename(fileName) === fileName &&
    /^bg_\d+(?:_[a-f0-9]{8})?\.[a-z0-9]+$/i.test(fileName) && BACKGROUND_EXTENSIONS.has(path.extname(fileName).toLowerCase());
}

function safeBackgroundPath(fileName) {
  if (!isSafeBackgroundFileName(fileName)) return null;
  const directory = path.resolve(BG_DIR());
  const candidate = path.resolve(directory, fileName);
  const sameDirectory = process.platform === 'win32'
    ? path.dirname(candidate).toLowerCase() === directory.toLowerCase()
    : path.dirname(candidate) === directory;
  return sameDirectory ? candidate : null;
}

function sanitizeConfig(input) {
  if (!isPlainObject(input)) throw new Error('設定格式不正確');
  const value = { ...DEFAULT_CONFIG, ...input };
  const startCh = boundedInteger(value.scriptureStartCh, DEFAULT_CONFIG.scriptureStartCh, 1, 200);
  const startV = boundedInteger(value.scriptureStartV, DEFAULT_CONFIG.scriptureStartV, 1, 200);
  let endCh = boundedInteger(value.scriptureEndCh, DEFAULT_CONFIG.scriptureEndCh, 1, 200);
  let endV = boundedInteger(value.scriptureEndV, DEFAULT_CONFIG.scriptureEndV, 1, 200);
  if (endCh < startCh || (endCh === startCh && endV < startV)) {
    endCh = startCh;
    endV = startV;
  }
  const presets = Array.isArray(value.customWorshipPresets) ? value.customWorshipPresets.slice(0, 50).flatMap((item) => {
    if (!isPlainObject(item)) return [];
    try {
      const normalized = normalizeMediaRequest(boundedString(item.url, '', 4096), 'video').url;
      return [{ title: sanitizeMediaTitle(item.title) || '自訂敬拜影片', url: normalized }];
    } catch { return []; }
  }) : [];
  const worshipUrl = boundedString(value.worshipUrl || (value.useWorshipPreset && value.worshipPreset), '', 4096);
  const legacyPreset = presets.find((item) => item.url === worshipUrl);
  const worshipTitle = sanitizeMediaTitle(value.worshipTitleUrl === worshipUrl ? value.worshipTitle : legacyPreset && legacyPreset.title);
  let worshipTitleUrl = '';
  if (value.worshipTitleUrl) {
    try { worshipTitleUrl = normalizeMediaRequest(boundedString(value.worshipTitleUrl, '', 4096), 'video').url; }
    catch {}
  }
  if (worshipTitle) worshipTitleUrl = worshipUrl;
  const worshipStartSeconds = boundedInteger(value.worshipStartSeconds, 0, 0, 599999);
  const worshipEndSeconds = value.worshipEndSeconds == null ? null : boundedInteger(value.worshipEndSeconds, null, 0, 599999);
  const fadeSeconds = (number) => Number.isFinite(Number(number)) ? Math.max(0, Math.min(10, Number(number))) : 1;
  const worshipByDate = {};
  if (isPlainObject(value.worshipByDate)) {
    for (const day of Object.keys(value.worshipByDate).filter(DevotionalDate.isClassDay).sort().slice(-512)) {
      const song = value.worshipByDate[day];
      if (!isPlainObject(song)) continue;
      const url = boundedString(song.worshipUrl, '', 4096);
      const start = boundedInteger(song.worshipStartSeconds, 0, 0, 599999);
      const end = boundedInteger(song.worshipEndSeconds, null, 0, 599999);
      worshipByDate[day] = {
        worshipUrl: url, worshipTitleUrl: url,
        worshipTitle: sanitizeMediaTitle(song.worshipTitleUrl === url ? song.worshipTitle : ''),
        worshipStartSeconds: start, worshipEndSeconds: end > start ? end : null,
        worshipFadeInSeconds: fadeSeconds(song.worshipFadeInSeconds), worshipFadeOutSeconds: fadeSeconds(song.worshipFadeOutSeconds)
      };
    }
  }
  const backgroundFile = isSafeBackgroundFileName(value.backgroundFile) ? value.backgroundFile : '';
  const frame = value.photoFrame;
  const photoFrame = backgroundFile && isPlainObject(frame) && frame.file === backgroundFile
    ? { file: backgroundFile, x: Number.isFinite(frame.x) ? Math.max(0, Math.min(1, frame.x)) : .5,
        y: Number.isFinite(frame.y) ? Math.max(0, Math.min(1, frame.y)) : 0, whole: frame.whole === true }
    : null;
  const book = Object.prototype.hasOwnProperty.call(BIBLE_GATEWAY_BOOKS, value.scriptureBook)
    ? value.scriptureBook : DEFAULT_CONFIG.scriptureBook;
  const volume = Number(value.musicVolume);
  const videoQuality = boundedInteger(value.videoQuality, DEFAULT_CONFIG.videoQuality, 144, 2160);
  const fillMode = ['blur', 'contain', 'cover'].includes(value.fillMode) ? value.fillMode : DEFAULT_CONFIG.fillMode;
  return {
    title1: boundedString(value.title1, DEFAULT_CONFIG.title1, 200),
    title2: boundedString(value.title2, DEFAULT_CONFIG.title2, 200),
    title3: boundedString(value.title3, DEFAULT_CONFIG.title3, 200),
    scriptureLabel: boundedString(value.scriptureLabel, DEFAULT_CONFIG.scriptureLabel, 100),
    scriptureBook: book,
    scriptureDateKey: /^\d{4}-\d{2}-\d{2}$/.test(String(value.scriptureDateKey || '')) ? value.scriptureDateKey : '',
    scriptureStartCh: startCh,
    scriptureStartV: startV,
    scriptureEndCh: endCh,
    scriptureEndV: endV,
    readingExtra: boundedString(value.readingExtra, DEFAULT_CONFIG.readingExtra, 8000),
    coverMaterialAuto: value.coverMaterialAuto !== false,
    dateAuto: value.dateAuto !== false,
    dateManual: boundedString(value.dateManual, '', 32),
    backgroundFile,
    photoFrame,
    fillMode,
    musicUrl: boundedString(value.musicUrl, '', 4096),
    worshipUrl, worshipByDate,
    worshipStartSeconds,
    worshipEndSeconds: worshipEndSeconds !== null && worshipEndSeconds > worshipStartSeconds ? worshipEndSeconds : null,
    worshipFadeInSeconds: fadeSeconds(value.worshipFadeInSeconds),
    worshipFadeOutSeconds: fadeSeconds(value.worshipFadeOutSeconds),
    worshipTitle,
    worshipTitleUrl,
    musicVolume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : DEFAULT_CONFIG.musicVolume,
    autoPlayMusic: value.autoPlayMusic !== false,
    preventLeftArrowWorship: value.preventLeftArrowWorship !== false,
    videoQuality,
    pinToolbar: value.pinToolbar === true,
    preparationTime: DevotionalDate.preparationTime(value.preparationTime),
    cacheKeepDays: boundedInteger(value.cacheKeepDays, DEFAULT_CONFIG.cacheKeepDays, 0, 3650),
    fontFamily: boundedString(value.fontFamily, DEFAULT_CONFIG.fontFamily, 100),
    zoomUrl: boundedString(value.zoomUrl, DEFAULT_CONFIG.zoomUrl, 4096),
    scheduleEnabled: value.scheduleEnabled !== false,
    scheduleUrl: boundedString(value.scheduleUrl, DEFAULT_CONFIG.scheduleUrl, 4096)
  };
}

function normalizeBibleRef(value) {
  if (!isPlainObject(value)) throw new Error('經文範圍格式不正確');
  const book = boundedString(value.book, '', 32);
  if (!Object.prototype.hasOwnProperty.call(BIBLE_GATEWAY_BOOKS, book)) throw new Error('不支援的聖經書卷');
  const startCh = boundedInteger(value.startCh, NaN, 1, 200);
  const startV = boundedInteger(value.startV, NaN, 1, 200);
  const endCh = boundedInteger(value.endCh, NaN, 1, 200);
  const endV = boundedInteger(value.endV, NaN, 1, 200);
  if (![startCh, startV, endCh, endV].every(Number.isFinite)) throw new Error('經文章節必須是 1 到 200 的整數');
  if (endCh < startCh || (endCh === startCh && endV < startV)) throw new Error('經文結束位置不可早於開始位置');
  return { book, startCh, startV, endCh, endV };
}

function normalizeScheduleUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('試算表網址格式不正確');
  const parsed = parseHttpsUrl(value);
  if (parsed.hostname.toLowerCase() !== 'docs.google.com' || !sheetCsvUrl(parsed.href)) throw new Error('請使用 Google 試算表網址');
  return parsed.href;
}

async function readConfigFile() {
  for (const filePath of [CONFIG_PATH(), CONFIG_PATH() + '.bak']) {
    try { return sanitizeConfig(JSON.parse(await fsp.readFile(filePath, 'utf-8'))); }
    catch {}
  }
  return sanitizeConfig({ ...DEFAULT_CONFIG });
}

let configWriteQueue = null;
let pendingSettings = null;
let settingsWriteFailed = false;

async function readConfig() {
  await configWriteQueue;
  return readConfigFile();
}

function queueConfigChange(change) {
  const operation = (configWriteQueue || Promise.resolve()).then(change);
  const settled = operation.then(clear, clear);
  configWriteQueue = settled;
  function clear() {
    if (configWriteQueue === settled) configWriteQueue = null;
  }
  return operation;
}

async function writeConfigFile(cfg) {
  const serialized = JSON.stringify(cfg, null, 2);
  if (Buffer.byteLength(serialized, 'utf8') > 512 * 1024) throw new Error('設定內容過大');
  await fsp.mkdir(USER_DATA(), { recursive: true });
  const tempPath = CONFIG_PATH() + `.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let handle;
  try {
    handle = await fsp.open(tempPath, 'w', 0o600);
    await handle.writeFile(serialized, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await replaceFileSafely(tempPath, CONFIG_PATH(), '.bak');
    await fsp.unlink(CONFIG_PATH() + '.bak').catch(() => {});
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fsp.unlink(tempPath).catch(() => {});
  }
}

// Keep recent edits in the main process, even when the projection window closes.
function writeConfig(cfg) {
  if (pendingSettings) {
    pendingSettings.cfg = cfg;
    return pendingSettings.promise;
  }
  const batch = { cfg };
  pendingSettings = batch;
  batch.promise = queueConfigChange(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    pendingSettings = null;
    const current = await readConfigFile();
    // Background files are replaced and retired exclusively by saveBackgroundImage.
    const next = sanitizeConfig({ ...batch.cfg, backgroundFile: current.backgroundFile });
    await writeConfigFile(next);
    DevotionalDate.configure(next.preparationTime);
    sendHostScriptureConfig(next);
  });
  return batch.promise;
}

function saveBackgroundImage(srcPath) {
  return queueConfigChange(async () => {
    if (typeof srcPath !== 'string' || !srcPath.length || srcPath.length > 32_768 || !path.isAbsolute(srcPath)) {
      throw new Error('背景圖片路徑不正確');
    }
    const source = await fsp.realpath(srcPath);
    const stat = await fsp.stat(source);
    const ext = path.extname(source).toLowerCase();
    if (!stat.isFile() || stat.size === 0 || stat.size > 50 * 1024 * 1024 || !BACKGROUND_EXTENSIONS.has(ext)) {
      throw new Error('背景圖片格式或大小不符合限制');
    }
    const current = await readConfigFile();
    const name = `bg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
    const destination = safeBackgroundPath(name);
    if (!destination) throw new Error('無法建立安全的背景圖片路徑');
    await fsp.mkdir(BG_DIR(), { recursive: true });
    try {
      await fsp.copyFile(source, destination);
      await writeConfigFile({ ...current, backgroundFile: name });
    } catch (error) {
      await fsp.unlink(destination).catch(() => {});
      throw error;
    }
    const previous = safeBackgroundPath(current.backgroundFile);
    if (previous && previous !== destination) await fsp.unlink(previous).catch(() => {});
    return { fileName: name, url: bgFileUrl(name) };
  });
}

function bgFileUrl(fileName) {
  const filePath = safeBackgroundPath(fileName);
  if (!filePath || !fs.existsSync(filePath)) return '';
  const url = pathToFileURL(filePath);
  url.searchParams.set('t', String(Date.now()));
  return url.href;
}

// ---------- IPC ----------
const RENDERER_ENTRY_PATH = path.resolve(__dirname, 'renderer', 'index.html');
const HOST_ENTRY_PATH = path.resolve(__dirname, 'host', 'index.html');

function sameFilePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function pathInside(parentPath, candidatePath) {
  const relative = path.relative(parentPath, candidatePath);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

async function normalizeNativeAudioCommand(request) {
  if (!isPlainObject(request)) throw new Error('原生音訊指令格式不正確');
  const action = String(request.action || '');
  const channel = String(request.channel || '');
  if (!['load', 'play', 'pause', 'seek', 'volume', 'stop'].includes(action)) {
    throw new Error('原生音訊動作不正確');
  }
  if (!['music', 'worship'].includes(channel)) throw new Error('原生音訊頻道不正確');

  const command = { action, channel };
  if (action === 'load') {
    let parsed;
    try { parsed = new URL(String(request.source || '')); }
    catch { throw new Error('原生音訊來源不正確'); }
    if (parsed.protocol !== 'file:') throw new Error('原生音訊只允許本機快取檔案');
    const sourcePath = await fsp.realpath(fileURLToPath(parsed));
    const cachePath = await fsp.realpath(CACHE_DIR());
    const stat = await fsp.stat(sourcePath);
    if (!stat.isFile() || (!sameFilePath(sourcePath, cachePath) && !pathInside(cachePath, sourcePath))) {
      throw new Error('原生音訊來源不在媒體快取內');
    }
    command.path = sourcePath;
    command.loop = request.loop === true;
    command.autoplay = request.autoplay !== false;
  }
  if (action === 'load' || action === 'volume') {
    const volume = Number(request.volume);
    if (!Number.isFinite(volume) || volume < 0 || volume > 1) throw new Error('原生音訊音量不正確');
    command.volume = volume;
  }
  if (action === 'load' || action === 'seek') {
    const position = Number(request.position || 0);
    if (!Number.isFinite(position) || position < 0 || position > 24 * 60 * 60) {
      throw new Error('原生音訊位置不正確');
    }
    command.position = position;
  }
  return command;
}

let nativeAudioCommandQueue = Promise.resolve();
let nativeAudioCommandGeneration = 0;
let nativeAudioPowerSaveBlockerId = null;
const nativeAudioPlaybackIntent = { music: false, worship: false };

function updateNativeAudioPowerSaveBlocker(platform = process.platform, blocker = powerSaveBlocker) {
  if (platform !== 'darwin') return false;
  const shouldPreventAppSuspension = nativeAudioPlaybackIntent.music || nativeAudioPlaybackIntent.worship;
  if (shouldPreventAppSuspension) {
    if (nativeAudioPowerSaveBlockerId === null && blocker && typeof blocker.start === 'function') {
      nativeAudioPowerSaveBlockerId = blocker.start('prevent-app-suspension');
    }
    return nativeAudioPowerSaveBlockerId !== null;
  }
  if (nativeAudioPowerSaveBlockerId !== null && blocker && typeof blocker.stop === 'function') {
    try { blocker.stop(nativeAudioPowerSaveBlockerId); }
    catch {}
  }
  nativeAudioPowerSaveBlockerId = null;
  return false;
}

function updateNativeAudioPlaybackIntent(command, result, platform = process.platform, blocker = powerSaveBlocker) {
  if (platform !== 'darwin' || !result || result.ok !== true || !command) return false;
  if (!['music', 'worship'].includes(command.channel)) return false;
  if (command.action === 'load') {
    nativeAudioPlaybackIntent[command.channel] = command.autoplay !== false;
  } else if (command.action === 'play') {
    nativeAudioPlaybackIntent[command.channel] = true;
  } else if (command.action === 'pause' || command.action === 'stop') {
    nativeAudioPlaybackIntent[command.channel] = false;
  } else {
    return false;
  }
  updateNativeAudioPowerSaveBlocker(platform, blocker);
  return true;
}

function resetNativeAudioPlaybackIntent(platform = process.platform, blocker = powerSaveBlocker) {
  nativeAudioPlaybackIntent.music = false;
  nativeAudioPlaybackIntent.worship = false;
  updateNativeAudioPowerSaveBlocker(platform, blocker);
}

function closeNativeAudio() {
  nativeAudioCommandGeneration++;
  resetNativeAudioPlaybackIntent();
  nativeMacAudio.close();
}

function enqueueNativeAudioCommand(request) {
  const generation = nativeAudioCommandGeneration;
  const result = nativeAudioCommandQueue.then(async () => {
    if (generation !== nativeAudioCommandGeneration) return { ok: false, cancelled: true };
    const command = await normalizeNativeAudioCommand(request);
    if (generation !== nativeAudioCommandGeneration) return { ok: false, cancelled: true };
    const sent = await nativeMacAudio.send(command);
    updateNativeAudioPlaybackIntent(command, sent);
    return sent;
  });
  nativeAudioCommandQueue = result.then(() => undefined, () => undefined);
  return result;
}

function isTrustedRendererUrl(value, expectedPath = RENDERER_ENTRY_PATH) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'file:' && sameFilePath(fileURLToPath(parsed), expectedPath);
  } catch { return false; }
}

function isTrustedIpcSender(event) {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false;
  if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) {
    return isTrustedRendererUrl(event.senderFrame.url, RENDERER_ENTRY_PATH);
  }
  if (hostWindow && !hostWindow.isDestroyed() && event.sender === hostWindow.webContents) {
    return isTrustedRendererUrl(event.senderFrame.url, HOST_ENTRY_PATH);
  }
  return false;
}

function trustedHandle(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedIpcSender(event)) throw new Error('拒絕不受信任的 IPC 呼叫');
    return handler(...args);
  });
}

function trustedOn(channel, handler) {
  ipcMain.on(channel, (event, ...args) => {
    if (!isTrustedIpcSender(event)) return;
    handler(event, ...args);
  });
}

function normalizeExternalUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) throw new Error('外部網址格式不正確');
  let parsed;
  try { parsed = new URL(value); }
  catch { throw new Error('外部網址格式不正確'); }
  if (!['https:', 'zoommtg:'].includes(parsed.protocol)) throw new Error('只允許開啟 HTTPS 或 Zoom 連結');
  if (parsed.username || parsed.password) throw new Error('外部網址不可包含帳號或密碼');
  if (parsed.protocol === 'zoommtg:') {
    const host = parsed.hostname.toLowerCase();
    if (host !== 'zoom.us' && !host.endsWith('.zoom.us')) throw new Error('Zoom 連結網域不正確');
  }
  return parsed.href;
}

async function openApprovedExternal(value) {
  const href = normalizeExternalUrl(value);
  await shell.openExternal(href);
  return href;
}

function fitAspectSize(maxWidth, maxHeight, aspect, preferredWidth) {
  const safeMaxWidth = Math.max(1, Math.floor(maxWidth));
  const safeMaxHeight = Math.max(1, Math.floor(maxHeight));
  let width = Math.min(safeMaxWidth, Math.max(1, Math.floor(preferredWidth || safeMaxWidth)));
  let height = Math.max(1, Math.round(width / aspect));
  if (height > safeMaxHeight) {
    height = safeMaxHeight;
    width = Math.max(1, Math.min(safeMaxWidth, Math.round(height * aspect)));
  }
  return { width, height };
}

function coverWindowMargin(area) {
  return Math.max(0, Math.min(40, Math.floor(area.width * 0.05), Math.floor(area.height * 0.05)));
}

function coverWindowPreferredWidth(area) {
  const safeWidth = Math.max(1, Math.floor(area.width));
  return safeWidth < 1280 ? Math.max(426, Math.floor(safeWidth * 0.75)) : 1280;
}

function coverWindowSizeForArea(area, preferredWidth = coverWindowPreferredWidth(area)) {
  const margin = coverWindowMargin(area);
  const maxWidth = Math.max(1, area.width - margin * 2);
  const maxHeight = Math.max(1, area.height - margin * 2);
  return fitAspectSize(maxWidth, maxHeight, 16 / 9, preferredWidth);
}

function coverWindowMinimumSize(area) {
  const targetWidth = Math.min(640, Math.max(426, Math.floor(Math.max(1, area.width) * 0.5)));
  return fitAspectSize(area.width, area.height, 16 / 9, targetWidth);
}

function hostWindowSizeForArea(area) {
  return {
    width: Math.min(area.width, Math.min(460, Math.max(320, Math.floor(area.width * 0.42)))),
    height: Math.min(Math.max(1, area.height - 24), 760, Math.max(HOST_MIN_HEIGHT, Math.floor(area.height * 0.88)))
  };
}

function insetWindowArea(area, margin) {
  const safeMargin = Math.max(0, Math.floor(margin || 0));
  return {
    x: Math.round(area.x + safeMargin),
    y: Math.round(area.y + safeMargin),
    width: Math.max(1, Math.floor(area.width - safeMargin * 2)),
    height: Math.max(1, Math.floor(area.height - safeMargin * 2))
  };
}

function clampSizeToArea(size, area) {
  return {
    width: Math.max(1, Math.min(Math.floor(size.width), Math.floor(area.width))),
    height: Math.max(1, Math.min(Math.floor(size.height), Math.floor(area.height)))
  };
}

function centeredYInArea(area, height) {
  return Math.round(area.y + Math.max(0, Math.floor((area.height - height) / 2)));
}

function rectsOverlap(first, second) {
  return first.x < second.x + second.width &&
    first.x + first.width > second.x &&
    first.y < second.y + second.height &&
    first.y + first.height > second.y;
}

function clampNumber(value, min, max) {
  return Math.min(Math.max(Math.round(value), min), Math.max(min, max));
}

function rectInsideArea(rect, area) {
  return rect.x >= area.x &&
    rect.y >= area.y &&
    rect.x + rect.width <= area.x + area.width &&
    rect.y + rect.height <= area.y + area.height;
}

function clampBoundsToArea(bounds, area) {
  const size = clampSizeToArea(bounds, area);
  return {
    x: clampNumber(bounds.x, area.x, area.x + area.width - size.width),
    y: clampNumber(bounds.y, area.y, area.y + area.height - size.height),
    width: size.width,
    height: size.height
  };
}

function movementDistance(first, second) {
  const dx = first.x - second.x;
  const dy = first.y - second.y;
  return dx * dx + dy * dy;
}

function bestBoundsCandidate(candidates, originalBounds, fixedBounds, area) {
  let best = null;
  for (const candidate of candidates) {
    if (!candidate || !rectInsideArea(candidate, area) || rectsOverlap(candidate, fixedBounds)) continue;
    if (!best || movementDistance(candidate, originalBounds) < movementDistance(best, originalBounds)) best = candidate;
  }
  return best;
}

function movedBoundsAroundFixed(area, targetBounds, fixedBounds, gap) {
  const size = clampSizeToArea(targetBounds, area);
  const minX = area.x;
  const maxX = area.x + area.width - size.width;
  const minY = area.y;
  const maxY = area.y + area.height - size.height;
  return bestBoundsCandidate([
    {
      x: fixedBounds.x + fixedBounds.width + gap,
      y: clampNumber(targetBounds.y, minY, maxY),
      width: size.width,
      height: size.height
    },
    {
      x: fixedBounds.x - gap - size.width,
      y: clampNumber(targetBounds.y, minY, maxY),
      width: size.width,
      height: size.height
    },
    {
      x: clampNumber(targetBounds.x, minX, maxX),
      y: fixedBounds.y + fixedBounds.height + gap,
      width: size.width,
      height: size.height
    },
    {
      x: clampNumber(targetBounds.x, minX, maxX),
      y: fixedBounds.y - gap - size.height,
      width: size.width,
      height: size.height
    }
  ], targetBounds, fixedBounds, area);
}

function resizedHostBoundsAroundFixed(area, targetBounds, fixedBounds, gap) {
  const minWidth = Math.min(320, area.width);
  const minHeight = Math.min(420, area.height);
  const slots = [
    {
      x: fixedBounds.x + fixedBounds.width + gap,
      y: area.y,
      width: area.x + area.width - (fixedBounds.x + fixedBounds.width + gap),
      height: area.height
    },
    {
      x: area.x,
      y: area.y,
      width: fixedBounds.x - gap - area.x,
      height: area.height
    },
    {
      x: area.x,
      y: fixedBounds.y + fixedBounds.height + gap,
      width: area.width,
      height: area.y + area.height - (fixedBounds.y + fixedBounds.height + gap)
    },
    {
      x: area.x,
      y: area.y,
      width: area.width,
      height: fixedBounds.y - gap - area.y
    }
  ];
  const candidates = slots.map((slot) => {
    if (slot.width < minWidth || slot.height < minHeight) return null;
    const width = Math.min(targetBounds.width, Math.floor(slot.width));
    const height = Math.min(targetBounds.height, Math.floor(slot.height));
    return {
      x: clampNumber(targetBounds.x, slot.x, slot.x + slot.width - width),
      y: clampNumber(targetBounds.y, slot.y, slot.y + slot.height - height),
      width,
      height
    };
  });
  return bestBoundsCandidate(candidates, targetBounds, fixedBounds, area);
}

function resizedCoverBoundsAroundFixed(area, targetBounds, fixedBounds, gap, coverAspect) {
  const safeAspect = Number.isFinite(coverAspect) && coverAspect > 0 ? coverAspect : 16 / 9;
  const slots = [
    {
      x: fixedBounds.x + fixedBounds.width + gap,
      y: area.y,
      width: area.x + area.width - (fixedBounds.x + fixedBounds.width + gap),
      height: area.height
    },
    {
      x: area.x,
      y: area.y,
      width: fixedBounds.x - gap - area.x,
      height: area.height
    },
    {
      x: area.x,
      y: fixedBounds.y + fixedBounds.height + gap,
      width: area.width,
      height: area.y + area.height - (fixedBounds.y + fixedBounds.height + gap)
    },
    {
      x: area.x,
      y: area.y,
      width: area.width,
      height: fixedBounds.y - gap - area.y
    }
  ];
  const candidates = slots.map((slot) => {
    if (slot.width < 1 || slot.height < 1) return null;
    const size = fitAspectSize(slot.width, slot.height, safeAspect, Math.min(targetBounds.width, slot.width));
    return {
      x: clampNumber(targetBounds.x, slot.x, slot.x + slot.width - size.width),
      y: clampNumber(targetBounds.y, slot.y, slot.y + slot.height - size.height),
      ...size
    };
  });
  return bestBoundsCandidate(candidates, targetBounds, fixedBounds, area);
}

function mainWindowPreferredSizeForDualArea(area, innerArea, aspect) {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9;
  if (safeAspect < 1) {
    return fitAspectSize(
      innerArea.width,
      innerArea.height,
      safeAspect,
      Math.round(innerArea.height * safeAspect)
    );
  }
  return clampSizeToArea(coverWindowSizeForArea(area), innerArea);
}

function dualWindowLayoutForArea(area, coverAspect = 16 / 9) {
  const margin = 12;
  const gap = 12;
  const inner = insetWindowArea(area, margin);
  let coverSize = mainWindowPreferredSizeForDualArea(area, inner, coverAspect);
  let hostSize = clampSizeToArea(hostWindowSizeForArea(area), inner);

  if (coverSize.width + gap + hostSize.width > inner.width) {
    const hostFloorWidth = Math.max(1, Math.min(320, hostSize.width, inner.width - gap - 1));
    const coverMaxWidth = Math.max(1, inner.width - gap - hostFloorWidth);
    coverSize = fitAspectSize(coverMaxWidth, inner.height, coverAspect, coverMaxWidth);
    hostSize = {
      width: Math.max(1, Math.min(hostFloorWidth, inner.width - gap - coverSize.width)),
      height: Math.min(hostSize.height, inner.height)
    };
  }

  const pairWidth = coverSize.width + gap + hostSize.width;
  const pairX = Math.round(inner.x + Math.max(0, Math.floor((inner.width - pairWidth) / 2)));

  let cover = {
    x: pairX,
    y: centeredYInArea(inner, coverSize.height),
    width: coverSize.width,
    height: coverSize.height
  };
  let host = {
    x: Math.round(pairX + coverSize.width + gap),
    y: inner.y,
    width: hostSize.width,
    height: hostSize.height
  };

  if (rectsOverlap(cover, host)) {
    const stackedCoverMaxHeight = Math.max(1, inner.height - gap - 1);
    coverSize = fitAspectSize(inner.width, stackedCoverMaxHeight, coverAspect, inner.width);
    hostSize = {
      width: Math.min(hostSize.width, inner.width),
      height: Math.max(1, Math.min(hostSize.height, inner.height - gap - coverSize.height))
    };
    cover = {
      x: inner.x,
      y: inner.y,
      width: coverSize.width,
      height: coverSize.height
    };
    host = {
      x: Math.round(inner.x + inner.width - hostSize.width),
      y: Math.round(inner.y + inner.height - hostSize.height),
      width: hostSize.width,
      height: hostSize.height
    };
  }

  return { cover, host };
}

function coordinatedWindowLayoutForState(area, coverBounds, hostBounds, driver = 'cover', coverAspect = 16 / 9) {
  const margin = 12;
  const gap = 12;
  const inner = insetWindowArea(area, margin);
  const coverInside = rectInsideArea(coverBounds, area);
  const hostInside = rectInsideArea(hostBounds, area);
  if (coverInside && hostInside && !rectsOverlap(coverBounds, hostBounds)) {
    return { cover: coverBounds, host: hostBounds };
  }

  const coverSize = fitAspectSize(inner.width, inner.height, coverAspect, coverBounds.width);
  const cover = coverInside ? coverBounds : clampBoundsToArea({ ...coverBounds, ...coverSize }, inner);
  const host = hostInside ? hostBounds : clampBoundsToArea(hostBounds, inner);
  if (!rectsOverlap(cover, host)) return { cover, host };

  const moveHost = driver !== 'host';
  const fixed = moveHost ? cover : host;
  const target = moveHost ? host : cover;
  const moved = movedBoundsAroundFixed(inner, target, fixed, gap);
  const resized = moved || (moveHost
    ? resizedHostBoundsAroundFixed(inner, target, fixed, gap)
    : resizedCoverBoundsAroundFixed(inner, target, fixed, gap, coverAspect));

  if (resized) {
    return moveHost ? { cover: fixed, host: resized } : { cover: resized, host: fixed };
  }

  return dualWindowLayoutForArea(area, coverAspect);
}

function centeredBounds(area, currentBounds, width, height) {
  const centerX = currentBounds.x + currentBounds.width / 2;
  const centerY = currentBounds.y + currentBounds.height / 2;
  const maxX = area.x + area.width - width;
  const maxY = area.y + area.height - height;
  return {
    x: Math.min(Math.max(Math.round(centerX - width / 2), area.x), Math.max(area.x, maxX)),
    y: Math.min(Math.max(Math.round(centerY - height / 2), area.y), Math.max(area.y, maxY)),
    width,
    height
  };
}

function setWindowMode(mode) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mode !== 'mobile' && mode !== 'wide') throw new Error('視窗模式必須是 mobile 或 wide');
  const current = pairMotion?.layout.cover || mainWindow.getBounds();
  const area = screen.getDisplayMatching(current).workArea;
  const mobile = mode === 'mobile';
  const aspect = mobile ? 9 / 16 : 16 / 9;
  const avoiding = usableWindow(hostWindow) && !manualWindowDrag;
  const hostBounds = avoiding && (pairMotion?.layout.host || hostWindow.getBounds());
  const preferred = avoiding && zoomAdjustment && sameBounds(current, zoomAdjustment.cover) &&
    sameBounds(hostBounds, zoomAdjustment.host) && sameBounds(area, zoomAdjustment.area) &&
    sameBounds(screen.getDisplayMatching(zoomAdjustment.host).workArea, zoomAdjustment.hostArea)
    ? zoomAdjustment.preferred : null;
  // Do not save a temporary gallery-constrained width as the next cover size.
  const bounds = preferred?.cover || current;
  if (mobile && bounds.width > bounds.height) lastWideBounds = bounds;
  const minimum = mobile ? { width: 320, height: 560 } : coverWindowMinimumSize(area);
  const preferredWidth = lastWideBounds?.width || Math.max(bounds.width, minimum.width);
  const size = mobile ? fitAspectSize(area.width, area.height, aspect, Math.round(area.height * aspect))
    : coverWindowSizeForArea(area, preferredWidth);
  const target = centeredBounds(area, bounds, size.width, size.height);
  // Odd portrait widths round the centre to half a point. Keep a round trip
  // from drifting one pixel on each return to the same landscape position.
  if (!mobile && lastWideBounds && Math.abs(target.x - lastWideBounds.x) <= 1 &&
      lastWideBounds.x >= area.x && lastWideBounds.x + size.width <= area.x + area.width) {
    target.x = lastWideBounds.x;
  }
  if (avoiding) {
    if (mainWindowAspectRatio === aspect) return;
    mainWindowAspectRatio = aspect;
    applyCoordinatedWindowLayout('cover', {
      cover: target,
      host: preferred?.host || hostBounds
    });
    return;
  }
  mainWindow.setMinimumSize(1, 1);
  mainWindowAspectRatio = aspect;
  mainWindow.setAspectRatio(aspect);
  mainWindow.setBounds(target, process.platform === 'darwin');
  mainWindow.setMinimumSize(Math.min(minimum.width, size.width), Math.min(minimum.height, size.height));
  if (typeof applyCoordinatedWindowLayout === 'function') applyCoordinatedWindowLayout('cover');
}

function normalizeWindowDragPoint(value) {
  if (!isPlainObject(value)) return null;
  const x = Number(value.x);
  const y = Number(value.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (Math.abs(x) > 100_000 || Math.abs(y) > 100_000) return null;
  return { x, y };
}

function startManualWindowDrag(point) {
  if (!['win32','darwin'].includes(process.platform) || !mainWindow || mainWindow.isDestroyed()) return;
  const normalized = normalizeWindowDragPoint(point);
  if (!normalized) return;
  const bounds = mainWindow.getBounds();
  manualWindowDrag = {
    lastPoint: normalized,
    width: bounds.width,
    height: bounds.height,
    aspectRatio: mainWindowAspectRatio
  };
}

function moveManualWindowDrag(point) {
  if (!manualWindowDrag || !mainWindow || mainWindow.isDestroyed()) return;
  const normalized = normalizeWindowDragPoint(point);
  if (!normalized) return;
  const dx = normalized.x - manualWindowDrag.lastPoint.x;
  const dy = normalized.y - manualWindowDrag.lastPoint.y;
  if (dx || dy) {
    const bounds = mainWindow.getBounds();
    if (process.platform === 'darwin') {
      mainWindow.setPosition(Math.round(bounds.x + dx), Math.round(bounds.y + dy), false);
      manualWindowDrag.lastPoint = normalized;
      return;
    }
    mainWindow.setAspectRatio(0);
    try {
      mainWindow.setBounds({
        x: Math.round(bounds.x + dx),
        y: Math.round(bounds.y + dy),
        width: manualWindowDrag.width,
        height: manualWindowDrag.height
      }, false);
    } finally {
      mainWindow.setAspectRatio(manualWindowDrag.aspectRatio);
    }
  }
  manualWindowDrag.lastPoint = normalized;
}

function finishManualWindowDrag() {
  manualWindowDrag = null;
  if (typeof scheduleCoordinatedWindowLayout === 'function') scheduleCoordinatedWindowLayout('cover');
}

let projectionStage = null;
let exitConfirmed = false;
function mayEndProjection(window) {
  if (exitConfirmed || !projectionStage?.locked || !window || window.isDestroyed()) return true;
  return dialog.showMessageBoxSync(window, {
    type: 'question', message: '聚會仍在進行，要關閉投影嗎？',
    buttons: ['繼續聚會', '關閉投影'], defaultId: 0, cancelId: 0
  }) === 1;
}
function registerIpc() {
  trustedHandle('stage:current', () => projectionStage);
  trustedOn('stage:state', (event, stage) => {
    if (event.sender !== mainWindow?.webContents || !isPlainObject(stage)) return;
    projectionStage = stage;
    appUpdates.setLive(Boolean(stage.locked || stage.step !== 'cover'));
    DevotionalDate.lock(stage.locked);
    if (hostWindow && !hostWindow.isDestroyed()) hostWindow.webContents.send('stage:state', stage);
  });
  trustedOn('stage:action', (event, action) => {
    if (updateInstallRequested || event.sender !== hostWindow?.webContents || !['retry', 'finish', 'reopen'].includes(action)) return;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('stage:action', action);
  });
  trustedOn('host:reading-arrow', (event, key) => {
    if (!updateInstallRequested) forwardHostReadingArrow(event, key);
  });
  trustedOn('worship:playback', (event, state) => {
    if (event.sender === mainWindow?.webContents) updateHostWorshipPlayback(state);
  });
  trustedHandle('host:worship-playback', () => hostWorshipPlayback);
  trustedHandle('config:get', async () => {
    const cfg = await readConfig();
    return { cfg, backgroundUrl: bgFileUrl(cfg.backgroundFile) };
  });
  trustedHandle('config:set', async (cfg) => {
    if (!isPlainObject(cfg)) throw new Error('設定格式不正確');
    let serialized;
    try { serialized = JSON.stringify(cfg); } catch { throw new Error('設定格式不正確'); }
    if (Buffer.byteLength(serialized, 'utf8') > 512 * 1024) throw new Error('設定內容過大');
    try {
      await writeConfig(cfg);
      settingsWriteFailed = false;
    } catch (error) {
      settingsWriteFailed = true;
      throw error;
    }
    return { ok: true };
  });

  trustedHandle('bg:save', saveBackgroundImage);

  trustedHandle('dialog:pickImage', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '選擇背景圖片', properties: ['openFile'],
      filters: [{ name: '圖片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }]
    });
    return (r.canceled || !r.filePaths.length) ? null : r.filePaths[0];
  });

  // 取得或下載媒體快取，回傳安全編碼的本機檔案 URL。
  trustedHandle('media:ensure', async (request) => {
    try {
      if (!isPlainObject(request)) throw new Error('媒體要求格式不正確');
      const mediaPath = await ensureMedia(request.url, request.kind, request.quality);
      const response = { ok: true, path: fileUrl(mediaPath) };
      if (process.platform === 'darwin' && request.kind === 'video') {
        response.visualPath = fileUrl(await ensureVisualOnlyVideo(mediaPath));
        response.audioPath = fileUrl(await ensureAudioOnlyTrack(mediaPath));
      }
      return response;
    }
    catch (e) { return { ok: false, error: e.message }; }
  });
  trustedHandle('media:status', async (request) => {
    try {
      if (!isPlainObject(request)) throw new Error('媒體要求格式不正確');
      const normalized = normalizeMediaRequest(request.url, request.kind, request.quality);
      const key = cacheKey(normalized.url, normalized.kind, normalized.quality);
      const file = !inflight.has(key) && findCachedFile(normalized.url, normalized.kind, normalized.quality);
      return {
        cached: !!file,
        ...(file && normalized.kind === 'video' && { path: fileUrl(file) }),
        downloading: inflight.has(key)
      };
    }
    catch { return { cached: false }; }
  });
  trustedHandle('native-audio:available', () => nativeMacAudio.available());
  trustedHandle('native-audio:command', async (request) => {
    if (process.platform !== 'darwin') return { ok: false, unsupported: true };
    try { return await enqueueNativeAudioCommand(request); }
    catch (error) { return { ok: false, error: error.message }; }
  });
  trustedHandle('youtube:metadata', async (url) => {
    try { return { ok: true, ...(await fetchYouTubeMetadata(url)) }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  trustedHandle('cache:size', async () => cacheSize());
  trustedHandle('cache:clean', async (keepDays) => cleanCache(boundedInteger(keepDays, 0, 0, 3650)));

  trustedHandle('ytdlp:update', async () => autoUpdateYtDlp());
  trustedHandle('ytdlp:version', async () => localYtDlpVersion());
  trustedHandle('ytdlp:status', async (check) => readYtDlpStatus(check === true));

  // ---------- 應用程式更新 ----------
  trustedHandle('app:version', () => app.getVersion());
  ipcMain.handle('app:update', (event, action, revision) => {
    if (!isTrustedIpcSender(event) || event.sender !== mainWindow?.webContents) {
      throw new Error('請從應用程式主畫面執行軟體更新');
    }
    if (action === 'state') return appUpdates.snapshot();
    return appUpdates.command(action, revision, 'main');
  });
  ipcMain.handle('host:app-update', (event, action, revision) => {
    if (!isTrustedIpcSender(event) || event.sender !== hostWindow?.webContents) {
      throw new Error('請從主持台執行軟體更新');
    }
    if (action === 'state') return appUpdates.snapshot();
    return appUpdates.command(action, revision);
  });

  trustedHandle('open:external', async (url) => {
    try { return { ok: true, url: await openApprovedExternal(url) }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
  trustedHandle('schedule:today', async (url, options) => {
    const forceRefresh = !!(options && options.forceRefresh === true);
    let local = null;
    let managed = null;
    if (forceRefresh) await presenceManager.clearScheduleCache().catch(() => {});
    try {
      const workbook = normalizeScheduleUrl(url);
      local = await dailyBackup.fetch('schedule', appDateKey(), workbook, () => fetchScheduleToday(workbook));
    }
    catch (e) { local = { ok: false, error: e.message }; }
    if (local && local.ok && local.found && !local.stale) return local;
    try { managed = await presenceManager.scheduleToday({ forceRefresh }); }
    catch {}
    if (managed && managed.ok && managed.found) return managed;
    if (local && local.ok) return local;
    if (managed && managed.ok) return managed;
    return local || { ok: false, error: '今日經文排程暫時讀取失敗' };
  });
  trustedHandle('schedule:clear-expired', () => presenceManager.clearExpiredScheduleCache());
  trustedHandle('utmost:today', async () => {
    try { return await devotionalToday(hostWindow); }
    catch (e) { return { ok: false, error: e.message }; }
  });
  trustedHandle('bible:passage', async (ref) => {
    try { return await dailyBackup.fetch('scripture', appDateKey(), normalizeBibleRef(ref), () => fetchBiblePassage(ref)); }
    catch (e) { return { ok: false, error: e.message }; }
  });

  trustedHandle('win:minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
  });
  trustedHandle('win:close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });
  trustedHandle('app:quit', () => { exitConfirmed = true; app.quit(); });
  trustedHandle('win:mode', (mode) => setWindowMode(mode));
  trustedOn('win:drag-start', (_event, point) => startManualWindowDrag(point));
  trustedOn('win:drag-move', (_event, point) => moveManualWindowDrag(point));
  trustedOn('win:drag-end', () => finishManualWindowDrag());
  trustedHandle('clipboard:read', () => clipboard.readText());
  trustedHandle('clipboard:write', (text) => {
    if (typeof text !== 'string' || text.length > 200_000) throw new Error('剪貼簿文字格式或大小不符合限制');
    clipboard.writeText(text);
    return { ok: true };
  });

  trustedHandle('host:open', () => {
    openHostWindow();
    return { ok: true };
  });
  trustedHandle('host:close', () => {
    if (hostWindow && !hostWindow.isDestroyed()) hostWindow.close();
    return { ok: true };
  });
  trustedHandle('host:open-roster-sheet', async () => ({
    ok: true,
    url: await openApprovedExternal(ROSTER_SHEET_URL)
  }));
  trustedHandle('songs:weekly', async (input) => {
    try { return await presenceManager.weeklySongs(input); }
    catch (error) { return { error: error.message }; }
  });
  trustedHandle('presence:state', () => presenceManager.publicState());
  trustedHandle('presence:retry', async () => {
    if (!presenceManager.state.configured && presenceManager.state.retryPairing) await presenceManager.start();
    return presenceManager.publicState();
  });
  trustedHandle('presence:pair', async (settings) => {
    if (!isPlainObject(settings)) throw new Error('配對資料格式不正確');
    return presenceManager.pair(settings);
  });
  trustedHandle('presence:unpair', () => presenceManager.unpair());
  trustedHandle('presence:refresh', () => presenceManager.refreshBootstrap());
  trustedHandle('presence:assignments', async (assignments) => {
    if (!isPlainObject(assignments)) throw new Error('閱讀安排格式不正確');
    return presenceManager.saveAssignments(assignments);
  });
  trustedHandle('host:utmost-today', async () => {
    try { return await devotionalToday(mainWindow); }
    catch (error) { return { ok: false, body: '', error: error.message }; }
  });
  trustedHandle('host:scripture-current', async () => scriptureConfigFrom(await readConfig()));
}

// ---------- 視窗 ----------
let mainWindow = null;
let hostWindow = null;
let hostWorshipPlayback = { active: false };
let lastWideBounds = null;
let pointerMonitorTimer = null;
let lastPointerPoint = null;
let manualWindowDrag = null;
let mainWindowAspectRatio = 16 / 9;
let hostPresenceRefreshTimer = null;
let coordinatedWindowLayoutTimer = null;
let raisingWindowPair = false;
let dismissedCompanion = null;
let applyingCoordinatedWindowLayout = false;
let pairMotion = null;
let zoomPanels = [];
let zoomAdjustment = null;
let hostHeightRestore = null;
let stopZoomWatch = null;
const HOST_PRESENCE_REFRESH_INTERVAL_MS = 60_000;
const COORDINATED_WINDOW_LAYOUT_DEBOUNCE_MS = 120;

function usableWindow(window) {
  return window && !window.isDestroyed();
}

function sameBounds(first, second) {
  // Win32 rounds fractional physical pixels at 125% and 150%. A one-DIP
  // round trip must not replace the user's saved position with the detour.
  const tolerance = process.platform === 'win32' ? 1 : 0;
  return first && second && ['x', 'y', 'width', 'height'].every(key =>
    Math.abs(first[key] - second[key]) <= tolerance);
}

function setBoundsIfChanged(window, bounds, animate) {
  if (!usableWindow(window)) return;
  const current = window.getBounds();
  if (sameBounds(current, bounds)) return;
  window.setBounds(bounds, animate);
}

function clearCoordinatedWindowLayoutTimer() {
  if (coordinatedWindowLayoutTimer) clearTimeout(coordinatedWindowLayoutTimer);
  coordinatedWindowLayoutTimer = null;
}

function updateZoomPanels(panels) {
  zoomPanels = panels;
  // The monitor already waits for a settled position and mouse release.
  clearCoordinatedWindowLayoutTimer();
  applyCoordinatedWindowLayout('cover');
}

function stopPairMotion() {
  if (!pairMotion) return;
  clearTimeout(pairMotion.timer);
  const finish = pairMotion.finish;
  pairMotion = null;
  finish();
}

function moveWindowPair(layout, mainMinimum, animate) {
  if (pairMotion && sameBounds(pairMotion.layout.cover, layout.cover) && sameBounds(pairMotion.layout.host, layout.host)) return;
  stopPairMotion();
  const cover = mainWindow, host = hostWindow;
  const start = {cover:cover.getBounds(),host:host.getBounds()};
  const finish = () => {
    if (usableWindow(cover)) {
      cover.setAspectRatio(mainWindowAspectRatio);
      cover.setMinimumSize(Math.min(mainMinimum.width, layout.cover.width), Math.min(mainMinimum.height, layout.cover.height));
    }
    if (usableWindow(host)) host.setMinimumSize(Math.min(320, layout.host.width), Math.min(HOST_MIN_HEIGHT, layout.host.height));
  };
  const settings = systemPreferences.getAnimationSettings();
  const smooth = animate && !settings.prefersReducedMotion && settings.shouldRenderRichAnimation !== false;
  const motion = {layout,finish,timer:null};
  pairMotion = motion;
  cover.setMinimumSize(1, 1);
  host.setMinimumSize(1, 1);
  cover.setAspectRatio(0);
  const begin = performance.now();
  const frame = () => {
    if (pairMotion !== motion) return;
    if (!usableWindow(cover) || !usableWindow(host) || manualWindowDrag) return stopPairMotion();
    const elapsed = performance.now() - begin;
    const t = smooth ? Math.min(1, (elapsed + 8) / 200) : 1;
    const progress = 1 - (1 - t) ** 3;
    for (const [key, win] of [['cover',cover],['host',host]]) {
      const from = start[key], to = layout[key];
      const value = prop => Math.round(from[prop] + (to[prop] - from[prop]) * progress);
      const bounds = t === 1 ? to : {x:value('x'),y:value('y'),width:value('width'),height:value('height')};
      setBoundsIfChanged(win, bounds, false);
    }
    if (t === 1) return stopPairMotion();
    motion.timer = setTimeout(frame, Math.max(1, 16 - (performance.now() - begin - elapsed)));
  };
  frame();
}

function applyCoordinatedWindowLayout(driver = 'cover', modeLayout = null) {
  if (applyingCoordinatedWindowLayout || manualWindowDrag) return;
  if (!usableWindow(mainWindow) || !usableWindow(hostWindow)) return;
  // A new request must use the previous destination for layout calculations,
  // while the replacement animation starts at the actual on-screen positions.
  const currentCover = pairMotion?.layout.cover || mainWindow.getBounds();
  const currentHost = pairMotion?.layout.host || hostWindow.getBounds();
  const display = screen.getDisplayMatching(currentCover);
  const hostDisplay = screen.getDisplayMatching(currentHost);
  const area = display.workArea;
  // Start from the user's last placement, so moving a panel away restores
  // available space and repeated adjustments never progressively shrink text.
  const restore = zoomAdjustment && sameBounds(currentCover, zoomAdjustment.cover) &&
    sameBounds(currentHost, zoomAdjustment.host) && mainWindowAspectRatio === zoomAdjustment.aspect &&
    sameBounds(area, zoomAdjustment.area) && sameBounds(hostDisplay.workArea, zoomAdjustment.hostArea);
  const preferred = modeLayout || (restore ? zoomAdjustment.preferred : { cover: currentCover, host: currentHost });
  const base = display.id === hostDisplay.id
    ? coordinatedWindowLayoutForState(area, preferred.cover, preferred.host, driver, mainWindowAspectRatio)
    : preferred;
  let layout = layoutAroundPanels(base, display, hostDisplay, zoomPanels, mainWindowAspectRatio);
  // Moving a window invalidates a paired placement, but only an explicit
  // change of host height should replace its remembered reading height.
  const previous = hostHeightRestore;
  const retain = previous && Math.abs(previous.applied.height - currentHost.height) <= (process.platform === 'win32' ? 1 : 0);
  const desired = retain ? {
    height: previous.height,
    y: currentHost.y === previous.applied.y ? previous.y : currentHost.y
  } : currentHost;
  const host = restoreHostHeight(layout.host, layout.cover, hostDisplay.workArea, zoomPanels, desired);
  const expanded = host !== layout.host;
  const adjusted = layout !== base;
  if (expanded) layout = { ...layout, host };
  hostHeightRestore = host.height < desired.height ? { height: desired.height, y: desired.y, applied: host } : null;
  const wasAdjusted = Boolean(zoomAdjustment);
  zoomAdjustment = !adjusted ? null : {
    ...layout, preferred: base, aspect: mainWindowAspectRatio, area, hostArea: hostDisplay.workArea
  };
  if (sameBounds(currentCover, layout.cover) && sameBounds(currentHost, layout.host)) return;
  const animate = Boolean(expanded || modeLayout || zoomAdjustment || wasAdjusted || pairMotion);
  const mainMinimum = mainWindowAspectRatio < 1
    ? { width: 320, height: 560 }
    : coverWindowMinimumSize(area);
  applyingCoordinatedWindowLayout = true;
  try {
    moveWindowPair(layout, mainMinimum, animate);
  } finally {
    applyingCoordinatedWindowLayout = false;
  }
}

function scheduleCoordinatedWindowLayout(driver = 'cover') {
  if (applyingCoordinatedWindowLayout || manualWindowDrag || pairMotion) return;
  if (!usableWindow(mainWindow) || !usableWindow(hostWindow)) return;
  clearCoordinatedWindowLayoutTimer();
  coordinatedWindowLayoutTimer = setTimeout(() => {
    coordinatedWindowLayoutTimer = null;
    applyCoordinatedWindowLayout(driver);
  }, COORDINATED_WINDOW_LAYOUT_DEBOUNCE_MS);
  if (typeof coordinatedWindowLayoutTimer.unref === 'function') coordinatedWindowLayoutTimer.unref();
}

function forwardHostReadingArrow(event, key) {
  if (!hostWindow || hostWindow.isDestroyed() || event.sender !== hostWindow.webContents) return false;
  if (!['ArrowLeft', 'ArrowRight'].includes(key) || !mainWindow || mainWindow.isDestroyed()) return false;
  mainWindow.webContents.send('flow:host-arrow', key);
  return true;
}

function raiseWindowPair(focused) {
  if (raisingWindowPair || !focused || focused.isDestroyed() || !focused.isFocused()) return;
  const companion = focused === mainWindow ? hostWindow : focused === hostWindow ? mainWindow : null;
  if (!companion || companion.isDestroyed()) return;
  raisingWindowPair = true;
  // AppKit can make a restored window key after restore() has returned.
  // Keep the companion non-key for this restore only, without a delayed
  // focus() that could pull the user back from another application.
  const passiveRestore = companion.isMinimized() && process.platform === 'darwin' && companion.isFocusable();
  try {
    if (passiveRestore) companion.setFocusable(false);
    if (companion.isMinimized()) companion.restore();
    if (!companion.isVisible()) companion.showInactive();
    companion.moveTop();
    focused.moveTop();
    if (!focused.isFocused()) focused.focus();
  } finally {
    if (passiveRestore) setImmediate(() => {
      if (!companion.isDestroyed()) companion.setFocusable(true);
    });
    raisingWindowPair = false;
  }
}

function attachCoordinatedWindowLayoutEvents(window, driver) {
  const schedule = () => scheduleCoordinatedWindowLayout(driver);
  window.on('move', schedule);
  window.on('resize', schedule);
  window.on('moved', schedule);
  window.on('resized', schedule);
  window.on('restore', schedule);
  // Minimizing one of the two windows can automatically focus the other.
  // Don't undo the user's minimize. An explicit click still recalls it.
  const dismissed = () => { dismissedCompanion = {window, at:performance.now()}; };
  window.on('minimize', dismissed);
  window.on('hide', dismissed);
  window.on('focus', () => {
    const dismissed = dismissedCompanion;
    dismissedCompanion = null;
    if (dismissed && dismissed.window !== window && performance.now() - dismissed.at < 800) return;
    raiseWindowPair(window);
  });
  // Clicking an already focused projection won't emit another focus event.
  // Keep the original click and the keyboard target on the projection.
  window.webContents.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type !== 'mouseDown' || mouse.button !== 'left') return;
    if (driver === 'cover') raiseWindowPair(window);
    // Only a direct click in the active host may reclaim keyboard input.
    else if (window.isFocused() && !window.webContents.isFocused()) window.webContents.focus();
  });
}

function pointInsideBounds(point, bounds) {
  return point.x >= bounds.x && point.x < bounds.x + bounds.width &&
    point.y >= bounds.y && point.y < bounds.y + bounds.height;
}

function mainWindowPointerPayload(point, bounds) {
  return {
    x: point.x - bounds.x,
    y: point.y - bounds.y,
    width: bounds.width,
    height: bounds.height
  };
}

function pollMainWindowPointer() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  const point = screen.getCursorScreenPoint();
  const moved = !lastPointerPoint || point.x !== lastPointerPoint.x || point.y !== lastPointerPoint.y;
  lastPointerPoint = point;
  const bounds = mainWindow.getBounds();
  if (moved && pointInsideBounds(point, bounds)) {
    const payload = mainWindowPointerPayload(point, bounds);
    mainWindow.webContents.send('win:pointer-activity', payload);
  }
}

function startMainWindowPointerMonitor() {
  if (pointerMonitorTimer) clearInterval(pointerMonitorTimer);
  lastPointerPoint = null;
  pointerMonitorTimer = setInterval(pollMainWindowPointer, 50);
}

function stopMainWindowPointerMonitor() {
  if (pointerMonitorTimer) clearInterval(pointerMonitorTimer);
  pointerMonitorTimer = null;
  lastPointerPoint = null;
}

function refreshHostPresence() {
  if (!presenceManager.publicState().configured) return Promise.resolve(null);
  return presenceManager.refreshBootstrap().catch((error) => {
    console.warn('更新主持台名單失敗：', error.message);
    return null;
  });
}

function stopHostPresenceRefresh() {
  if (hostPresenceRefreshTimer) clearInterval(hostPresenceRefreshTimer);
  hostPresenceRefreshTimer = null;
}

function startHostPresenceRefresh() {
  stopHostPresenceRefresh();
  refreshHostPresence();
  hostPresenceRefreshTimer = setInterval(refreshHostPresence, HOST_PRESENCE_REFRESH_INTERVAL_MS);
  if (typeof hostPresenceRefreshTimer.unref === 'function') hostPresenceRefreshTimer.unref();
}

// 本程式只會播放本機媒體，不需要麥克風、攝影機或螢幕擷取。
// 明確拒絕 renderer 的裝置權限，避免媒體切換時 Chromium／系統顯示錄音詢問。
function configureRendererPermissions(ses) {
  ses.setPermissionCheckHandler(() => false);
  ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
}

app.on('second-instance', () => {
  if (!startupComplete) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (app.isReady()) createWindow().catch((error) => console.error('建立主視窗失敗：', error));
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  raiseWindowPair(mainWindow);
});

async function createWindow() {
  const area = screen.getPrimaryDisplay().workArea;
  const size = coverWindowSizeForArea(area);
  const minimum = coverWindowMinimumSize(area);
  const initialBounds = {
    x: area.x + Math.max(0, Math.floor((area.width - size.width) / 2)),
    y: area.y + Math.max(0, Math.floor((area.height - size.height) / 2)),
    ...size
  };
  const window = new BrowserWindow({
    ...initialBounds,
    minWidth: Math.min(minimum.width, size.width), minHeight: Math.min(minimum.height, size.height),
    backgroundColor: '#000000', title: '投影主畫面｜靈修班主持助手', autoHideMenuBar: true,
    icon: APP_ICON_PATH,
    frame: false,
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      backgroundThrottling: false
    }
  });
  mainWindow = window;
  // 只允許同一個視窗在閱讀模式往返時恢復寬螢幕尺寸；Mac 從 Dock
  // 重開新視窗時不得沿用已關閉視窗的暫存尺寸。
  lastWideBounds = null;
  startMainWindowPointerMonitor();
  mainWindowAspectRatio = 16 / 9;
  window.setAspectRatio(16 / 9);
  window.removeMenu();
  if (LOCAL_TRIAL) window.setTitle('投影主畫面｜靈修班主持助手・本機試用');
  attachCoordinatedWindowLayoutEvents(window, 'cover');

  const guardNavigation = (event, targetUrl) => {
    if (isTrustedRendererUrl(targetUrl)) return;
    event.preventDefault();
    try { openApprovedExternal(targetUrl).catch((error) => console.warn('開啟外部連結失敗：', error.message)); }
    catch {}
  };
  window.webContents.on('will-navigate', guardNavigation);
  window.webContents.on('will-redirect', guardNavigation);
  window.webContents.setWindowOpenHandler(({ url }) => {
    try { openApprovedExternal(url).catch((error) => console.warn('開啟外部連結失敗：', error.message)); }
    catch {}
    return { action: 'deny' };
  });
  const resetProjection = () => {
    projectionStage = null;
    DevotionalDate.lock('');
    updateHostWorshipPlayback(null);
  };
  window.webContents.on('did-start-loading', resetProjection);
  window.webContents.on('render-process-gone', resetProjection);
  window.webContents.on('did-finish-load', () => sendReadingJoins(presenceManager.publicState()));
  window.loadFile(RENDERER_ENTRY_PATH).catch((error) => console.error('載入主畫面失敗：', error));

  window.webContents.on('context-menu', (_e, params) => {
    const tmpl = [];
    if (params.isEditable) {
      tmpl.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' },
                { type: 'separator' }, { role: 'selectAll' });
    } else if (params.selectionText) {
      tmpl.push({ role: 'copy' }, { type: 'separator' }, { role: 'selectAll' });
    }
    if (tmpl.length && !window.isDestroyed()) Menu.buildFromTemplate(tmpl).popup({ window });
  });

  window.on('close', event => {
    if (!mayEndProjection(window)) event.preventDefault();
  });
  window.on('closed', () => {
    appUpdates.mainClosed();
    projectionStage = null;
    DevotionalDate.lock('');
    updateHostWorshipPlayback(null);
    clearCoordinatedWindowLayoutTimer();
    stopMainWindowPointerMonitor();
    closeNativeAudio();
    if (mainWindow === window) mainWindow = null;
    if (hostWindow && !hostWindow.isDestroyed()) hostWindow.close();
  });
}

function sendReadingJoins({ assignmentStats }) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('stage:reading-joins', {
    date: assignmentStats?.date, joins: readingJoins(assignmentStats?.currentAssignment?.utmost)
  });
}

function sendPresenceState(state = presenceManager.publicState()) {
  sendReadingJoins(state);
  if (hostWindow && !hostWindow.isDestroyed()) hostWindow.webContents.send('presence:state', state);
}

function updateHostWorshipPlayback(value) {
  hostWorshipPlayback = countdownState(value);
  if (hostWindow && !hostWindow.isDestroyed()) hostWindow.webContents.send('host:worship-playback', hostWorshipPlayback);
}

function scriptureConfigFrom(cfg) {
  return {
    preparationTime: cfg?.preparationTime,
    date: String(cfg && cfg.scriptureDateKey || ''),
    scheduleEnabled: !cfg || cfg.scheduleEnabled !== false,
    book: String(cfg && cfg.scriptureBook || '').trim().slice(0, 40),
    startCh: Number(cfg && cfg.scriptureStartCh),
    startV: Number(cfg && cfg.scriptureStartV),
    endCh: Number(cfg && cfg.scriptureEndCh),
    endV: Number(cfg && cfg.scriptureEndV)
  };
}

function sendHostScriptureConfig(cfg) {
  if (hostWindow && !hostWindow.isDestroyed()) {
    hostWindow.webContents.send('host:scripture-current', scriptureConfigFrom(cfg));
  }
}

function openHostWindow() {
  if (hostWindow && !hostWindow.isDestroyed()) {
    if (hostWindow.isMinimized()) hostWindow.restore();
    hostWindow.show();
    hostWindow.focus();
    sendPresenceState();
    startHostPresenceRefresh();
    applyCoordinatedWindowLayout('cover');
    return hostWindow;
  }
  const display = mainWindow && !mainWindow.isDestroyed()
    ? screen.getDisplayMatching(mainWindow.getBounds())
    : screen.getPrimaryDisplay();
  const workArea = display.workArea;
  const { width, height } = hostWindowSizeForArea(workArea);
  const window = new BrowserWindow({
    width,
    height,
    minWidth: Math.min(320, width),
    minHeight: Math.min(HOST_MIN_HEIGHT, height),
    acceptFirstMouse: true,
    x: Math.max(workArea.x, workArea.x + workArea.width - width - 18),
    y: Math.max(workArea.y, workArea.y + 18),
    title: '主持台｜靈修班主持助手',
    backgroundColor: '#f7f1f5',
    icon: APP_ICON_PATH,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'host', 'host-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  hostWindow = window;
  if (LOCAL_TRIAL) window.setTitle('主持台｜靈修班主持助手・本機試用');
  startHostPresenceRefresh();
  window.removeMenu();
  attachCoordinatedWindowLayoutEvents(window, 'host');
  stopZoomWatch = watchZoomPanels(bundledBinDir(), screen, updateZoomPanels, () =>
    usableWindow(mainWindow) && { bounds: mainWindow.getBounds(), moving: !!pairMotion || !!manualWindowDrag });
  applyCoordinatedWindowLayout('cover');
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedRendererUrl(targetUrl, HOST_ENTRY_PATH)) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (LOCAL_TRIAL) window.webContents.on('did-finish-load', () => window.setTitle('主持台｜靈修班主持助手・本機試用'));
  window.loadFile(HOST_ENTRY_PATH).catch((error) => console.error('載入主持台失敗：', error));
  window.once('ready-to-show', () => {
    if (!window.isDestroyed()) {
      applyCoordinatedWindowLayout('cover');
      window.show();
      sendPresenceState();
      readConfig().then(sendHostScriptureConfig).catch(() => {});
    }
  });
  window.on('closed', () => {
    if (hostWindow !== window) return;
    stopZoomWatch?.();
    stopPairMotion();
    stopZoomWatch = null;
    zoomPanels = [];
    zoomAdjustment = null;
    hostHeightRestore = null;
    appUpdates.hostClosed();
    hostWindow = null;
    clearCoordinatedWindowLayoutTimer();
    stopHostPresenceRefresh();
  });
  return window;
}

// ---------- 應用程式更新設定 ----------
let appUpdates;
let updateInstallRequested = false;
let appUpdateDownloadPromise = null;

// Squirrel cannot replace an app running from a disk image or App Translocation.
function macNeedsInstallation() {
  return process.platform === 'darwin' &&
    (process.execPath.startsWith('/Volumes/') || process.execPath.includes('/AppTranslocation/'));
}

async function downloadAppUpdate(updater = autoUpdater) {
  if (appUpdateDownloadPromise) return appUpdateDownloadPromise;
  const task = (async () => {
    const check = await updater.checkForUpdates();
    if (!check || !check.isUpdateAvailable) {
      return { ok: false, noUpdate: true, error: '目前已是最新版本' };
    }
    await updater.downloadUpdate();
    return { ok: true };
  })();
  appUpdateDownloadPromise = task;
  try {
    return await task;
  } finally {
    if (appUpdateDownloadPromise === task) appUpdateDownloadPromise = null;
  }
}

function requestUpdateInstallation(platform = process.platform, updater = autoUpdater) {
  if (updateInstallRequested) return { ok: true, alreadyRequested: true };
  updateInstallRequested = true;
  try {
    // Windows 更新使用靜默模式，避免 assisted NSIS 安裝視窗在完成後
    // 又被使用者誤認為尚未更新；安裝完成後強制重新啟動新版 App。
    if (platform === 'darwin') updater.quitAndInstall();
    else updater.quitAndInstall(true, true);
    return { ok: true };
  } catch (error) {
    updateInstallRequested = false;
    return { ok: false, error: String(error && error.message || error) };
  }
}

function setupAutoUpdater() {
  const manual = macNeedsInstallation();
  appUpdates = createAppUpdates({
    enabled: app.isPackaged,
    current: app.getVersion(),
    manual,
    lookup: fetchLatestReleaseInfo,
    download: downloadAppUpdate,
    install() {
      // Squirrel may spend several seconds validating the ZIP after the
      // decision to restart. Don't allow a fresh projection in that interval.
      if (!usableWindow(mainWindow) || projectionStage?.locked || projectionStage?.step !== 'cover' ||
          settingsWriteFailed || configWriteQueue || presenceManager.assignmentSaveQueue) return { ok: false };
      mainWindow.setEnabled(false);
      const result = requestUpdateInstallation();
      if (!result.ok && usableWindow(mainWindow)) mainWindow.setEnabled(true);
      return result;
    },
    openRelease: openApprovedExternal,
    async flush() {
      while (configWriteQueue || presenceManager.assignmentSaveQueue) {
        await Promise.all([configWriteQueue, presenceManager.assignmentSaveQueue]);
      }
      if (settingsWriteFailed || presenceManager.assignmentDraft?.error) throw new Error('設定或排班儲存失敗');
    },
    notify(state) {
      if (usableWindow(mainWindow)) mainWindow.webContents.send('app:update-state', state);
      if (usableWindow(hostWindow)) hostWindow.webContents.send('host:update-state', state);
    }
  });
  if (manual) return;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on('download-progress', ({ percent }) => appUpdates.progress(percent));
  autoUpdater.on('error', (error) => {
    // Some native installation errors are asynchronous.
    console.warn('應用程式更新失敗', error.message);
    if (updateInstallRequested && usableWindow(mainWindow)) mainWindow.setEnabled(true);
    updateInstallRequested = false;
    appUpdates.installationFailed();
  });
}

// ---------- 啟動時比對 GitHub Releases 版本 ----------
const RELEASES_API = 'https://api.github.com/repos/Living-water-church-chiayi/zoomshare/releases/latest';
const RELEASES_PAGE = 'https://github.com/Living-water-church-chiayi/zoomshare/releases';
function versionParts(value) {
  const match = String(value || '').trim().replace(/^v/i, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+][0-9A-Za-z.-]+)?$/);
  return match ? match.slice(1, 4).map((part) => parseInt(part || '0', 10)) : null;
}
function isNewerVersion(candidate, current) {
  const candidateParts = versionParts(candidate);
  const currentParts = versionParts(current);
  if (!candidateParts || !currentParts) return false;
  for (let i = 0; i < 3; i++) {
    if (candidateParts[i] > currentParts[i]) return true;
    if (candidateParts[i] < currentParts[i]) return false;
  }
  return false;
}
async function fetchLatestReleaseInfo() {
  const release = await httpGetJson(RELEASES_API);
  const tag = String((release && release.tag_name) || '').trim();
  const version = tag.replace(/^v/i, '');
  if (!versionParts(version)) throw new Error('GitHub Release 版本格式不正確');
  const newer = isNewerVersion(version, app.getVersion());
  const uploaded = new Set((Array.isArray(release.assets) ? release.assets : [])
    .filter(asset => asset?.state === 'uploaded' && asset.size > 0)
    .map(asset => asset.name));
  const hasInstaller = process.platform === 'darwin'
    ? (macNeedsInstallation()
      ? uploaded.has('Class-Host-Assistant-' + version + '-universal.dmg')
      : uploaded.has('latest-mac.yml') && uploaded.has('Class-Host-Assistant-' + version + '-universal.zip'))
    : uploaded.has('latest.yml') && uploaded.has('class-host-assistant-setup-' + version + '.exe');
  return {
    version,
    available: newer && hasInstaller,
    pending: newer && !hasInstaller,
    url: hasInstaller ? RELEASES_PAGE + '/tag/' + encodeURIComponent(tag) : ''
  };
}
app.whenReady().then(async () => {
  storageStartup?.restoreName();
  if (process.platform === 'darwin' && !app.isPackaged) app.dock.setIcon(APP_ICON_PATH);
  configureRendererPermissions(session.defaultSession);
  DevotionalDate.configure((await readConfig()).preparationTime);
  presenceManager.on('state', sendPresenceState);
  screen.on('display-metrics-changed', () => scheduleCoordinatedWindowLayout('cover'));
  // Only the initial check can relaunch. Verification and manual retries never
  // restart the app or interrupt a projection.
  if (storageStartup && !storageStartup.legacy && await presenceManager.start(true) === 'restarting') return;
  startupComplete = true;
  setupAutoUpdater();
  registerIpc();
  await ensureWritableYtDlp();
  await createWindow();
  if (LOCAL_TRIAL) openHostWindow();
  if (!storageStartup || storageStartup.legacy) {
    presenceManager.start().catch(() => console.warn('啟動主持台即時連線失敗'));
  }
  appUpdates.start();
  autoUpdateYtDlp().then((r) => { if (r && r.updated) console.log('yt-dlp 已更新至', r.to); });
  readConfig().then((cfg) => {
    const days = typeof cfg.cacheKeepDays === 'number' ? cfg.cacheKeepDays : 30;
    if (days > 0) cleanCache(days).then((r) => {
      if (r.removed) console.log(`已清理 ${r.removed} 個快取，釋放 ${(r.freed / 1048576).toFixed(0)} MB`);
    });
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      appUpdates.start();
      createWindow().catch((error) => console.error('建立主視窗失敗：', error));
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      const target = BrowserWindow.getFocusedWindow() || mainWindow;
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
      raiseWindowPair(target);
    }
  });
});
let waitingToQuit = false;
app.on('before-quit', (event) => {
  if (!mayEndProjection(mainWindow)) { event.preventDefault(); return; }
  exitConfirmed = true;
  if (configWriteQueue || presenceManager.assignmentSaveQueue) {
    event.preventDefault();
    if (!waitingToQuit) {
      waitingToQuit = true;
      Promise.all([configWriteQueue, presenceManager.assignmentSaveQueue]).then(() => {
        waitingToQuit = false;
        app.quit();
      });
    }
    return;
  }
  closeNativeAudio();
  stopHostPresenceRefresh();
  presenceManager.stop();
});
app.on('window-all-closed', () => { if (LOCAL_TRIAL || process.platform !== 'darwin') app.quit(); });
