'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  sendStage: (stage) => ipcRenderer.send('stage:state', stage),
  onStageAction: (fn) => ipcRenderer.on('stage:action', (_event, action) => fn(action)),
  weeklySongs: (input) => ipcRenderer.invoke('songs:weekly', input),
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (cfg) => ipcRenderer.invoke('config:set', cfg),
  saveBackground: (srcPath) => ipcRenderer.invoke('bg:save', srcPath),
  pickImage: () => ipcRenderer.invoke('dialog:pickImage'),

  // 媒體：必要時下載並快取，回傳本地檔 URL（無廣告、流暢）
  ensureMedia: (url, kind, quality) => ipcRenderer.invoke('media:ensure', { url, kind, quality }),
  mediaStatus: (url, kind, quality) => ipcRenderer.invoke('media:status', { url, kind, quality }),
  nativeAudioAvailable: () => ipcRenderer.invoke('native-audio:available'),
  nativeAudioCommand: (command) => ipcRenderer.invoke('native-audio:command', command),
  youtubeMetadata: (url) => ipcRenderer.invoke('youtube:metadata', url),
  onMediaProgress: (cb) => ipcRenderer.on('media:progress', (_e, d) => cb(d)),
  cacheSize: () => ipcRenderer.invoke('cache:size'),
  cleanCache: (keepDays) => ipcRenderer.invoke('cache:clean', keepDays),

  updateYtDlp: () => ipcRenderer.invoke('ytdlp:update'),
  ytDlpVersion: () => ipcRenderer.invoke('ytdlp:version'),
  ytDlpStatus: (check = false) => ipcRenderer.invoke('ytdlp:status', check),

  // App 自動更新
  appVersion: () => ipcRenderer.invoke('app:version'),
  checkAppUpdate: () => ipcRenderer.invoke('app:checkUpdate'),
  downloadAppUpdate: () => ipcRenderer.invoke('app:downloadUpdate'),
  quitAndInstall: () => ipcRenderer.invoke('app:quitAndInstall'),
  onUpdateAvailable: (cb) => ipcRenderer.on('update:available', (_e, d) => cb(d)),
  onNewVersion: (cb) => ipcRenderer.on('app:new-version', (_e, d) => cb(d)),
  onUpdateNone: (cb) => ipcRenderer.on('update:none', (_e, d) => cb(d)),
  onUpdateError: (cb) => ipcRenderer.on('update:error', (_e, d) => cb(d)),
  onUpdateProgress: (cb) => ipcRenderer.on('update:progress', (_e, d) => cb(d)),
  onUpdateDownloaded: (cb) => ipcRenderer.on('update:downloaded', (_e, d) => cb(d)),

  openExternal: (url) => ipcRenderer.invoke('open:external', url),
  openHostConsole: () => ipcRenderer.invoke('host:open'),
  onHostReadingArrow: (callback) => {
    const listener = (_event, key) => callback(key);
    ipcRenderer.on('flow:host-arrow', listener);
    return () => ipcRenderer.removeListener('flow:host-arrow', listener);
  },
  publishWorshipPlayback: (state) => ipcRenderer.send('worship:playback', state),
  scheduleToday: (url, options) => ipcRenderer.invoke('schedule:today', url, options),
  clearExpiredScheduleCache: () => ipcRenderer.invoke('schedule:clear-expired'),
  onDevotional: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('devotional:changed', listener);
    return () => ipcRenderer.removeListener('devotional:changed', listener);
  },
  utmostToday: () => ipcRenderer.invoke('utmost:today'),
  biblePassage: (ref) => ipcRenderer.invoke('bible:passage', ref),
  setWindowMode: (mode) => ipcRenderer.invoke('win:mode', mode),
  onWindowPointerActivity: (cb) => ipcRenderer.on('win:pointer-activity', (_event, detail) => cb(detail)),
  startWindowDrag: (point) => ipcRenderer.send('win:drag-start', point),
  moveWindowDrag: (point) => ipcRenderer.send('win:drag-move', point),
  endWindowDrag: () => ipcRenderer.send('win:drag-end'),
  minimizeWindow: () => ipcRenderer.invoke('win:minimize'),
  closeWindow: () => ipcRenderer.invoke('win:close'),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  writeClipboard: (text) => ipcRenderer.invoke('clipboard:write', text),
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } }
});
