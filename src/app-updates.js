'use strict';

// Both windows observe one download. Only the original window owns its
// restart request; a meeting cancels that request for either window.
function createAppUpdates({ enabled, current, manual, lookup, download, install, openRelease, flush, notify }) {
  let state = { revision: 0, current, manual, phase: enabled ? 'idle' : 'development',
    version: '', percent: null, message: '', live: false, afterMeeting: false, deferred: false };
  let releaseUrl = '';
  let restart = false;

  function patch(fields) {
    state = { ...state, ...fields, revision: state.revision + 1 };
    notify(state);
  }

  function setLive(live) {
    if (live === state.live) return;
    if (live) restart = false;
    // A deferral lasts only until the next return to the cover or app launch.
    patch(live ? { live } : { live, afterMeeting: true, deferred: state.afterMeeting && state.deferred });
  }

  async function check(automatic = false) {
    if (!enabled || ['checking', 'downloading', 'preparing', 'installing'].includes(state.phase)) return;
    if (state.deferred || state.phase === 'ready') {
      patch({ deferred: false });
      return;
    }
    patch({ phase: 'checking', message: '', version: '', percent: null });
    try {
      const latest = await lookup();
      releaseUrl = latest.url;
      patch({
        phase: latest.available ? 'available' : latest.pending ? 'pending' : 'current',
        version: latest.version
      });
    } catch (error) {
      console.warn('檢查應用程式版本失敗', error.message);
      patch({ phase: automatic ? 'idle' : 'check-error' });
    }
  }

  function fail(message) {
    restart = false;
    patch({ phase: 'error', message, percent: null });
  }

  async function update(owner) {
    if (manual) {
      try { await openRelease(releaseUrl); }
      catch { fail('無法開啟下載頁，請再試一次。'); }
      return;
    }
    restart = owner;
    if (state.phase !== 'ready') {
      patch({ phase: 'downloading', message: '', percent: null });
      try {
        const result = await download();
        if (result.noUpdate) {
          restart = false;
          patch({ phase: 'current', version: current });
          return;
        }
        if (!result.ok) throw new Error(result.error);
      } catch (error) {
        console.warn('下載應用程式失敗', error.message);
        fail('請確認網路連線與可用磁碟空間後重試。');
        return;
      }
    }
    // If a meeting began at any point, require a fresh click, even if the
    // meeting has already ended by the time the download finishes.
    patch({ phase: 'preparing', percent: null });
    try { await flush(); }
    catch { fail('資料尚未儲存，請先確認設定和排班。'); return; }
    if (state.live || !restart) {
      patch({ phase: 'ready' });
      return;
    }
    restart = false;
    patch({ phase: 'installing' });
    if (!install().ok) installationFailed();
  }

  function installationFailed() {
    if (state.phase === 'installing') fail('請確認你有權限更新這台電腦上的 App，再試一次。');
  }

  async function command(action, revision, owner = 'host') {
    if (!enabled || state.live || revision !== state.revision) return state;
    if (action === 'check') {
      await check();
    } else if (['available', 'ready', 'error'].includes(state.phase) && !state.deferred) {
      if (action === 'later') patch({ deferred: true });
      if (action === 'update') await update(owner);
    }
    return state;
  }

  return {
    snapshot: () => state,
    start: () => check(true),
    setLive,
    command,
    hostClosed() { if (restart === 'host') restart = false; },
    mainClosed() { restart = false; },
    progress(percent) {
      if (state.phase !== 'downloading' || !Number.isFinite(percent)) return;
      const value = Math.min(100, Math.max(0, Math.round(percent)));
      if (value !== state.percent) patch({ percent: value });
    },
    installationFailed
  };
}

module.exports = { createAppUpdates };
