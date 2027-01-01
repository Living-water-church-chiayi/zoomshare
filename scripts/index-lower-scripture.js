'use strict';

// Run once per edition, not at app startup:
// node scripts/index-lower-scripture.js /path/to/02845e_fc89dcf3067e4ef1814f82468d101f64.pdf
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { linesOf } = require('../src/prayer-manual');

async function buildIndex(file) {
  const bytes = await fs.readFile(file);
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (hash !== 'a27506434a9ffcd884185f5ab37752bc9c0b20d565ca3f40fbeafab6b6fdc1df') {
    throw new Error('下冊 PDF 版本已變更，請先核對頁碼及經文字型。');
  }
  const { getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(new Uint8Array(bytes), {
    cMapUrl: path.resolve(__dirname, '../src/cmaps') + path.sep, cMapPacked: true
  });
  const index = {};
  try {
    // The nine weeks start on PDF page 7, the 21 days on page 37.
    // Each reading occupies three pages except for the final two-page entry.
    for (let i = 0; i < 30; i++) {
      const id = i < 9 ? '下冊第' + (i + 1) + '週' : '下冊第' + (i - 8) + '天';
      const first = i < 9 ? 7 + 3 * i : 37 + 3 * (i - 9);
      let passage = '';
      let finished = false;
      const spans = [];
      function finishPassage() {
        // Standalone punctuation (notably the colon in a reference) can be Kai too.
        const text = passage.replace(/\s/g, '');
        if (/\p{Script=Han}/u.test(text)) {
          spans.push([text.slice(0, 3), text.length, crypto.createHash('sha256').update(text).digest('base64')]);
        }
        passage = '';
      }
      for (let n = first; n <= Math.min(98, first + 2); n++) {
        const page = await doc.getPage(n);
        const lines = linesOf((await page.getTextContent()).items);
        let previous;
        for (const line of lines) {
          if (line.size === 12 && /^(禱告重點|禱告方向)$/.test(line.text)) {
            finished = true;
            break;
          }
          // Exclude title and reference box, including its two-line variants.
          if (line.size >= 14 || line.x === 47 || line.x === 79) continue;
          if (line.x >= 53 || (previous && previous.y - line.y > 21)) finishPassage();
          let cursor = 0;
          for (const [start, end] of line.scripture) {
            if (start > cursor) finishPassage();
            passage += line.text.slice(start, end);
            cursor = end;
          }
          if (cursor < line.text.length) finishPassage();
          previous = line;
        }
        page.cleanup();
        if (finished) break;
      }
      finishPassage();
      // Week 8 has references but no Kai quotations in the body.
      if (!finished || (!spans.length && id !== '下冊第8週')) throw new Error(id + ' 解析不完整');
      index[id] = spans;
    }
    const lines = Object.entries(index).map(([key, spans]) => '  "' + key + '": ' + JSON.stringify(spans));
    await fs.writeFile(path.resolve(__dirname, '../src/lower-scripture.json'), '{\n' + lines.join(',\n') + '\n}\n');
  } finally {
    await doc.loadingTask.destroy();
  }
}

buildIndex(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1; });
