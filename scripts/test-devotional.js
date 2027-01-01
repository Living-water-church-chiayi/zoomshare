'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chooseReading, createReader, dailyBread } = require('../src/devotional');
const { manualReader } = require('../src/prayer-manual');
const { utmostParagraphSegments, manualParagraphSegments, utmostReadingSegments, readingJoins, readingRuns } = require('../src/assignment-shared');

const workbook = 'https://docs.google.com/spreadsheets/d/demo/edit?gid=0';
const morning = new Date('2027-01-05T00:30:00Z');
const header = ['日期','教材','篇次一','篇次二','啟用'];
const fallback = ['預設','竭誠獻上','','','TRUE'];

test('consecutive readers share a cue without merging empty slots, separated readings or half paragraphs', () => {
  const text = '一起安靜。'.repeat(24) + '一起禱告。'.repeat(24) + '\n\n短句。';
  const parts = utmostReadingSegments(text);
  assert.equal(readingRuns(parts, readingJoins(['a','a']))[0].label, '第 1–2 段');
  assert.equal(parts[0].label, '第 1 段上半');
  const manual = manualParagraphSegments('甲\n\n乙\n\n丙\n\n丁');
  const runs = ids => readingRuns(manual, readingJoins(ids)).map(r => r.label);
  assert.deepEqual(runs(['a','a','a','b']), ['第 1–3 段','第 4 段']);
  assert.deepEqual(runs(['a','b','a','a']), ['第 1 段','第 2 段','第 3–4 段']);
  assert.deepEqual(runs(['a','','','a']), manual.map(r => r.label));
});

test('Utmost gives two readers an exact handoff inside a long first paragraph', () => {
  const first = '一起安靜。'.repeat(24) + '他說：「我們一起禱告。」';
  const second = '下一句從這裡開始。' + '細心聆聽。'.repeat(21);
  const end = '最後一小段。';
  const segments = utmostReadingSegments(first + second + '\r\n' + end);
  assert.deepEqual(segments.map(s => s.label), ['第 1 段上半','第 1 段下半至第 2 段','備用名額','備用名額']);
  assert.deepEqual(segments[0].texts, [first]);
  assert.deepEqual(segments[1].texts, [second, end]);
  assert.ok(segments[0].ending.endsWith('禱告。」'));
  assert.ok(segments[1].opening.startsWith('下一句'));
  assert.equal(segments[0].characters, 104);
  assert.equal(segments[1].characters, 97);
});

test('Utmost balances both turns across a long paragraph and a shorter neighbour', () => {
  // Sentence lengths from December 29. The nearest sentence end to 532 / 2 is at 252.
  const long = [45,46,53,27,24,25,32,39,47,32].map(n => '甲'.repeat(n) + '。').join('');
  const short = '乙'.repeat(162) + '。';
  for (const paragraphs of [[long, short], [short, long]]) {
    const readers = utmostReadingSegments(paragraphs.join('\n\n')).filter(part => part.active);
    assert.deepEqual(readers.map(r => r.characters), paragraphs[0] === long ? [252, 280] : [253, 279]);
    assert.equal(readers.flatMap(r => r.texts).join(''), paragraphs.join(''));
    assert.equal(paragraphs[readers[0].endParagraph - 1][readers[0].stopOffset - 1], '。');
  }
});

test('Utmost keeps comparable paragraphs whole and excludes the heading and verse', () => {
  const text = '今天一起安靜。'.repeat(30);
  const slots = utmostReadingSegments(text + '\n\n' + text);
  assert.deepEqual(slots.slice(0,2).map(s => s.label), ['第 1 段','第 2 段']);
  assert.equal(utmostReadingSegments(text).filter(s => s.active).length, 2);
  assert.equal(utmostReadingSegments('只有短短一段。').filter(s => s.active).length, 1);
  assert.equal(utmostReadingSegments('').filter(s => s.active).length, 0);
  const multiple = ['一','二','三','四','五','六','七','八'].map((c, i) => c.repeat(1 + i * 8));
  const readers = utmostReadingSegments(multiple.join('\n')).filter(r => r.active);
  assert.deepEqual(readers.flatMap(r => r.texts), multiple);
  assert.equal(readers.length, 2);
});

