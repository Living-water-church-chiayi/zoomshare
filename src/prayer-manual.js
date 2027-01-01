'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');

const url = 'https://www.timefortaiwan.org/_files/ugd/02845e_5c07ef6a958a49979bcb4f4242f7e3a9.pdf';
const digest = '53ac655584f5812e7f00ecf89fbcb8f068d8f1b3955fbc193ba17e52f75147a1';
const starts = [8,11,13,15,17,19,21,23,25,28,31,33,35,37,39,41,43,46,48];

// PDF text runs can be in drawing order, with punctuation on a slightly
// different baseline. Group by line before interpreting indents and headings.
function linesOf(items) {
  const lines = [];
  for (const item of items) {
    const [, , , , x, y] = item.transform;
    // Running heads and folios are 7 or 9 pt. Body text on verso pages
    // can start at y=543, above the week title on a recto page.
    if (!item.str.trim() || item.height < 9.5) continue;
    let line = lines.find(l => Math.abs(l.y - y) < 3);
    if (!line) lines.push(line = { y, runs: [] });
    line.runs.push({ x, right: x + item.width, text: item.str, size: item.height });
  }
  return lines.sort((a,b) => b.y - a.y).map(({ y, runs }) => {
    runs.sort((a,b) => a.x - b.x);
    const raw = runs.map(run => run.text).join('');
    const text = raw.trim();
    let offset = raw.trimStart().length - raw.length;
    const scripture = [];
    for (const run of runs) {
      const end = offset + run.text.length;
      // This edition uses 11.5 pt Kai for both block and inline Scripture.
      if (Math.abs(run.size - 11.5) < 0.05) {
        scripture.push([Math.max(offset, 0), Math.min(end, text.length)]);
      }
      offset = end;
    }
    return { x: Math.round(runs[0].x), right: runs.at(-1).right, y, size: runs[0].size, text, scripture };
  });
}

function appendLine(block, line, previous) {
  const last = block.at(-1);
  const sourceOnly = /^—/.test(line.text);
  const split = !last || (!sourceOnly && (line.x >= 53 ||
    (previous ? previous.y - line.y > 21 : /[。」！？：]$/.test(last.text))));
  if (split) block.push({ text: '', scripture: [] });
  const paragraph = block.at(-1);
  // Short, flush-left lines in a stanza share one reader number. A wrapped
  // printed line reaches the right margin (x≈357) and needs no hard break.
  if (!split && previous && previous.right < 330 && !sourceOnly && !previous.scripture.length &&
      previous.x === 43 && line.x === 43) paragraph.text += '\n';
  const offset = paragraph.text.length;
  paragraph.text += line.text;
  for (const [from, to] of line.scripture) {
    const range = paragraph.scripture.at(-1);
    if (range && range[1] === offset + from) range[1] = offset + to;
    else paragraph.scripture.push([offset + from, offset + to]);
  }
}

async function extractUpper(bytes) {
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('上冊 PDF 版本已變更，請先核對頁碼');
  const { getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(new Uint8Array(bytes), {
    cMapUrl: path.join(__dirname, 'cmaps') + path.sep, cMapPacked: true
  });
  const entries = new Map();
  try {
    for (let i = 0; i < starts.length - 1; i++) {
      const id = '上冊第' + (i + 1) + '週';
      const paragraphs = [];
      let finished = false;
      let title = '';
      let verse = '';
      for (let pageNo = starts[i]; pageNo < starts[i + 1]; pageNo++) {
        const page = await doc.getPage(pageNo);
        const lines = linesOf((await page.getTextContent()).items);
        let previous;
        for (const line of lines) {
          const { x, size, text } = line;
          if (size > 18) { title += text; continue; }
          if (text.startsWith('經文') && x === 47) { verse = text.slice(2).trim(); continue; }
          if (x === 57 && text === '禱告重點') { finished = true; break; }
          appendLine(paragraphs, line, previous);
          previous = line;
        }
        page.cleanup();
        if (finished) break;
      }
      const text = paragraphs.map(p => p.text).join('\n\n');
      if (!title || !verse || !finished || text.length < 50) throw new Error(id + ' 解析不完整');
      entries.set(id, { title, verse, text, scripture: paragraphs.map(p => p.scripture) });
    }
    return entries;
  } finally {
    await doc.loadingTask.destroy();
  }
}

// Sheets CSV retains the words, not the typeface. Match the edition's Kai
// passages in reading order, ignoring line breaks and typesetting spaces.
// The index contains only a lookup prefix, length and digest per passage.
function lowerScripture(id, text) {
  const index = require('./lower-scripture.json');
  if (!Object.hasOwn(index, id)) return undefined;

  const compact = text.replace(/\s/g, '');
  const positions = [];
  for (let i = 0; i < text.length; i++) {
    if (!/\s/.test(text[i])) positions.push(i);
  }
  const matches = [];
  let cursor = 0;
  for (const [prefix, length, digest] of index[id]) {
    for (let start = compact.indexOf(prefix, cursor); start !== -1; start = compact.indexOf(prefix, start + 1)) {
      const passage = compact.slice(start, start + length);
      if (crypto.createHash('sha256').update(passage).digest('base64') !== digest) continue;
      cursor = start + length;
      matches.push([positions[start], positions[cursor - 1] + 1]);
      break;
    }
  }

  // Keep the renderer's paragraph-local UTF-16 offsets, even if a Sheet
  // editor has added a paragraph break in the middle of a quotation.
  let offset = 0;
  return text.split('\n\n').map(paragraph => {
    const ranges = [];
    for (const [start, end] of matches) {
      const from = Math.max(0, start - offset);
      const to = Math.min(paragraph.length, end - offset);
      if (from < to) ranges.push([from, to]);
    }
    offset += paragraph.length + 2;
    return ranges;
  });
}

function manualReader(directory, download) {
  let loading;
  async function readBook() {
    const file = path.join(directory(), 'prayer-2027-upper.pdf');
    let bytes = await fs.readFile(file).catch(() => null);
    if (!bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== digest) {
      const temp = file + '.part';
      try {
        await download(url, temp, 6 * 1024 * 1024);
        bytes = await fs.readFile(temp);
        const book = await extractUpper(bytes);
        await fs.rename(temp, file);
        return book;
      } finally { await fs.rm(temp, { force: true }).catch(() => {}); }
    }
    return extractUpper(bytes);
  }

  // Columns E and F are archival only. Both windows use the same reading.
  return async ([id, reference, heading, body]) => {
    let original;
    if (/^上冊第\d+週$/.test(id) && !body) {
      loading ||= readBook().catch(error => { loading = null; throw error; });
      original = (await loading).get(id);
    }
    const text = original?.text || String(body || '').split(/\n+/).map(t => t.trim()).filter(Boolean).join('\n\n');
    if (!text) throw new Error(id + ' 尚未錄入，請補上手冊內容');
    return { id, title: heading || original?.title || id, verse: reference || original?.verse, body: text,
      sections: [{ name: '正文', text, scripture: original?.scripture ?? lowerScripture(id, text) }] };
  };
}
module.exports = { manualReader, extractUpper, linesOf };
