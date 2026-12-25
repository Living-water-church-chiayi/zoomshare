'use strict';

let liveDate = '';
let recoverDate = '';
let mediaReady = '';
let checkRequest = 0;
let pendingSettingsSave = 0;
let savedCutoff;
let lastStage = '';

function sendStage(step = flowStep) {
  if (!window.api.sendStage || !cfg) return;
  const date = appDateKey();
  const reading = isReadingFlowStep(step) && flowStep === step && flowPages[flowPageIndex]?.type === step;
  const page = reading && flowPages[flowPageIndex];
  const material = cachedUtmostDateKey === date && cachedUtmost;
  const bible = cachedBibleKey === readingKey('scripture') && cachedBible;
  const stage = {
    step, date, locked: liveDate, preparationTime: cfg.preparationTime,
    page: reading ? flowPageIndex + 1 : 0, pages: reading ? flowPages.length : 0,
    readers: page?.readerMarkers?.map(item => item.readerIndex) || [],
    paragraphs: page?.numbers || [], recover: step === 'cover' && recoverDate === date,
    video: mediaReady, scripture: scriptureIsCurrent() && bible?.ok ? formatRef() : '',
    material: material?.ok ? [material.label, material.title].filter(Boolean).join('・') : '',
    rest: !!material?.rest, warnings: material?.warnings || [],
    stale: [material, bible].filter(v => v?.stale).map(v => v.savedAt || ''),
    scheduleError: $('scheduleStatus').textContent.startsWith('沿用') && cfg.scheduleEnabled,
    title: currentWorshipAnnouncement().title
  };
  const serialized = JSON.stringify(stage);
  if (lastStage !== serialized) {
    lastStage = serialized;
    window.api.sendStage(stage);
  }
  $('preparationDate').textContent = (appDateParts().preparingTomorrow ? '正在預備明天 ' : '目前日期 ') + date;
}

async function checkVideo() {
  if (!cfg || !window.api.mediaStatus) return;
  const request = ++checkRequest;
  const url = cfg.worshipUrl;
  const status = url && await window.api.mediaStatus(url, 'video', cfg.videoQuality).catch(() => null);
  if (request !== checkRequest || cfg.worshipUrl !== url) return;
  mediaReady = !url ? '尚未選曲' : status?.cached ? '已備妥' : status?.downloading ? '下載中' : '尚未下載';
  sendStage();
}

function setLiveStep(step) {
  if (!window.api.sendStage) return;
  const previousDay = liveDate;
  if (step !== 'cover') {
    liveDate ||= appDateKey();
    DevotionalDate.lock(liveDate);
    document.body.classList.add('presenting');
  } else {
    liveDate = '';
    DevotionalDate.lock('');
    document.body.classList.remove('presenting');
  }
  sendStage(step);
  if (step === 'cover' && previousDay && previousDay !== appDateKey()) {
    refreshDailyReadingData({ forceRefresh: true }).catch(console.warn);
  }
}

function setupSession() {
  savedCutoff = cfg.preparationTime;
  DevotionalDate.configure(savedCutoff);
  $('retrySave').onclick = saveSettings;
  $('preparationTime').onchange = () => {
    const field = $('preparationTime');
    if (!field.reportValidity()) return;
    cfg.preparationTime = field.value;
    saveSettings();
  };
  $('pinToolbar').onchange = () => {
    cfg.pinToolbar = $('pinToolbar').checked;
    saveSettings();
    showToolbar();
  };
  window.api.onStageAction?.(action => {
    if (flowTransitioning || flowLoading) return;
    if (action === 'retry' && flowStep === 'cover') {
      refreshDailyReadingData({ forceRefresh: true }).catch(console.warn);
      prefetch('video').finally(checkVideo);
    } else if (action === 'finish' && isUtmostFinalPage()) {
      recoverDate = liveDate;
      returnToMainCover();
    } else if (action === 'reopen' && flowStep === 'cover' && recoverDate === appDateKey()) {
      closeSettings();
      goFlowStep('utmost', { pageIndex: Number.MAX_SAFE_INTEGER });
    }
  });
  setupSongHistory();
  checkVideo();
}

function setupSongHistory() {
  const panel = $('songs');
  const confirm = $('songConfirm');
  const status = $('songStatus');
  const list = $('songList');
  let history;
  let revision = 0;
  async function load(input) {
    const token = ++revision;
    confirm.disabled = true;
    $('songRefresh').disabled = true;
    status.textContent = input ? '正在儲存選曲…' : '正在讀取紀錄…';
    try {
      const data = await window.api.weeklySongs(input);
      if (token !== revision) return;
      if (data.error) throw new Error(data.error);
      history = data;
      $('songScope').textContent = (data.local ? '僅存這台電腦' : '已配對同工共用') + ' · ' + data.week + ' 起的一週';
      list.replaceChildren();
      function row(label, song) {
        const line = document.createElement('div');
        const text = document.createElement('span');
        text.textContent = label + '　' + (song?.title || '尚無紀錄');
        line.append(text);
        if (song) {
          const use = document.createElement('button');
          use.textContent = '套用';
          use.type = 'button';
          use.setAttribute('aria-label', '套用 ' + song.title);
          use.onclick = () => {
            const url = 'https://youtu.be/' + song.id;
            const field = $('inWorshipUrl');
            field.value = url;
            field.dispatchEvent(new Event('input'));
            $('inWorshipTitle').value = song.title;
            $('inWorshipTitle').dataset.url = url;
            field.dispatchEvent(new Event('change'));
            status.textContent = '已套用到本機。確認後才會更新本週紀錄。';
          };
          line.append(use);
        }
        list.append(line);
      }
      row('本週', data.current);
      row('上週', data.previous);
      if (data.top.length) {
        const heading = document.createElement('strong');
        heading.textContent = '常用排行';
        list.append(heading);
      }
      for (const item of data.top) row('常用 ' + item.count + ' 週', item);
      const older = data.recent.filter(item => item.date !== data.week && item.date !== data.previous?.date);
      if (older.length) {
        const heading = document.createElement('strong');
        heading.textContent = '近期選曲';
        list.append(heading);
        for (const item of older) row(item.date, item);
      }
      confirm.textContent = data.current ? '更新本週敬拜' : '選為本週敬拜';
      status.textContent = input ? '本週選曲已儲存' : '最近 104 筆按影片統計，每週只計一次。試聽和套用不計入。';
      confirm.disabled = false;
    } catch (error) {
      status.textContent = '選曲尚未同步。' + error.message;
    } finally { if (token === revision) $('songRefresh').disabled = false; }
  }
  panel.addEventListener('refresh-songs', () => load());
  panel.ontoggle = () => { if (panel.open) load(); };
  $('songRefresh').onclick = () => load();
  confirm.onclick = () => {
    const id = youtubeVideoId($('inWorshipUrl').value);
    const title = $('inWorshipTitle').value.trim();
    if (id.length !== 11 || !title) { status.textContent = '請先確認影片連結並填寫歌名'; return; }
    const current = history.current;
    if (current && (current.id !== id || current.title !== title) &&
        !window.confirm('確定將本週的「' + current.title + '」換成「' + title + '」？')) return;
    load({ id, title, week: history.week, revision: current?.revision || 0 });
  };
}