test('Utmost prefers two whole reading ranges when each covers 45–55 percent', () => {
  const plan = lengths => utmostReadingSegments(lengths.map(n => '文'.repeat(n) + '。').join('\n\n')).filter(r => r.active);
  const readers = plan([199, 208, 34]);
  assert.deepEqual(readers.map(r => r.characters), [199,242]);
  assert.deepEqual(readers.map(r => r.label), ['第 1 段','第 2–3 段']);
  assert.equal(readers[0].stopOffset, 200);
  assert.equal(readers[1].ending, '');
  assert.equal(plan([20,25,55]).length, 2);
  assert.equal(plan([55,20,25]).length, 2);
  assert.equal(plan([100,100,100]).length, 3);
  assert.deepEqual(plan([46,51,42,16]).map(s => [s.label,s.characters]),
    [['第 1 段',46],['第 2 段',51],['第 3–4 段',58]]);
  assert.equal(manualParagraphSegments('甲\n\n乙\n\n丙\n\n丁').filter(r => r.active).length, 4);
});

test('December 30 keeps the middle paragraph whole and attaches the short closing line', () => {
  const paragraphs = ['甲'.repeat(215)+'。','乙'.repeat(123)+'。'+'丙'.repeat(151)+'。','丁'.repeat(15)+'。'];
  const slots = utmostReadingSegments(paragraphs.join('\r\n\r\n'));
  assert.deepEqual(slots.filter(s => s.active).map(s => [s.label, s.characters]),
    [['第 1 段',215],['第 2–3 段',289]]);
  assert.deepEqual(slots[1].texts, paragraphs.slice(1));
  assert.equal(slots[0].endsAbove, false);
  assert.equal(slots[1].startsBelow, false);
  assert.equal(slots[0].stopOffset, paragraphs[0].length);
  assert.deepEqual(readingRuns(slots, readingJoins(['a','b'])).map(s => s.characters), [215,289]);
});

test('Utmost respects complete paragraphs even when a midpoint would be numerically better', () => {
  const readers = counts => utmostReadingSegments(counts.map(n=>'文'.repeat(n)+'。').join('\n')).filter(s=>s.active);
  for (const sizes of [[100,100,100,150], [150,150,150,150], [160,100,110]]) {
    const turns = readers(sizes);
    assert.ok(turns.every(t=>!t.endsAbove && !t.startsBelow));
  }
  const plan = paragraphs => utmostReadingSegments(paragraphs.join('\n')).filter(s=>s.active);
  const hundred = '甲'.repeat(100)+'。';
  const long = '乙'.repeat(150)+'。'+'丙'.repeat(50)+'。';
  assert.deepEqual(plan([long,hundred]).map(t=>t.characters), [200,100]);
  assert.deepEqual(plan([hundred,long]).map(t=>t.characters), [100,200]);
  assert.deepEqual(plan([hundred, long, '結語。']).map(t=>t.characters), [100,202]);
  assert.deepEqual(plan([hundred,hundred,hundred]).map(t=>t.characters), [100,100,100]);
});

test('a dominant paragraph uses a full stop, counts all neighbours and never forces a mid-clause cut', () => {
  const sentence = '文'.repeat(60)+'。';
  const tail = '末'.repeat(50)+'。';
  const plan = body => utmostReadingSegments(body).filter(s=>s.active);
  const turns = plan([sentence.repeat(7),tail,'結語。'].join('\n'));
  assert.deepEqual(turns.map(s=>s.characters), [240,232]);
  assert.deepEqual(turns.map(s=>s.label), ['第 1 段上半','第 1 段下半至第 3 段']);
  assert.equal(turns[0].stopOffset, sentence.length * 4);
  assert.deepEqual(turns[1].texts, [sentence.repeat(3),tail,'結語。']);
  for (const text of ['甲'.repeat(120)+'，'+'乙'.repeat(120)+'。','「'+sentence.repeat(4)+'」','短。'.repeat(60)]) {
    assert.equal(plan(text+'\n收尾。').length,1);
  }
});

test('draft dates do not activate the manual or recur next year', () => {
  const row = ['2027/1/5','嚴肅會','上冊第1週','','FALSE'];
  const rows = [header, fallback, row];
  assert.equal(chooseReading(rows,'2027-01-05').label, '竭誠獻上');
  row[4] = 'TRUE';
  assert.deepEqual(chooseReading(rows,'2027-01-05').keys, ['上冊第1週']);
  assert.equal(chooseReading(rows,'2028-01-05').label, '竭誠獻上');
  assert.throws(() => chooseReading([...rows, row], '2027-01-05'), /重複/);
  assert.throws(() => chooseReading([header, ['預設','嚴肅會','上冊第1週','','TRUE']], '2027-01-05'), /預設/);
  row[2] = '';
  assert.throws(() => chooseReading(rows,'2027-01-05'), /篇次/);
});

