'use strict';

let liveDate = '';
let recoverDate = '';
let checkRequest = 0;
let videoSource = '';
let videoJob = null;
let videoError = '';
let videoDuration = 0;
let durationProbe = null;
let pendingSettingsSave = 0;
let savedCutoff;
let lastStage = '';
let songDay = '';
let activeSongDay = '';
let songDraft;
let activeMediaReady = '';

function songForDay(day = appDateKey()) {
  return cfg.worshipByDate?.[day] || {};
}

function editorSong() {
  return songDraft || cfg;
}

function songFields(song) {
  return { worshipUrl: song.worshipUrl || '', worshipTitle: song.worshipTitle || '', worshipTitleUrl: song.worshipTitleUrl || '',
    worshipStartSeconds: song.worshipStartSeconds || 0, worshipEndSeconds: song.worshipEndSeconds ?? null,
    worshipFadeInSeconds: song.worshipFadeInSeconds ?? 1, worshipFadeOutSeconds: song.worshipFadeOutSeconds ?? 1 };
}

// Use the same 64 available dates as the picker, including weeks that cross New Year.
function renderSongWeek() {
  const strip = $('songWeek');
  const selected = new Date(songDay + 'T00:00Z');
  const tuesday = selected.getTime() - (selected.getUTCDay() - 2) * 86400000;
  for (let i = 0; i < 4; i++) {
    const date = new Date(tuesday + i * 86400000);
    const key = date.toISOString().slice(0, 10);
    const choice = strip.children[i] || document.createElement('button');
    if (!choice.parentNode) {
      choice.type = 'button';
      choice.append(document.createElement('span'), document.createElement('span'), document.createElement('strong'));
      choice.onclick = () => selectSongDay(choice.dataset.date);
      strip.appendChild(choice);
    }
    choice.dataset.date = key;
    choice.disabled = key < activeSongDay || key > $('songDay').lastElementChild.value;
    choice.setAttribute('aria-pressed', String(songDay === key));
    choice.children[0].textContent = '週' + '二三四五'[i];
    choice.children[1].textContent = `${date.getUTCMonth()+1}/${date.getUTCDate()}`;
    const plan = songForDay(key);
    const title = plan.worshipTitle || (plan.worshipUrl ? '未填歌名' : '尚未選曲');
    choice.classList.toggle('unplanned', !plan.worshipTitle && !plan.worshipUrl);
    choice.lastElementChild.textContent = choice.disabled ? '未開放' : title;
    choice.title = `${key} · ${choice.lastElementChild.textContent}`;
  }
}

function showSongScope() {
  const other = songDay !== activeSongDay;
  renderSongWeek();
  $('songToday').hidden = !other;
  $('songDayHint').textContent = songDay.slice(5).replace('-', '/') + ' 選曲';
  $('songConfirm').hidden = other;
  $('songs').dispatchEvent(new Event('check-selection'));
}

function saveSongDraft() {
  if (!songDay || JSON.stringify(songFields(songForDay(songDay))) === JSON.stringify(songDraft)) return;
  cfg.worshipByDate[songDay] = { ...songDraft };
  showSongScope();
}

function selectSongDay(day) {
  if (day !== activeSongDay && (day < activeSongDay || !DevotionalDate.isClassDay(day))) return;
  manualWorshipTitleRequestToken++;
  songDay = day;
  songDraft = songFields(songForDay(day));
  $('songDay').value = day;
  fillSongFields();
  showSongScope();
  $('settingsSaveHint').classList.remove('has-error');
  $('settingsSaveHint').textContent = $('retrySave').hidden ? '自動儲存至本機' : '儲存失敗';
  checkVideo();
  updateRangeTracks();
}

function syncSongDay() {
  const date = appDateKey();
  if (activeSongDay === date) return;
  const initial = !activeSongDay;
  const keepSelection = songDay !== activeSongDay && songDay >= date;
  activeSongDay = date;
  activeMediaReady = '';
  const options = [];
  for (let day = date, i = 0; i < 64; day = DevotionalDate.nextClassDay(day), i++) {
    const weekday = '日一二三四五六'[new Date(day + 'T00:00Z').getUTCDay()];
    options.push(new Option(`${day}（週${weekday}）${i ? '' : ' · 本次'}`, day));
  }
  $('songDay').replaceChildren(...options);
  selectSongDay(keepSelection ? songDay : date);
  if (!initial && !$('settingsPanel').classList.contains('hidden')) $('songs').dispatchEvent(new Event('refresh-songs'));
}

