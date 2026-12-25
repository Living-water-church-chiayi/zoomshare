'use strict';

function setupCoverUpdates() {
  const banner = $('coverUpdate');
  const check = $('softwareCheck');
  const install = $('softwareInstall');
  const meter = $('softwareProgress');
  const status = $('softwareStatus');
  let revision = -1;

  function render(state) {
    if (!state || state.revision < revision) return;
    revision = state.revision;
    const { phase, live, version, current, manual, deferred, percent } = state;
    const action = ['available', 'ready', 'error'].includes(phase);
    const working = ['downloading', 'preparing', 'installing'].includes(phase);
    const label = manual ? '前往下載頁' : phase === 'error' ? '重試更新並重啟' : '更新並重啟';
    const text = {
      development: '開發模式不提供更新', idle: '尚未確認最新版本', checking: '正在檢查更新…',
      current: '已是最新版本', pending: '新版正在發布，請稍後再檢查。',
      'check-error': '無法檢查更新，請確認網路後重試。',
      available: '可更新至 ' + version, ready: version + ' 已下載完成',
      downloading: '正在下載 ' + version + (percent == null ? '…' : ' · ' + percent + '%'),
      preparing: '正在儲存資料…', installing: '正在安裝並重新啟動…', error: '更新未完成'
    }[phase];
    $('appVer').textContent = current;
    $('latestVersion').textContent = version || '—';
    check.disabled = live || working || phase === 'checking' || phase === 'development';
    check.textContent = deferred ? '查看更新' : phase === 'check-error' ? '重新檢查' : '檢查更新';
    install.hidden = live || !action || deferred;
    install.textContent = label;
    const detail = state.message || (manual && action ? '請下載磁碟映像，將 App 拖到「應用程式」後再開啟。' : '');
    status.textContent = live ? '回到封面後可更新軟體。' : [text,detail].filter(Boolean).join(' · ');
    status.classList.toggle('has-error', phase === 'error' || phase === 'check-error');
    meter.hidden = live || phase !== 'downloading';
    if (percent == null) meter.removeAttribute('value');
    else meter.value = percent;
    banner.hidden = live || deferred || !(action || working);
    $('coverUpdateTitle').textContent = text;
    $('coverInstall').hidden = $('coverDefer').hidden = !action;
    $('coverInstall').textContent = label;
    $('coverDefer').textContent = state.afterMeeting ? '下次開啟提醒' : '聚會後提醒';
  }

  async function send(action) {
    if (action !== 'state' && (!isMainCover() || flowTransitioning || liveDate)) return;
    try { render(await window.api.appUpdate(action, revision)); }
    catch { status.textContent = '無法取得更新狀態，請重新檢查。'; }
  }
  check.onclick = () => send('check');
  install.onclick = $('coverInstall').onclick = () => send('update');
  $('coverDefer').onclick = () => send('later');
  window.api.onUpdateState(render);
  send('state');
}