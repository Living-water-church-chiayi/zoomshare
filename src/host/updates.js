'use strict';

function setupHostUpdates() {
  const panel = $('appUpdate');
  const install = $('installUpdate');
  const later = $('deferUpdate');
  const check = $('checkUpdate');
  const meter = $('updateMeter');
  let revision = -1;

  function render(state) {
    // The initial snapshot or the result of a click can arrive after an event.
    if (!state || state.revision < revision) return;
    revision = state.revision;
    const { phase, current, version, manual, percent, deferred, live } = state;
    const canAct = ['available', 'ready', 'error'].includes(phase);
    const downloading = phase === 'downloading';
    const working = downloading || phase === 'preparing' || phase === 'installing';
    $('updateTools').hidden = live || phase === 'development';
    $('updateVersion').textContent = '目前版本 ' + current;
    check.disabled = working || phase === 'checking';
    check.textContent = deferred ? '查看更新' : '檢查軟體更新';
    const feedback = {
      checking: '正在檢查更新…',
      current: '已是最新版本',
      pending: '新版正在發布，請稍後再檢查。',
      'check-error': '無法檢查更新，請確認網路後重試。'
    };
    $('updateFeedback').textContent = feedback[phase] || '';
    panel.hidden = live || deferred || !(canAct || working);
    if (panel.hidden) return;

    const headlines = {
      available: '可更新至 ' + version,
      downloading: '正在下載 ' + version,
      preparing: '正在準備安裝…',
      ready: version + ' 已下載完成',
      installing: '正在安裝並重新啟動…',
      error: '更新未完成'
    };
    panel.dataset.phase = phase;
    const title = headlines[phase];
    if ($('updateHeadline').textContent !== title) $('updateHeadline').textContent = title;
    const detail = state.message || (manual ? '請將 App 拖到「應用程式」後再開啟。' : '');
    $('updateDetail').hidden = !detail;
    if ($('updateDetail').textContent !== detail) $('updateDetail').textContent = detail;
    meter.hidden = !downloading || percent == null;
    $('updatePercent').textContent = meter.hidden ? '' : percent + '%';
    if (!meter.hidden) meter.value = percent;
    $('updateActions').hidden = !canAct;
    install.textContent = manual ? '前往下載頁' : phase === 'error' ? '重試更新並重啟' : '更新並重啟';
    later.textContent = state.afterMeeting ? '下次開啟提醒' : '聚會後提醒';
  }

  async function send(action) {
    try {
      const state = await window.hostApi.appUpdate(action, revision);
      render(state);
      if (action === 'check' && !panel.hidden) {
        if ($('setupView').contains(panel)) panel.scrollIntoView({ block: 'nearest' });
        install.focus({ preventScroll: true });
      }
    } catch {
      $('updateFeedback').textContent = '無法取得更新狀態，請重新開啟主持台。';
    }
  }

  install.onclick = () => send('update');
  later.onclick = () => send('later');
  check.onclick = () => send('check');
  window.hostApi.onUpdateState(render);
  send('state');
}