function setupSongDays() {
  cfg.worshipByDate ||= {};
  $('songDay').onchange = event => selectSongDay(event.target.value);
  $('songToday').onclick = () => selectSongDay(activeSongDay);
  $('dailyLink').onclick = () => selectSettingsTab('daily', true);
  syncSongDay();
}

function sendStage(step = flowStep) {
  if (!window.api.sendStage || !cfg) return;
  const date = appDateKey();
  const reading = isReadingFlowStep(step) && flowStep === step && flowPages[flowPageIndex]?.type === step;
  const page = reading && flowPages[flowPageIndex];
  const nextPage = reading && flowPages[flowPageIndex + 1];
  const material = cachedUtmostDateKey === date && cachedUtmost;
  const bible = cachedBibleKey === readingKey('scripture') && cachedBible;
  const stage = {
    step, date, locked: liveDate, preparationTime: cfg.preparationTime,
    page: reading ? flowPageIndex + 1 : 0, pages: reading ? flowPages.length : 0,
    readers: page?.readerMarkers?.map(item => item.readerIndex) || [],
    nextReader: nextPage?.readerMarkers?.[0]?.readerIndex,
    nextParagraph: nextPage?.numbers?.[0],
    paragraphs: page?.numbers || [], recover: step === 'cover' && recoverDate === date,
    video: activeMediaReady, scripture: scriptureIsCurrent() && bible?.ok ? formatRef() : '',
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
  $('meetingDateLabel').textContent = liveDate ? '聚會日期已鎖定' : '聚會日期';
  $('preparationDate').textContent = date.replaceAll('-', '/') + ' 週' + '日一二三四五六'[new Date(date).getUTCDay()];
  $('currentMeeting').textContent = '本次聚會　' + date.slice(5).replace('-', '/');
  $('currentScripture').textContent = stage.rest ? '休息日' : stage.scripture || '經文待確認';
  $('currentMaterial').textContent = $('materialPreview').textContent || coverMaterial();
}

function showVideoStatus(state, error = '') {
  if (songDay === activeSongDay) activeMediaReady = state;
  videoError = error;
  $('videoStatus').textContent = error ? state + ' · ' + error : state;
  $('videoStatus').classList.toggle('has-error', !!error);
  $('retryVideo').hidden = !error && state !== '尚未下載';
  $('retryVideo').textContent = error ? '重試下載' : '立即準備';
  $('tryIn').disabled = $('tryOut').disabled = state !== '已備妥';
  sendStage();
}

function syncVideoSource() {
  const url = editorSong().worshipUrl;
  const source = JSON.stringify([songDay, url, cfg.videoQuality]);
  if (source === videoSource) return;
  videoSource = source;
  checkRequest++;
  videoJob = null;
  videoDuration = 0;
  durationProbe = null;
  const old = downloadProgressStates.get('video');
  if (old) handleMediaProgress({ kind: 'video', phase: 'clear', url });
  showVideoStatus(url ? '確認影片中…' : '尚未選曲');
  updateRangeTracks();
}

function measureVideo(path) {
  if (!path || durationProbe || videoDuration) return;
  const probe = document.createElement('video');
  durationProbe = probe;
  probe.preload = 'metadata';
  probe.muted = true;
  probe.onloadedmetadata = () => {
    if (probe !== durationProbe || !Number.isFinite(probe.duration)) return;
    videoDuration = probe.duration;
    updateRangeTracks();
    if (!$('settingsPanel').classList.contains('hidden')) collectSongSettings();
  };
  probe.onerror = () => { if (probe === durationProbe) durationProbe = null; };
  probe.src = path;
}

async function checkVideo() {
  if (!cfg || !window.api.mediaStatus) return;
  syncVideoSource();
  if (videoJob || videoError || !editorSong().worshipUrl) return;
  const request = ++checkRequest;
  const url = editorSong().worshipUrl;
  const status = url && await window.api.mediaStatus(url, 'video', cfg.videoQuality).catch(() => null);
  if (request !== checkRequest || editorSong().worshipUrl !== url) return;
  showVideoStatus(status?.cached ? '已備妥' : status?.downloading ? '下載中' : '尚未下載');
  if (status?.cached) measureVideo(status.path);
}

function prepareVideo() {
  syncVideoSource();
  if (videoJob) return videoJob;
  const url = editorSong().worshipUrl;
  const quality = cfg.videoQuality;
  checkRequest++;
  showVideoStatus('準備中…');
  const job = window.api.ensureMedia(url, 'video', quality)
    .catch(error => ({ ok: false, error: error.message }))
    .then(result => {
      if (job !== videoJob || url !== editorSong().worshipUrl || quality !== cfg.videoQuality) return null;
      videoJob = null;
      if (downloadProgressStates.has('video')) handleMediaProgress({ kind: 'video', url, phase: 'clear' });
      if (result.ok) {
        showVideoStatus('已備妥');
        measureVideo(result.visualPath || result.path);
      } else showVideoStatus('下載失敗', result.error || '請確認網路和影片連結');
      return result;
    });
  videoJob = job;
  return job;
}

function updateRangeTracks() {
  const start = editorSong().worshipStartSeconds || 0;
  const end = editorSong().worshipEndSeconds ?? videoDuration;
  const ready = videoDuration >= 1;
  $('rangeTracks').hidden = !ready;
  $('rangeDuration').textContent = ready ? `全長 ${fmtTime(videoDuration)} · 選取 ${fmtTime(Math.max(0,end - start))}` : '影片備妥後可拖曳';
  if (ready) {
    for (const [edge, seconds] of [['start',start],['end',end]]) {
      const track = $(edge + 'Track');
      track.max = Math.ceil(videoDuration);
      track.value = Math.ceil(seconds);
      track.setAttribute('aria-valuetext', fmtTime(seconds));
    }
  }
  for (const button of document.querySelectorAll('[data-adjust]')) {
    const delta = Number(button.value);
    button.disabled = button.dataset.adjust === 'start'
      ? start + delta < 0 || (end > 0 && start + delta >= end)
      : !end || end + delta <= start || (ready && end + delta > Math.ceil(videoDuration));
  }
}

function setupVideoControls() {
  $('retryVideo').onclick = () => prepareVideo();
  function move(edge, position, save) {
    const start = editorSong().worshipStartSeconds || 0;
    const end = editorSong().worshipEndSeconds ?? videoDuration;
    if (edge === 'start') {
      const next = Math.max(0, end ? Math.min(position, Math.ceil(end) - 1) : position);
      fillWorshipTime('worshipStart', next || null);
    } else {
      const next = Math.max(start + 1, position);
      fillWorshipTime('worshipEnd', videoDuration && next >= videoDuration ? null : next);
    }
    collectSongSettings();
    if (save) saveSettings();
  }
  for (const edge of ['start','end']) {
    const track = $(edge + 'Track');
    track.oninput = () => move(edge, Number(track.value), false);
    track.onchange = () => saveSettings();
  }
  for (const button of document.querySelectorAll('[data-adjust]')) {
    button.onclick = () => {
      const edge = button.dataset.adjust;
      const current = edge === 'start' ? editorSong().worshipStartSeconds || 0 : editorSong().worshipEndSeconds ?? Math.ceil(videoDuration);
      move(edge, current + Number(button.value), true);
    };
  }
}

function setLiveStep(step) {
  if (!window.api.sendStage) return;
  if (step === 'worship' && settingsTrial) { sendStage('worship'); return; }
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
  syncSongDay();
  if (!settingsTrial && songDay !== activeSongDay && (step === 'worship' || document.body.classList.contains('presenting'))) selectSongDay(activeSongDay);
  sendStage(step);
  if (step === 'cover' && previousDay && previousDay !== appDateKey()) {
    refreshDailyReadingData({ forceRefresh: true }).catch(console.warn);
  }
}

function setupSession() {
  setupVideoControls();
  window.addEventListener('storage', event => {
    if (event.key === 'hostTheme' || event.key === null) applyLocalTheme();
  });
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
  setupSongDays();
}

function setupSongHistory() {
  const panel = $('songs');
  const confirm = $('songConfirm');
  const status = $('songStatus');
  const list = $('songList');
  let history;
  let revision = 0;
  const summary = $('weeklySummary');
  function renderSummary() {
    if (songDay !== activeSongDay) {
      summary.textContent = '可套用常用歌曲，不更新本週紀錄';
      return;
    }
    if (!history) return;
    const choice = history.current;
    const match = choice && choice.id === youtubeVideoId($('inWorshipUrl').value) && choice.title === $('inWorshipTitle').value.trim();
    summary.textContent = (history.local ? '本機紀錄' : '同工共用') + ' · ' +
      (match ? '本週已確認' : choice ? '本週為「' + choice.title + '」 · 與本機設定不同' : '本週尚未確認選曲');
  }
  for (const id of ['inWorshipUrl', 'inWorshipTitle']) $(id).addEventListener('input', renderSummary);
  $('inWorshipUrl').addEventListener('change', renderSummary);
  async function load(input) {
    const token = ++revision;
    summary.textContent = input ? '正在更新本週選曲…' : '正在確認本週選曲…';
    confirm.disabled = true;
    $('songRefresh').disabled = true;
    status.textContent = input ? '正在儲存選曲…' : '正在讀取紀錄…';
    try {
      const data = await window.api.weeklySongs(input);
      if (token !== revision) return;
      if (data.error) throw new Error(data.error);
      history = data;
      renderSummary();
      $('songScope').textContent = (data.local ? '僅存這台電腦' : '已配對同工共用') + ' · ' + data.week + ' 起的一週';
      list.replaceChildren();
      function row(label, song) {
        const line = document.createElement('div');
        const when = document.createElement('small');
        when.textContent = label;
        const text = document.createElement('span');
        const title = song ? (song.title || `youtu.be/${song.id}`) : '尚無紀錄';
        text.textContent = title;
        line.append(when, text);
        if (song) {
          const use = document.createElement('button');
          use.textContent = '套用';
          use.type = 'button';
          use.setAttribute('aria-label', '套用 ' + title);
          use.onclick = () => {
            const url = 'https://youtu.be/' + song.id;
            const field = $('inWorshipUrl');
            field.value = url;
            field.dispatchEvent(new Event('input'));
            $('inWorshipTitle').value = song.title || '';
            $('inWorshipTitle').dataset.url = url;
            field.dispatchEvent(new Event('change'));
            status.textContent = '已套用到 ' + songDay + '，未更改本週紀錄。';
          };
          line.append(use);
        }
        list.append(line);
      }
      // Retain access to an undated song from older versions, by choice only.
      const legacyId = youtubeVideoId(cfg.worshipUrl);
      if (legacyId && legacyId !== data.current?.id && legacyId !== data.previous?.id) {
        row('之前使用', { id: legacyId, title: cfg.worshipTitle });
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
      confirm.textContent = data.current ? '更新本週紀錄' : '記入本週紀錄';
      status.textContent = input ? '本週選曲已儲存' : '最近 104 筆按影片統計，每週只計一次。試聽和套用不計入。';
      confirm.disabled = false;
    } catch (error) {
      if (token !== revision) return;
      history = null;
      summary.textContent = '未能確認本週選曲，展開後可重新整理';
      status.textContent = '選曲尚未同步。' + error.message;
    } finally { if (token === revision) $('songRefresh').disabled = false; }
  }
  panel.addEventListener('refresh-songs', () => load());
  panel.addEventListener('check-selection', renderSummary);
  $('songRefresh').onclick = () => load();
  confirm.onclick = () => {
    if (songDay !== activeSongDay || activeSongDay !== appDateKey() || !history) return;
    const id = youtubeVideoId($('inWorshipUrl').value);
    const title = $('inWorshipTitle').value.trim();
    if (id.length !== 11 || !title) { summary.textContent = '請先確認影片連結並填寫歌名'; return; }
    const current = history.current;
    if (current && (current.id !== id || current.title !== title) &&
        !window.confirm('確定將本週的「' + current.title + '」換成「' + title + '」？')) return;
    load({ id, title, week: history.week, revision: current?.revision || 0 });
  };
}
