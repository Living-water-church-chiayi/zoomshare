'use strict';

const { app, safeStorage } = require('electron');
const { EventEmitter } = require('events');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { createHash } = require('node:crypto');
const WebSocket = require('ws');
const DevotionalDate = require('./devotional-date');
const { normalizeAssignment } = require('./assignment-shared');

const EMPTY_SNAPSHOT = Object.freeze({ status: 'idle', meetingNumber: '', meetingUuid: '', peakParticipants: 0, participants: [] });
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const SCHEDULE_CACHE_TTL_MS = 5 * 60 * 1000;
const APP_TIME_ZONE = 'Asia/Taipei';
const EXPIRED_PAIRING = '裝置配對已失效，請重新配對';

function appDateKey(date = new Date()) {
  return DevotionalDate.dateKey(date, APP_TIME_ZONE);
}

function createScheduleCacheEntry(value, now = new Date()) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const today = appDateKey(now);
  const sourceDate = String(value.date || '');
  if (sourceDate !== today) return null;
  return {
    ...JSON.parse(JSON.stringify(value)),
    date: today,
    cachedAt: now.toISOString()
  };
}

function validScheduleCache(value, now = new Date()) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (String(value.date || '') !== appDateKey(now)) return null;
  const cachedAt = Date.parse(String(value.cachedAt || ''));
  if (!Number.isFinite(cachedAt)) return null;
  const age = now.getTime() - cachedAt;
  if (age < -60_000 || age > SCHEDULE_CACHE_TTL_MS) return null;
  return JSON.parse(JSON.stringify(value));
}

function normalizeServiceUrl(value, allowLocalHttp = false) {
  let parsed;
  try { parsed = new URL(String(value || '').trim()); }
  catch { throw new Error('服務網址格式不正確'); }
  const localHttp = allowLocalHttp && parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !localHttp) throw new Error('服務網址必須使用 HTTPS');
  if (parsed.username || parsed.password) throw new Error('服務網址不可包含帳號或密碼');
  parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  parsed.search = '';
  parsed.hash = '';
  return parsed.href.replace(/\/$/, '');
}

function validSnapshot(value) {
  if (!value || typeof value !== 'object' || !['idle', 'active'].includes(value.status)) return { ...EMPTY_SNAPSHOT };
  const participants = Array.isArray(value.participants) ? value.participants.slice(0, 1000).flatMap((participant) => {
    if (!participant || typeof participant !== 'object') return [];
    const sessionId = String(participant.sessionId || '').slice(0, 256);
    if (!sessionId) return [];
    return [{
      sessionId,
      displayName: String(participant.displayName || '').trim().slice(0, 200),
      joinedAt: String(participant.joinedAt || '').slice(0, 64)
    }];
  }) : [];
  return {
    status: value.status,
    meetingNumber: String(value.meetingNumber || '').replace(/\D/g, '').slice(0, 32),
    meetingUuid: String(value.meetingUuid || '').slice(0, 256),
    peakParticipants: Math.max(0, Math.min(1000, Number.parseInt(value.peakParticipants, 10) || participants.length)),
    participants
  };
}

function validRoster(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 500).flatMap((member) => {
    if (!member || typeof member !== 'object') return [];
    const memberId = String(member.memberId || '').trim().slice(0, 100);
    const name = String(member.name || '').trim().slice(0, 100);
    if (!memberId || !name) return [];
    return [{
      memberId,
      name,
      aliases: Array.isArray(member.aliases) ? member.aliases.slice(0, 20).map((item) => String(item).trim().slice(0, 100)).filter(Boolean) : [],
      canReadScripture: member.canReadScripture === true,
      canReadUtmost: member.canReadUtmost === true,
      isFullTime: member.isFullTime === true,
      enabled: member.enabled === true,
      order: Number.isFinite(Number(member.order)) ? Number(member.order) : 0
    }];
  });
}

function validUtmostSharing(value) {
  if (!value || typeof value !== 'object') return { found: false, date: '', sharer: '', next: null, error: '' };
  const next = value.next && typeof value.next === 'object' ? {
    date: String(value.next.date || '').slice(0, 10),
    sharer: String(value.next.sharer || '').trim().slice(0, 120)
  } : null;
  return {
    found: value.found === true,
    date: String(value.date || '').slice(0, 10),
    sharer: String(value.sharer || '').trim().slice(0, 120),
    next: next && next.date && next.sharer ? next : null,
    error: String(value.error || '').slice(0, 300)
  };
}