test('a date can switch sources on refresh, including at the Taipei 17:30 boundary', async () => {
  let plan = [header.join(','), fallback.join(','), '2027-01-06,靈命日糧,,,TRUE'].join('\n');
  const read = createReader({
    getText: async () => plan,
    bread: async key => ({ ok:true, body:key }),
    utmost: async () => ({ ok:true, body:'original' })
  });
  assert.equal((await read(workbook,morning)).body, 'original');
  plan = plan.replace('竭誠獻上','靈命日糧');
  assert.equal((await read(workbook,new Date('2027-01-05T09:29:59Z'))).body,'2027-01-05');
  assert.equal((await read(workbook,new Date('2027-01-05T09:30:00Z'))).body,'2027-01-06');
});

test('paired readers request once and preserve order, quotes and multiline paragraphs across two entries', async () => {
  let count = 0;
  const read = createReader({
    getText: async url => {
      count++;
      if (url.endsWith('gid=20270105')) return header.join(',') + '\n2027-01-05,嚴肅會,下冊第15天,下冊第16天,TRUE';
      assert.ok(url.endsWith('gid=20270106'));
      return '篇次,出處,標題,默想,重點,禱告\r\n下冊第16天,,乙,後段,,\r\n下冊第15天,,甲,"開始, ""甲""\n再讀",重點,禱告';
    },
    manual: manualReader()
  });
  const [r, host] = await Promise.all([read(workbook, morning),read(workbook, morning)]);
  assert.equal(count,2);
  assert.equal(r,host);
  assert.deepEqual(r.entries.map(e => e.title),['甲','乙']);
  assert.equal(r.body, '開始, "甲"\n\n再讀\n\n後段');
  assert.deepEqual(r.entries.flatMap(e => e.sections.map(s => s.name)), ['正文', '正文']);
  assert.deepEqual(utmostParagraphSegments(r.body).map(s => s.count),[1,1,1,0]);
});

test('stanza lines share the same reader number and starting cue', () => {
  const segments = manualParagraphSegments('開頭\n\n第一行\n第二行\n第三行\n\n結語');
  assert.deepEqual(segments.map(s => s.count), [1,1,1,0]);
  assert.equal(segments[1].opening, '第一行');
  assert.equal(segments[2].label, '第 3 段');
});

test('manual balances reading length across consecutive ranges without counting punctuation or splitting paragraphs', () => {
  const lengths = [57,43,50,148,76,35,61,30,91,45,93];
  const body = lengths.map(n => '文'.repeat(n) + '。').join('\n\n');
  const segments = manualParagraphSegments(body);
  assert.deepEqual(segments.map(s => s.characters), [150,148,202,229]);
  assert.deepEqual(segments.map(s => s.label), [
    '第 1–3 段','第 4 段','第 5–8 段','第 9–11 段'
  ]);
  assert.deepEqual(utmostParagraphSegments(body).map(s => s.count), [3,3,3,2]);
  assert.ok(manualParagraphSegments('').every(s => !s.active));
});

test('an enabled day uses only that row, including the holiday note between volumes', () => {
  const plan = [header, fallback,
    ['2027-01-05','嚴肅會','上冊第1週','','TRUE'], ['2027-01-06','嚴肅會','上冊第2週','','TRUE'],
    ['2027-02-04','','','','TRUE','小年夜休息'], ['2027-02-05','嚴肅會','下冊第1週','','TRUE'],
    ['2027-02-23','嚴肅會','下冊第1天','','TRUE'], ['2027-02-24','','','','FALSE','休息']];
  for (const [day, key] of [['01-05','上冊第1週'],['01-06','上冊第2週'],['02-05','下冊第1週'],['02-23','下冊第1天']]) {
    assert.deepEqual(chooseReading(plan, '2027-' + day).keys, [key]);
  }
  assert.deepEqual(chooseReading(plan, '2027-02-04'), { label:'休息', rest:true, note:'小年夜休息' });
  assert.deepEqual(chooseReading(plan, '2027-02-24'), { label:'竭誠獻上' });
});

