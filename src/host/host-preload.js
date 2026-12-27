'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hostApi', {
  platform: process.platform,
  appUpdate: (action, revision) => ipcRenderer.invoke('host:app-update', action, revision),
  onUpdateState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('host:update-state', listener);
    return () => ipcRenderer.removeListener('host:update-state', listener);
  },
  stage: () => ipcRenderer.invoke('stage:current'),
  onStage: (fn) => ipcRenderer.on('stage:state', (_event, stage) => fn(stage)),
  stageAction: (action) => ipcRenderer.send('stage:action', action),
  getState: () => ipcRenderer.invoke('presence:state'),
  retryPairing: () => ipcRenderer.invoke('presence:retry'),
  pair: (settings) => ipcRenderer.invoke('presence:pair', settings),
  unpair: () => ipcRenderer.invoke('presence:unpair'),
  refresh: () => ipcRenderer.invoke('presence:refresh'),
  saveAssignments: (assignments) => ipcRenderer.invoke('presence:assignments', assignments),
  onDevotional: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('devotional:changed', listener);
    return () => ipcRenderer.removeListener('devotional:changed', listener);
  },
  utmostToday: () => ipcRenderer.invoke('host:utmost-today'),
  scriptureCurrent: () => ipcRenderer.invoke('host:scripture-current'),
  worshipPlayback: () => ipcRenderer.invoke('host:worship-playback'),
  onWorshipPlayback: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('host:worship-playback', listener);
    return () => ipcRenderer.removeListener('host:worship-playback', listener);
  },
  openRosterSheet: () => ipcRenderer.invoke('host:open-roster-sheet'),
  close: () => ipcRenderer.invoke('host:close'),
  navigateReading: (key) => ipcRenderer.send('host:reading-arrow', key),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('presence:state', listener);
    return () => ipcRenderer.removeListener('presence:state', listener);
  },
  onScriptureCurrent: (callback) => {
    const listener = (_event, scripture) => callback(scripture);
    ipcRenderer.on('host:scripture-current', listener);
    return () => ipcRenderer.removeListener('host:scripture-current', listener);
  }
});