function validAssignmentStats(value) {
  const empty = { date: '', weekStart: '', yesterday: '', memberStats: {}, currentAssignment: { scripture: [], utmost: [] } };
  if (!value || typeof value !== 'object') return empty;
  const memberStats = {};
  for (const [memberId, stats] of Object.entries(value.memberStats || {}).slice(0, 500)) {
    const id = String(memberId || '').trim().slice(0, 100);
    if (!id || !stats || typeof stats !== 'object') continue;
    memberStats[id] = {
      scriptureCount: Math.max(0, Number(stats.scriptureCount) || 0),
      utmostCount: Math.max(0, Number(stats.utmostCount) || 0),
      totalCount: Math.max(0, Number(stats.totalCount) || 0),
      readYesterday: stats.readYesterday === true,
      yesterdayRoles: Array.isArray(stats.yesterdayRoles) ? stats.yesterdayRoles.filter((role) => role === 'scripture' || role === 'utmost') : [],
      lastReadDate: String(stats.lastReadDate || '').slice(0, 10)
    };
  }
  return {
    date: String(value.date || '').slice(0, 10),
    weekStart: String(value.weekStart || '').slice(0, 10),
    yesterday: String(value.yesterday || '').slice(0, 10),
    memberStats,
    currentAssignment: normalizeAssignment(value.currentAssignment)
  };
}

async function responseJsonLimited(response) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_RESPONSE_BYTES) throw new Error('服務回應過大');
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) throw new Error('服務回應過大');
  try { return JSON.parse(text); } catch { throw new Error('服務回應格式不正確'); }
}

async function writePrivateJson(filePath, value) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fsp.writeFile(tempPath, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    if (process.platform === 'win32' && fs.existsSync(filePath)) {
      const backup = `${filePath}.bak`;
      await fsp.unlink(backup).catch(() => {});
      await fsp.rename(filePath, backup);
      try { await fsp.rename(tempPath, filePath); }
      catch (error) { await fsp.rename(backup, filePath).catch(() => {}); throw error; }
      await fsp.unlink(backup).catch(() => {});
    } else {
      await fsp.rename(tempPath, filePath);
    }
  } finally {
    await fsp.unlink(tempPath).catch(() => {});
  }
}