test('lower manual Kai follows the source quotations while keeping Sheet text and UTF-16 offsets', async () => {
  const read = manualReader();
  const body = '🌿「要逃避淫行」、「遠避淫行」';
  const weekly = await read(['下冊第6週', '', '', body]);
  assert.equal(weekly.body, body);
  assert.deepEqual(weekly.sections[0].scripture, [[[2,9], [10,16]]]);

  const daily = await read(['下冊第21天', '', '', '引言「誰能登\n耶和華 的山？」說明']);
  assert.equal(daily.body, '引言「誰能登\n\n耶和華 的山？」說明');
  assert.deepEqual(daily.sections[0].scripture, [[[2,6]], [[0,8]]]);

  const edited = await read(['下冊第6週', '', '', '「要逃避試探」、「遠避淫行」']);
  assert.deepEqual(edited.sections[0].scripture, [[[8,14]]]);
  for (const id of ['上冊第6週', '自訂讀本']) {
    assert.equal((await read([id, '', '', body])).sections[0].scripture, undefined);
  }
});

test('lower manual index covers all weeks and days including the spare day', () => {
  const index = require('../src/lower-scripture.json');
  for (const [unit, count] of [['週', 9], ['天', 21]]) {
    for (let n = 1; n <= count; n++) {
      const id = '下冊第' + n + unit;
      assert.ok(Array.isArray(index[id]), id);
      assert.equal(index[id].length > 0, id !== '下冊第8週', id);
    }
  }
  assert.equal(Object.values(index).flat().length, 101);
});

test('the same app session picks up new lower volume text on refresh without a PDF or restart', async () => {
  const friday = new Date('2027-02-05T00:30:00Z');
  const plan = [header.join(','), fallback.join(','), '2027-02-05,嚴肅會,下冊第1週,,TRUE'].join('\n');
  let body = '';
  const read = createReader({
    getText: async url => url.endsWith('gid=20270105') ? plan :
      '篇次,出處,標題,正文,重點,禱告\n下冊第1週,經文,試讀,"' + body + '",不投影,不投影',
    manual: manualReader()
  });
  const missing = await read(workbook, friday);
  assert.match(missing.error, /下冊第1週 尚未錄入/);
  assert.deepEqual(missing.plannedKeys, ['下冊第1週']);
  body = '第一段\n第二段';
  const result = await read(workbook, friday);
  assert.equal(result.body, '第一段\n\n第二段');
  assert.equal(result.entries[0].verse, '經文');
  body = '更正內容';
  assert.equal((await read(workbook, friday)).body, '更正內容');
});

test('same-day cache covers an outage but cannot mask a missing replacement, a conflict or a new day', async () => {
  let plan = header.join(',') + '\n' + fallback.join(',');
  const read = createReader({
    getText: async url => {
      if (!plan) throw new Error('offline');
      return url.endsWith('105') ? plan : '篇次,內文\n下冊第9週,,,,,';
    },
    utmost: async () => ({ ok:true, body:'old' }),
    manual: manualReader()
  });
  assert.equal((await read(workbook,morning)).body,'old');
  plan = '';
  assert.ok((await read(workbook,morning)).stale);
  assert.equal((await read(workbook,new Date('2027-01-06T00:00Z'))).ok,false);
  plan = header.join(',') + '\n2027-01-05,嚴肅會,下冊第9週,,TRUE';
  assert.match((await read(workbook,morning)).error,/尚未錄入/);
  plan += '\n2027-01-05,竭誠獻上,,,TRUE';
  assert.equal((await read(workbook,morning)).ok,false);
});

test('daily bread checks the article date and reads the question and prayer in order', async () => {
  const model = pageModel => 'window._model = ' + JSON.stringify({pageModel}) + ';';
  const current = '/tc/devotionals/today';
  const following = '/tc/devotionals/tomorrow';
  const get = async url => {
    if (url.endsWith('/today')) return model({devotionalDateIso:'2027-01-05',nextDevotionalUrl:following});
    if (url.endsWith('/tomorrow')) return model({devotionalDateIso:'2027-01-06',pageTitle:'明日',
      devotionBody:'甲\n乙',reflectBody:'問題',prayerBody:'禱告',heroContent:{model:{summary:'金句'}}});
    return model({results:{items:[{url:current}]}});
  };
  const text = s => s || '';
  const result = await dailyBread('2027-01-06',get,text);
  assert.equal(result.body,'甲\n\n乙\n\n問題\n\n禱告');
  assert.equal(result.verse,'金句');
  await assert.rejects(dailyBread('2027-01-07',get,text), /尚未提供/);
});

