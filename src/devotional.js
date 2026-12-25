'use strict';

const { parseCsv: csv } = require('./sheet-csv.mjs');
const { dateKey } = require('./devotional-date');
const UTMOST = '竭誠獻上';
const BREAD = '靈命日糧';
const MANUAL = '嚴肅會';
const PLAN = '20270105';
const LIBRARY = '20270106';

// These two tabs live in the reading workbook. The original six Bible columns
// and the independently maintained list of presenters stay untouched.
function sheetUrl(workbook, gid) {
  const id = String(workbook).match(/\/spreadsheets\/d\/([\w-]+)/)?.[1];
  if (!id) throw new Error('請確認讀經試算表網址');
  return 'https://docs.google.com/spreadsheets/d/' + id + '/export?format=csv&gid=' + gid;
}

function chooseReading(rows, key) {
  if (rows[0]?.[0] !== '日期' || rows[0]?.[1] !== '教材') throw new Error('請確認靈修教材分頁');
  const active = rows.slice(1).filter(row => /^(true|是|1)$/i.test(row[4]));
  const matches = active.filter(([date]) => {
    const parts = date.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
    return parts && [parts[1], ...parts.slice(2).map(n => n.padStart(2, '0'))].join('-') === key;
  });
  const choices = matches.length ? matches : active.filter(row => row[0] === '預設');
  if (choices.length > 1) throw new Error('靈修教材有重複啟用的日期或預設值');
  if (!choices.length) return { label: UTMOST };
  const [date, label, first, second] = choices[0];
  if (label === UTMOST || label === BREAD) return { label };
  const note = choices[0][5] || '';
  // The current plan also has enabled rows with a holiday in F and empty B–D.
  const holiday = !label && !first && !second && /(?:休息|暫停聚會|停課)$/.test(note);
  if (date !== '預設' && (holiday || ['休息', '暫停聚會'].includes(label))) return { label: '休息', rest: true, note: note || '暫停聚會' };
  if (![MANUAL, '自訂教材'].includes(label) || date === '預設' || !first || first === second) {
    throw new Error('請確認教材及篇次，預設只能選每日讀物');
  }
  return { label: label === MANUAL ? '嚴肅會禱告手冊' : label, keys: [first, second].filter(Boolean) };
}

function parseCsv(text) {
  return csv(text).map(row => row.map(cell => cell.trim()));
}

function createReader({ getText, utmost, bread, manual, backup }) {
  let pending;
  let last;
  async function load(workbook, now, key) {
    let choice;
    let planReceived = false;
    try {
      const plan = await getText(sheetUrl(workbook, PLAN));
      planReceived = true;
      const rows = parseCsv(plan);
      choice = chooseReading(rows, key);
      const warnings = [];
      const upcoming = [];
      for (let i = 1; i <= 7; i++) {
        const day = new Date(Date.parse(key) + i * 86400000).toISOString().slice(0, 10);
        try {
          for (const id of chooseReading(rows, day).keys || []) upcoming.push({ day, id });
        } catch (error) { warnings.push(day.slice(5) + ' ' + error.message); }
      }
      let library;
      if (choice.keys || upcoming.length) {
        try { library = parseCsv(await getText(sheetUrl(workbook, LIBRARY))); }
        catch (error) {
          if (choice.keys) throw error;
          warnings.push('未能確認未來七天的教材');
        }
        if (library) for (const { day, id } of upcoming) {
          const matches = library.filter(row => row[0] === id);
          if (matches.length !== 1 || (!matches[0][3] && !/^上冊第\d+週$/.test(id))) warnings.push(day.slice(5) + ' ' + id + ' 待確認');
        }
      }
      const { label, keys } = choice;
      let result;
      if (choice.rest) result = { ok: true, rest: true, title: choice.note, body: '' };
      else if (keys) {
        const entries = await Promise.all(keys.map(async id => {
          const matches = library.filter(row => row[0] === id);
          if (matches.length !== 1) throw new Error(id + ' 缺少內容或篇次重複');
          return manual(matches[0]);
        }));
        result = { ok: true, entries, title: keys.join('、'), body: entries.map(e => e.body).join('\n\n') };
      } else {
        result = label === BREAD ? await bread(key) : await utmost(now);
      }
      if (!result.ok) throw new Error(result.error || '文章尚未更新');
      const record = { workbook, key, choice, result: { ...result, label, dateKey: key, warnings, savedAt: new Date().toISOString() } };
      last = record;
      await backup?.write('material', key, workbook, record);
      return record.result;
    } catch (error) {
      const saved = last?.workbook === workbook && last.key === key ? last : await backup?.read('material', key, workbook);
      if (saved && (!planReceived || JSON.stringify(choice) === JSON.stringify(saved.choice))) {
        return { ...saved.result, stale: true, error: error.message };
      }
      if (saved && planReceived) {
        if (last === saved) last = null;
        await backup?.write('material', key, workbook, null);
      }
      // A confirmed plan still identifies the book if the text is missing.
      return { ok: false, dateKey: key, label: choice?.label || '靈修教材',
        ...(choice?.keys && { plannedKeys: choice.keys }), error: error.message };
    }
  }
  return (workbook, now = new Date()) => {
    const key = dateKey(now);
    if (pending?.key === key && pending.workbook === workbook) return pending.promise;
    const promise = load(workbook, now, key).finally(() => {
      if (pending?.promise === promise) pending = null;
    });
    pending = { key, workbook, promise };
    return promise;
  };
}

// Read the JSON model embedded by the Traditional Chinese ODB site, without
// evaluating scripts or using the publication date in place of the reading date.
async function dailyBread(key, getText, toText) {
  const origin = 'https://www.odbm.org';
  const read = async url => {
    const html = await getText(url);
    const model = html.match(/window\._model\s*=\s*(\{[^\n]*\})\s*;/);
    if (!model) throw new Error('無法辨認靈命日糧頁面');
    return JSON.parse(model[1]).pageModel;
  };
  const index = await read(origin + '/tc/devotionals');
  const [year, month, day] = key.split('-').map(Number);
  const display = year + '年' + month + '月' + day + '日';
  const items = index.results?.items || [];
  let path = (items.find(item => item.dateDisplay === display) || items[0])?.url;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!path?.startsWith('/tc/devotionals/')) break;
    const source = origin + path;
    const page = await read(source);
    if (page.devotionalDateIso !== key) {
      path = page.devotionalDateIso < key ? page.nextDevotionalUrl : page.previousDevotionalUrl;
      continue;
    }
    const hero = page.heroContent?.model;
    const sections = [
      ['默想', page.devotionBody], ['反思', page.reflectBody], ['禱告', page.prayerBody]
    ].map(([name, html]) => ({ name, text: toText(html).split(/\n+/).filter(Boolean).join('\n\n') }));
    if (!page.pageTitle || !sections[0].text) break;
    const entry = {
      title: page.pageTitle, author: hero?.author?.name, verse: toText(hero?.summary) || page.bibleVerseText,
      sections: sections.filter(s => s.text), body: sections.map(s => s.text).filter(Boolean).join('\n\n')
    };
    return { ok: true, ...entry, entries: [entry], source, date: display };
  }
  throw new Error('靈命日糧尚未提供 ' + display + ' 的文章');
}

module.exports = { chooseReading, createReader, sheetUrl, dailyBread };