// Electron fixes the macOS safeStorage name between loading the main script and
// ready. Only the original packaged name is supported. Never pass a credential
// through argv, IPC, the retry marker, or a second copy of the pairing file.
function pairingStartup(application, platform = process.platform) {
  if (platform !== 'darwin' || !application.isPackaged || application.commandLine.hasSwitch('user-data-dir')) return null;
  const home = application.getPath('userData');
  const file = path.join(home, 'presence-device.json');
  const marker = path.join(home, 'presence-storage.json');
  const name = application.getName();
  const fingerprint = bytes => createHash('sha256').update(bytes).digest('hex');
  function read(filePath) {
    const stats = fs.lstatSync(filePath);
    if (!stats.isFile() || stats.size > 16384) throw new Error('配對資料格式不正確');
    return fs.readFileSync(filePath);
  }
  let hash, mode, legacy = false;
  try {
    const bytes = read(file);
    const stored = JSON.parse(bytes);
    if (!stored.deviceId || !stored.encryptedToken || !stored.serviceUrl || stored.storage === 'current') return null;
    hash = fingerprint(bytes);
    if (stored.storage === 'legacy') mode = 'verified';
    else {
      try {
        const state = JSON.parse(read(marker));
        if (!/^[a-f0-9]{64}$/.test(state.hash) || !['pending', 'verified', 'revoked', 'blocked'].includes(state.mode)) mode = 'blocked';
        else if (state.hash === hash) mode = state.mode;
      } catch (error) { if (error.code !== 'ENOENT') mode = 'blocked'; }
    }
    legacy = mode === 'pending' || mode === 'verified';
    if (legacy) application.setName('lingxiu-cover');
  } catch { return null; }
  function matches() {
    try { return fingerprint(read(file)) === hash; } catch { return false; }
  }
  function mark(value) {
    if (!matches()) throw new Error('裝置配對資料已變更');
    const temp = marker + `.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify({ hash, mode: value }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, marker);
    } finally { try { fs.unlinkSync(temp); } catch {} }
    mode = value;
  }
  return {
    legacy, matches,
    restoreName() { if (legacy) application.setName(name); },
    get pending() { return mode === 'pending'; },
    blockNextLaunch() { mark('blocked'); mode = 'pending'; },
    get revoked() { return mode === 'revoked' && matches(); },
    retryLegacy() {
      if (legacy || mode || !matches()) return false;
      mark('pending');
      const written = JSON.parse(read(marker));
      if (written.hash !== hash || written.mode !== 'pending') throw new Error('無法保存配對相容設定');
      application.relaunch();
      application.exit(0);
      return true;
    },
    mark,
    clear() { try { fs.unlinkSync(marker); } catch {} mode = ''; }
  };
}

class PresenceManager extends EventEmitter {
  constructor({ localTrial = false, startup = null } = {}) {
    super();
    this.localTrial = localTrial;
    this.startup = startup;
    this.pairingBusy = false;
    this.device = null;
    this.socket = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.connectedOnce = false;
    this.bootstrapRefreshPromise = null;
    this.bootstrapGeneration = 0;
    this.assignmentSaveQueue = null;
    this.assignmentDraft = null;
    this.scheduleExpiryTimer = null;
    this.stopped = true;
    this.state = {
      configured: false,
      serviceUrl: '',
      deviceLabel: '',
      connection: 'unconfigured',
      error: '',
      stale: false,
      fetchedAt: '',
      snapshot: { ...EMPTY_SNAPSHOT },
      roster: [],
      rosterErrors: [],
      schedule: null,
      utmostSharing: validUtmostSharing(null),
      assignmentStats: validAssignmentStats(null)
    };
  }

  devicePath() { return path.join(app.getPath('userData'), 'presence-device.json'); }
  cachePath() { return path.join(app.getPath('userData'), 'presence-cache.json'); }
  cachePayload() {
    return {
      roster: this.state.roster,
      rosterErrors: this.state.rosterErrors,
      schedule: this.state.schedule,
      utmostSharing: this.state.utmostSharing,
      assignmentStats: this.state.assignmentStats,
      fetchedAt: this.state.fetchedAt
    };
  }

  persistCache() {
    return writePrivateJson(this.cachePath(), this.cachePayload());
  }

  armScheduleExpiry(schedule = this.state.schedule, now = new Date()) {
    clearTimeout(this.scheduleExpiryTimer);
    this.scheduleExpiryTimer = null;
    const valid = validScheduleCache(schedule, now);
    if (!valid) return;
    const remaining = SCHEDULE_CACHE_TTL_MS - (now.getTime() - Date.parse(valid.cachedAt));
    this.scheduleExpiryTimer = setTimeout(() => {
      this.clearScheduleCache().catch(() => {});
    }, Math.max(1, remaining + 50));
    if (typeof this.scheduleExpiryTimer.unref === 'function') this.scheduleExpiryTimer.unref();
  }

  async clearScheduleCache() {
    clearTimeout(this.scheduleExpiryTimer);
    this.scheduleExpiryTimer = null;
    if (!this.state.schedule) return false;
    this.publish({ schedule: null });
    await this.persistCache().catch(() => {});
    return true;
  }

  async clearExpiredScheduleCache(now = new Date()) {
    if (!this.state.schedule) return false;
    if (validScheduleCache(this.state.schedule, now)) {
      this.armScheduleExpiry(this.state.schedule, now);
      return false;
    }
    return this.clearScheduleCache();
  }

  publicState() {
    const state = { ...this.state, localTrial: this.localTrial };
    const draft = this.assignmentDraft;
    if (draft && draft.date === appDateKey()) {
      // Weekly counts still describe the last acknowledged assignment while
      // currentAssignment reflects the latest local pick (including retries).
      const stats = state.assignmentStats.date === draft.date ? state.assignmentStats : validAssignmentStats(null);
      state.assignmentStats = { ...stats, date: draft.date, countedAssignment: stats.currentAssignment, currentAssignment: draft.currentAssignment };
      state.assignmentError = draft.error;
    }
    return JSON.parse(JSON.stringify(state));
  }

  publish(patch = {}) {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.publicState());
  }

  async loadDevice(allowRestart = false) {
    try {
      const raw = await fsp.readFile(this.devicePath(), 'utf8');
      let stored;
      try { stored = JSON.parse(raw); } catch { throw new Error('原配對檔案無法讀取，請確認後重試'); }
      if (this.startup && !this.startup.matches()) throw new Error('裝置配對資料已變更，請重新開啟程式');
      const serviceUrl = normalizeServiceUrl(stored.serviceUrl, !app.isPackaged);
      if (!stored.deviceId || typeof stored.encryptedToken !== 'string' || !stored.encryptedToken) throw new Error('裝置配對資料不完整');
      if (this.startup?.revoked) throw new Error(EXPIRED_PAIRING);
      if (!safeStorage.isEncryptionAvailable()) throw new Error('作業系統安全儲存目前無法使用');
      let token;
      try {
        token = safeStorage.decryptString(Buffer.from(stored.encryptedToken, 'base64'));
        if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error();
      } catch {
        if (allowRestart && this.startup?.retryLegacy()) return 'restarting';
        // If neither identity worked, the next manual launch should try the
        // current name again. A manual retry in this process still uses legacy.
        if (this.startup?.pending && this.startup.matches()) this.startup.blockNextLaunch();
        throw new Error('請允許系統安全儲存存取，再重試或重新開啟程式');
      }
      if (this.startup?.pending) {
        if (!this.startup.matches()) throw new Error('配對已變更，請重新開啟程式');
        this.publish({ pairingPending: true, error: '正在確認這台電腦的原有配對…' });
        const response = await fetch(`${serviceUrl}/v1/bootstrap`, {
          headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10000)
        }).catch(() => null);
        if (response?.status === 401 || response?.status === 403) {
          this.startup.mark('revoked');
          throw new Error(EXPIRED_PAIRING);
        }
        const result = response?.ok && await responseJsonLimited(response).catch(() => null);
        if (!result?.ok || !result.assignmentStats) throw new Error('暫時無法確認配對，請連線後重試');
        this.startup.mark('verified');
      }
      this.device = { serviceUrl, deviceId: String(stored.deviceId), label: String(stored.label || ''), token };
      this.publish({ configured: true, pairingPending: false, retryPairing: false, serviceUrl, deviceLabel: this.device.label, connection: 'offline', error: '' });
      return true;
    } catch (error) {
      if (error && (error.code !== 'ENOENT' || this.startup)) {
        const reason = error.code ? '原配對檔案無法讀取，請確認後重試' : error.message;
        this.publish({ pairingPending: false, retryPairing: reason !== EXPIRED_PAIRING,
          connection: 'error', error: reason === EXPIRED_PAIRING ? EXPIRED_PAIRING : `讀取配對資料失敗：${reason}` });
      }
      return false;
    }
  }

  async loadCache() {
    try {
      const cache = JSON.parse(await fsp.readFile(this.cachePath(), 'utf8'));
      const schedule = validScheduleCache(cache.schedule);
      this.publish({
        roster: validRoster(cache.roster),
        rosterErrors: Array.isArray(cache.rosterErrors) ? cache.rosterErrors.map(String).slice(0, 100) : [],
        schedule,
        utmostSharing: validUtmostSharing(cache.utmostSharing),
        assignmentStats: validAssignmentStats(cache.assignmentStats),
        fetchedAt: String(cache.fetchedAt || ''),
        stale: true
      });
      this.armScheduleExpiry(schedule);
      if (cache.schedule && !schedule) await this.persistCache().catch(() => {});
    } catch {}
  }

  async start(allowRestart = false) {
    if (this.pairingBusy || this.device) return;
    this.pairingBusy = true;
    this.stopped = false;
    try {
      await this.loadCache();
      const loaded = await this.loadDevice(allowRestart);
      if (loaded !== true) return loaded;
      this.connect();
      this.refreshBootstrap().catch(() => {});
    } finally { this.pairingBusy = false; }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.connectedOnce = false;
    this.bootstrapGeneration += 1;
    this.bootstrapRefreshPromise = null;
    this.assignmentDraft = null;
    clearTimeout(this.scheduleExpiryTimer);
    this.scheduleExpiryTimer = null;
    if (this.socket) {
      try { this.socket.close(1000, 'app closing'); } catch {}
      this.socket = null;
    }
  }

  expirePairing() {
    this.stop();
    // Daily data keeps its normal expiry while waiting for a new pairing.
    this.armScheduleExpiry();
    this.publish({ connection: 'error', error: EXPIRED_PAIRING, stale: true });
  }

  async pair({ serviceUrl, installKey, label }) {
    if (this.pairingBusy || this.state.retryPairing || this.state.pairingPending) throw new Error('請先重試原有配對');
    if (this.device || (fs.existsSync(this.devicePath()) && !(this.state.error === EXPIRED_PAIRING && this.startup?.revoked))) {
      throw new Error('這台電腦已保留配對，請先確認或解除原有配對');
    }
    this.pairingBusy = true;
    try { return await this.registerDevice({ serviceUrl, installKey, label }); }
    finally { this.pairingBusy = false; }
  }

  async registerDevice({ serviceUrl, installKey, label }) {
    const normalizedUrl = normalizeServiceUrl(serviceUrl, !app.isPackaged);
    const key = String(installKey || '').trim();
    const deviceLabel = String(label || '').trim().slice(0, 80) || `${process.platform === 'darwin' ? 'Mac' : 'Windows'} 主持人電腦`;
    if (key.length < 16 || key.length > 512) throw new Error('安裝金鑰格式不正確');
    const response = await fetch(`${normalizedUrl}/v1/devices/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ installKey: key, label: deviceLabel }),
      signal: AbortSignal.timeout(15_000)
    });
    const data = await responseJsonLimited(response);
    if (!response.ok || !data.ok || !data.deviceToken || !data.deviceId) throw new Error(data.error || `配對失敗（HTTP ${response.status}）`);
    if (!safeStorage.isEncryptionAvailable()) throw new Error('作業系統安全儲存目前無法使用');
    if (fs.existsSync(this.devicePath()) && !this.startup?.revoked) throw new Error('原有配對已變更，請重新開啟程式');
    await writePrivateJson(this.devicePath(), {
      serviceUrl: normalizedUrl,
      deviceId: String(data.deviceId),
      label: deviceLabel,
      storage: this.startup?.legacy ? 'legacy' : 'current',
      encryptedToken: safeStorage.encryptString(String(data.deviceToken)).toString('base64')
    });
    this.startup?.clear();
    this.stop();
    this.device = { serviceUrl: normalizedUrl, deviceId: String(data.deviceId), label: deviceLabel, token: String(data.deviceToken) };
    this.publish({ configured: true, retryPairing: false, serviceUrl: normalizedUrl, deviceLabel, connection: 'connecting', error: '' });
    this.stopped = false;
    this.connect();
    await this.refreshBootstrap().catch((error) => {
      this.publish({ error: error.message, stale: true });
    });
    return this.publicState();
  }

  async unpair() {
    if (this.pairingBusy) throw new Error('請先等候原配對檢查完成');
    if (!this.device && this.state.retryPairing) throw new Error('請先重試原有配對');
    const device = this.device;
    this.stop();
    if (device && !this.localTrial) {
      await fetch(`${device.serviceUrl}/v1/devices/current`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${device.token}` },
        signal: AbortSignal.timeout(8_000)
      }).catch(() => {});
    }
    this.device = null;
    await fsp.unlink(this.devicePath()).catch(error => { if (error.code !== 'ENOENT') throw error; });
    this.startup?.clear();
    this.publish({
      configured: false,
      serviceUrl: '',
      deviceLabel: '',
      connection: 'unconfigured',
      error: '',
      snapshot: { ...EMPTY_SNAPSHOT }
    });
    return this.publicState();
  }

  applyBootstrap(data) {
    const roster = validRoster(data.roster);
    const schedule = createScheduleCacheEntry(data.schedule);
    const rosterErrors = Array.isArray(data.rosterErrors) ? data.rosterErrors.map(String).slice(0, 100) : [];
    const utmostSharing = validUtmostSharing(data.utmostSharing);
    const assignmentStats = validAssignmentStats(data.assignmentStats);
    if (this.localTrial) {
      try {
        const local = validAssignmentStats(JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'trial-assignments.json'), 'utf8')));
        if (local.date === appDateKey()) assignmentStats.currentAssignment = local.currentAssignment;
      } catch {}
    }

    const fetchedAt = String(data.fetchedAt || new Date().toISOString());
    this.publish({
      roster,
      rosterErrors,
      schedule,
      utmostSharing,
      assignmentStats,
      snapshot: validSnapshot(data.snapshot),
      stale: data.stale === true,
      fetchedAt,
      error: data.error ? String(data.error) : ''
    });
    this.armScheduleExpiry(schedule);
    this.persistCache().catch(() => {});
  }

  async weeklySongs(input) {
    const day = appDateKey();
    const device = this.device;
    if (!device || this.localTrial) {
      const Songs = require('./song-history');
      const file = path.join(app.getPath('userData'), this.localTrial ? 'trial-songs.json' : 'local-songs.json');
      let history = {};
      try { history = JSON.parse(await fsp.readFile(file, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (input) {
        history = Songs.select(history, day, input);
        await writePrivateJson(file, history);
      }
      return { local: true, ...Songs.summary(history, day) };
    }
    const response = await fetch(device.serviceUrl + '/v1/songs', {
      method: input ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + device.token, 'x-reading-date': day, 'content-type': 'application/json' },
      body: input ? JSON.stringify(input) : undefined, signal: AbortSignal.timeout(10000)
    });
    if (response.status === 404) throw new Error('共用服務尚未支援選曲紀錄');
    const result = await responseJsonLimited(response);
    if (!response.ok || !result.ok) throw new Error(result.error || '共用選曲同步失敗');
    return result;
  }

  async saveAssignments({ date, scripture, utmost }) {
    if (date !== appDateKey()) throw new Error('只能安排目前靈修日期的閱讀');
    if (!this.localTrial && !this.device) throw new Error('裝置尚未配對');
    if (!this.localTrial && this.stopped && this.state.connection === 'error') throw new Error(this.state.error);
    const device = this.device;
    const generation = this.bootstrapGeneration;
    const draft = { date, currentAssignment: normalizeAssignment({ scripture, utmost }), error: '' };
    this.assignmentDraft = draft;
    this.publish();
    const save = (this.assignmentSaveQueue || Promise.resolve()).then(async () => {
      // A newer complete selection can replace a write that has not started yet.
      if (this.assignmentDraft !== draft || date !== appDateKey()) return this.publicState();
      let assignmentStats;
      try {
        assignmentStats = await this.writeAssignments(draft, device);
      } catch (error) {
        if (this.assignmentDraft !== draft || date !== appDateKey()) return this.publicState();
        draft.error = `閱讀安排未儲存：${error.message}`;
        this.publish();
        throw error;
      }
      if (generation !== this.bootstrapGeneration || date !== appDateKey()) return this.publicState();
      if (this.assignmentDraft === draft) this.assignmentDraft = null;
      this.publish({ assignmentStats });
      if (!this.localTrial) await this.persistCache().catch(() => {});
      return this.publicState();
    });
    const tracked = save.catch(() => {}).finally(() => {
      if (this.assignmentSaveQueue === tracked) this.assignmentSaveQueue = null;
    });
    this.assignmentSaveQueue = tracked;
    return save;
  }

  async writeAssignments({ date, currentAssignment }, device) {
    if (this.localTrial) {
      const assignmentStats = validAssignmentStats({ ...this.state.assignmentStats, date, currentAssignment });
      await writePrivateJson(path.join(app.getPath('userData'), 'trial-assignments.json'), assignmentStats);
      return assignmentStats;
    }
    const response = await fetch(`${device.serviceUrl}/v1/assignments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${device.token}`,
        'x-reading-date': date,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ date, ...currentAssignment }),
      signal: AbortSignal.timeout(15_000)
    });
    const data = await responseJsonLimited(response);
    if (!response.ok || !data.ok) throw new Error(data.error || `更新閱讀安排失敗（HTTP ${response.status}）`);
    const stats = validAssignmentStats(data.assignmentStats);
    // Older services silently discard a reader's second slot. Keep the local
    // draft and surface the failed write rather than claiming it was saved.
    if (currentAssignment.utmost.some((id, i) => id && stats.currentAssignment.utmost[i] !== id)) {
      throw new Error('同步服務未完整保留段落，請確認服務版本再試');
    }
    return stats;
  }

  async fetchBootstrap(device, generation) {
    if (!device) throw new Error('裝置尚未配對');
    if (this.stopped && this.state.connection === 'error') throw new Error(this.state.error);
    const requestedDay = appDateKey();
    const assignmentStatsAtRequest = this.state.assignmentStats;
    let response;
    try {
      response = await fetch(`${device.serviceUrl}/v1/bootstrap`, {
        headers: { 'x-reading-date': requestedDay, authorization: `Bearer ${device.token}` },
        signal: AbortSignal.timeout(20_000)
      });
    } catch (error) {
      if (generation !== this.bootstrapGeneration || device !== this.device) return this.publicState();
      this.publish({ error: `同步失敗：${error.message}`, stale: true });
      throw error;
    }
    const denied = response.status === 401 || response.status === 403;
    const data = denied ? null : await responseJsonLimited(response);
    if (generation !== this.bootstrapGeneration || device !== this.device) return this.publicState();
    if (denied) {
      this.expirePairing();
      throw new Error(EXPIRED_PAIRING);
    }
    if (!response.ok || !data.ok) {
      const error = new Error(data.error || `同步失敗（HTTP ${response.status}）`);
      this.publish({ error: error.message, stale: true });
      throw error;
    }
    if (requestedDay !== appDateKey()) return this.publicState();
    // A slow bootstrap may return the assignment from before a successful save.
    if (assignmentStatsAtRequest !== this.state.assignmentStats && this.state.assignmentStats.date === appDateKey()) {
      data.assignmentStats = this.state.assignmentStats;
    }
    this.applyBootstrap(data);
    return this.publicState();
  }

  refreshBootstrap() {
    if (this.bootstrapRefreshPromise) return this.bootstrapRefreshPromise;
    const generation = this.bootstrapGeneration;
    const request = this.fetchBootstrap(this.device, generation);
    const tracked = request.finally(() => {
      if (this.bootstrapRefreshPromise === tracked) this.bootstrapRefreshPromise = null;
    });
    this.bootstrapRefreshPromise = tracked;
    return tracked;
  }

  async scheduleToday({ forceRefresh = false } = {}) {
    await this.clearExpiredScheduleCache();
    if (forceRefresh) await this.clearScheduleCache();
    if (this.device) {
      if (forceRefresh && this.bootstrapRefreshPromise) await this.bootstrapRefreshPromise.catch(() => {});
      let refreshed = false;
      try {
        await this.refreshBootstrap();
        refreshed = true;
      } catch {}
      if (forceRefresh && !refreshed) return null;
    }
    await this.clearExpiredScheduleCache();
    return validScheduleCache(this.state.schedule);
  }

  websocketUrl() {
    const url = new URL(this.device.serviceUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/live`;
    return url.href;
  }

  connect() {
    if (this.stopped || !this.device || this.socket) return;
    this.publish({ connection: 'connecting' });
    const socket = new WebSocket(this.websocketUrl(), {
      headers: { authorization: `Bearer ${this.device.token}` },
      handshakeTimeout: 12_000,
      maxPayload: MAX_RESPONSE_BYTES
    });
    this.socket = socket;
    let rejectedStatus = 0;
    socket.on('open', () => {
      if (this.socket !== socket) return;
      const reconnected = this.connectedOnce;
      this.connectedOnce = true;
      this.reconnectAttempt = 0;
      this.publish({ connection: 'connected', error: '' });
      if (reconnected) this.refreshBootstrap().catch(() => {});
    });
    socket.on('message', (buffer) => {
      if (this.socket !== socket) return;
      try {
        const message = JSON.parse(String(buffer));
        if (message.type === 'snapshot') this.publish({ snapshot: validSnapshot(message.snapshot), connection: 'connected', error: '' });
      } catch {}
    });
    socket.on('error', (error) => {
      if (this.socket !== socket) return;
      const detail = rejectedStatus ? `HTTP ${rejectedStatus}` : error.message;
      this.publish({ connection: 'offline', error: `即時連線中斷：${detail}` });
    });
    socket.on('unexpected-response', (_request, response) => {
      if (this.socket === socket && [401,403].includes(response.statusCode)) {
        this.expirePairing();
        return;
      }
      // Handling this event makes ws leave the failed handshake open until we abort it.
      rejectedStatus = response.statusCode;
      socket.terminate();
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.stopped) return;
      if (this.state.connection !== 'error') this.publish({ connection: 'offline' });
      const delay = Math.min(30_000, 1000 * (2 ** Math.min(this.reconnectAttempt++, 5))) + Math.floor(Math.random() * 500);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, delay);
    });
  }
}

module.exports = {
  pairingStartup,
  SCHEDULE_CACHE_TTL_MS,
  PresenceManager,
  appDateKey,
  createScheduleCacheEntry,
  normalizeServiceUrl,
  validScheduleCache,
  validRoster,
  validSnapshot,
  validUtmostSharing,
  validAssignmentStats
};