test('Taipei class calendar skips Saturday through Monday and honors class locks', () => {
  const dates = require('../src/devotional-date');
  try {
    for (const [day, before, after] of [
      ['2026-12-25','2026-12-25','2026-12-29'], ['2026-12-26','2026-12-29','2026-12-29'],
      ['2026-12-27','2026-12-29','2026-12-29'], ['2026-12-28','2026-12-29','2026-12-29'],
      ['2026-12-29','2026-12-29','2026-12-30'], ['2026-12-30','2026-12-30','2026-12-31'],
      ['2026-12-31','2026-12-31','2027-01-01'], ['2027-01-01','2027-01-01','2027-01-05'],
      ['2027-12-31','2027-12-31','2028-01-04'], ['2028-02-28','2028-02-29','2028-02-29'],
      ['2028-02-29','2028-02-29','2028-03-01']
    ]) {
      for (const time of ['09:15','10:00','12:00']) {
        dates.configure(time);
        const start = new Date(`${day}T${time}:00+08:00`);
        assert.equal(dates.dateKey(new Date(+start - 1)), before);
        assert.equal(dates.dateKey(start), after);
      }
    }
    assert.equal(dates.dayLabel(new Date('2026-12-27T03:00Z')), '下次上課');
    assert.equal(dates.dayLabel(new Date('2026-12-28T04:00Z')), '明天');
    dates.lock('2027-01-01');
    assert.equal(dates.dateKey(new Date('2027-01-02T12:00Z')), '2027-01-01');
  } finally { dates.lock(''); dates.configure('17:30'); }
});

test('custom preparation times and live date lock across the year boundary', () => {
  const dates = require('../src/devotional-date');
  try {
    dates.configure();
    const time = new Date('2026-12-31T02:00:00Z');
    assert.equal(dates.dateKey(time), '2027-01-01');
    dates.configure('12:00');
    assert.equal(dates.dateKey(time), '2026-12-31');
    dates.lock('2026-12-31');
    dates.configure('09:15');
    assert.equal(dates.dateKey(time), '2026-12-31');
    dates.lock('');
    assert.equal(dates.dateKey(new Date('2026-12-31T01:14:59Z')), '2026-12-31');
    assert.equal(dates.dateKey(new Date('2026-12-31T01:15:00Z')), '2027-01-01');
    assert.equal(dates.preparationTime('24:00'), '10:00');
  } finally { dates.lock(''); dates.configure('17:30'); }
});

test('rest, upcoming gaps and custom material survive restart only on the correct date', async t => {
  const fsp = require('node:fs/promises');
  const directory = await fsp.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'daily-test-'));
  t.after(() => fsp.rm(directory, { recursive:true, force:true }));
  const backup = require('../src/daily-backup')(() => directory);
  const plan = [header.join(','), '2027-01-05,自訂教材,讀本甲,,TRUE', '2027-01-06,嚴肅會,下冊第1週,,TRUE',
    '2027-01-07,休息,,,TRUE,小年夜休息'].join('\n');
  const read = createReader({ backup, getText: async url => url.endsWith('20270105') ? plan : '讀本甲,,前言,測試段落', manual: manualReader() });
  const result = await read(workbook, morning);
  assert.equal(result.body, '測試段落');
  assert.match(result.warnings[0], /下冊第1週/);
  assert.equal((await read(workbook, new Date('2027-01-07T00:00:00Z'))).rest, true);
  const offline = createReader({ backup, getText: async () => { throw new Error('offline'); } });
  const saved = await offline(workbook, morning);
  assert.ok(saved.stale && saved.savedAt);
  assert.equal(saved.body, result.body);
  assert.equal((await offline(workbook, new Date('2027-01-06T00:00:00Z'))).ok, false);
  const failed = async () => { throw new Error('offline'); };
  await backup.fetch('scripture', '2027-01-05', 'A', async () => ({ ok:true, body:'abc' }));
  assert.equal((await backup.fetch('scripture', '2027-01-05', 'A', failed)).body, 'abc');
  await assert.rejects(backup.fetch('scripture', '2027-01-05', 'B', failed));
  await assert.rejects(backup.fetch('scripture', '2027-01-08', 'A', failed));
});
