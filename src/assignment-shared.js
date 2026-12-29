'use strict';

(function exposeAssignmentShared(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AssignmentShared = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const MAX_SCRIPTURE_VERSES = 500;

  function normalizeAssignment(assignment) {
    function slots(items, limit, unique) {
      if (!Array.isArray(items)) return [];
      const seen = new Set();
      const result = Array.from(items.slice(0, limit), (item) => {
        const id = String(item || '').trim();
        if (!id || id.length > 100 || (unique && seen.has(id))) return '';
        seen.add(id);
        return id;
      });
      while (result.length && !result.at(-1)) result.pop();
      return result;
    }
    return {
      scripture: slots(assignment?.scripture, Math.ceil(MAX_SCRIPTURE_VERSES / 6), true),
      // Preserve every slot, even after a different reader takes the middle one.
      utmost: slots(assignment?.utmost, 4, false)
    };
  }

  function findBibleBook(name, bible) {
    const aliases = { 約翰壹書: '約翰一書', 約翰貳書: '約翰二書', 約翰參書: '約翰三書' };
    const normalized = String(name || '').normalize('NFKC').replace(/\s+/g, '');
    const canonical = aliases[normalized] || normalized;
    return (Array.isArray(bible) ? bible : []).find((book) => book && book.n === canonical) || null;
  }

  function smartSegmentSizes(totalVerses) {
    const total = Math.max(0, Math.floor(Number(totalVerses) || 0));
    if (!total) return [];
    const readerCount = Math.max(1, Math.ceil(total / 6));
    if (readerCount === 1) return [total];

    const fiveVerseGroups = Array(readerCount - 1).fill(5);
    const tail = total - fiveVerseGroups.reduce((sum, value) => sum + value, 0);
    if (tail >= 3 && tail <= 6) return [...fiveVerseGroups, tail];

    const base = Math.floor(total / readerCount);
    const remainder = total % readerCount;
    const balanced = Array(readerCount).fill(base);
    for (let index = readerCount - remainder; index < readerCount; index += 1) {
      if (index >= 0) balanced[index] += 1;
    }
    return balanced;
  }

  function scheduleRow(schedule) {
    if (!schedule || typeof schedule !== 'object') return null;
    if (schedule.row && typeof schedule.row === 'object') return schedule.found === false ? null : schedule.row;
    return schedule;
  }

  function scriptureVerseUnits(schedule, bible) {
    const row = scheduleRow(schedule);
    if (!row) return [];
    const startCh = Number(row.startCh);
    const startV = Number(row.startV);
    const endCh = Number(row.endCh);
    const endV = Number(row.endV);
    if (![startCh, startV, endCh, endV].every(Number.isInteger) || startCh < 1 || startV < 1 || endCh < startCh) return [];
    const book = findBibleBook(row.book, bible);
    if (!book && startCh === endCh && endV >= startV) {
      const length = endV - startV + 1;
      if (length > MAX_SCRIPTURE_VERSES) return [];
      return Array.from({ length }, (_value, index) => ({ chapter: startCh, verse: startV + index }));
    }
    if (!book || !Array.isArray(book.v) || endCh > book.v.length) return [];
    const units = [];
    for (let chapter = startCh; chapter <= endCh; chapter += 1) {
      const first = chapter === startCh ? startV : 1;
      const last = chapter === endCh ? endV : Number(book.v[chapter - 1]);
      if (!Number.isInteger(last) || first > last || last > Number(book.v[chapter - 1])) return [];
      for (let verse = first; verse <= last; verse += 1) {
        units.push({ chapter, verse });
        if (units.length > MAX_SCRIPTURE_VERSES) return [];
      }
    }
    return units;
  }

  function scriptureSegments(schedule, bible) {
    const row = scheduleRow(schedule);
    const units = scriptureVerseUnits(schedule, bible);
    if (!row || !units.length) return [];
    const samePassageChapter = Number(row.startCh) === Number(row.endCh);
    const segments = [];
    let offset = 0;
    for (const size of smartSegmentSizes(units.length)) {
      const start = units[offset];
      const end = units[offset + size - 1];
      const label = samePassageChapter
        ? `${start.verse}–${end.verse} 節`
        : (start.chapter === end.chapter
          ? `${start.chapter}:${start.verse}–${end.verse}`
          : `${start.chapter}:${start.verse}–${end.chapter}:${end.verse}`);
      segments.push({ label, start, end, count: size });
      offset += size;
    }
    return segments;
  }

  // Keep paragraphs consecutive. Minimize the sum of squared differences
  // from the average so a long paragraph can occupy a slot on its own.
  function balancedSizes(weights, readers) {
    const sums = [0];
    for (const weight of weights) sums.push(sums.at(-1) + weight);
    const average = sums.at(-1) / readers;
    let best = [{ cost: 0, sizes: [] }];
    for (let reader = 1; reader <= readers; reader++) {
      const next = [];
      const last = weights.length - (readers - reader);
      for (let end = reader === readers ? last : reader; end <= last; end++) {
        for (let start = Math.min(end - 1, best.length - 1); start >= reader - 1; start--) {
          const delta = sums[end] - sums[start] - average;
          if (delta > 0 && next[end] && delta * delta >= next[end].cost) break;
          const cost = best[start].cost + delta * delta;
          if (!next[end] || cost < next[end].cost) {
            next[end] = { cost, sizes: [...best[start].sizes, end - start] };
          }
        }
      }
      best = next;
    }
    return best[weights.length].sizes;
  }

  function readingLength(text) {
    return (text.match(/[\p{L}\p{N}]/gu) || []).length;
  }

  function openingCue(text) {
    const firstLine = text.split('\n')[0];
    const opening = Array.from(firstLine).slice(0, 9).join('');
    return opening === firstLine ? opening : opening.replace(/[，。、；：「『（]+$/, '') + '…';
  }

  // Only offer a handoff near the middle, outside quotations and references.
  // Punctuation and closing quotes stay with the person finishing the sentence.
  function handoffOffset(text, length, before, total) {
    let depth = 0;
    let words = 0;
    let offset = 0;
    let best = Infinity;
    let cut = 0;
    for (const token of text.matchAll(/[。！？!?]+[」』）”’】》]*\s*|./gu)) {
      const value = token[0];
      offset += value.length;
      if (/[「『（“‘【《(]/u.test(value)) depth++;
      depth = Math.max(0, depth - (value.match(/[」』）”’】》)]/gu) || []).length);
      if (/[\p{L}\p{N}]/u.test(value)) words++;
      if (depth || !/^[。！？!?]/u.test(value) || /[（(]/.test(text[offset])) continue;
      // A short adjacent paragraph belongs to the same turn. Measure the
      // midpoint and both minimum shares against everything the pair reads.
      const share = (before + words) / total;
      if (!words || words === length || share < 0.3 || share > 0.7) continue;
      const score = Math.abs(share - 0.5);
      if (score < best) { best = score; cut = offset; }
    }
    return cut;
  }

  // Group complete paragraphs before considering any within-paragraph cue.
  function wholeParagraphTurns(lengths, total) {
    if (lengths.length === 1 || !total) return [lengths.length];
    const weights = [...lengths];
    // A brief sign-off stays with its preceding paragraph even when a
    // different grouping would yield slightly more equal totals.
    const joinTail = weights.length > 2 && weights.at(-1) < weights.at(-2) / 2;
    if (joinTail) {
      const tail = weights.pop();
      weights[weights.length - 1] += tail;
    }
    const pair = balancedSizes(weights, 2);
    const share = weights.slice(0, pair[0]).reduce((sum, n) => sum + n, 0) / total;
    let count = share >= 0.45 && share <= 0.55 ? 2 : Math.min(4, weights.length);
    let sizes;
    do {
      sizes = count === 2 ? pair : balancedSizes(weights, count);
      const minimum = total * 0.6 / count;
      let offset = 0;
      if (sizes.every(size => {
        const start = offset;
        offset += size;
        return weights.slice(start, offset).reduce((sum, n) => sum + n, 0) >= minimum;
      })) break;
    } while (--count > 0);
    if (joinTail) sizes[sizes.length - 1]++;
    return sizes;
  }

  function utmostReadingSegments(body) {
    const paragraphs = String(body || '').split(/\r?\n+/).map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (!paragraphs.length) return utmostParagraphSegments('');
    const lengths = paragraphs.map(readingLength);
    const total = lengths.reduce((sum, length) => sum + length, 0);
    const parts = paragraphs.map((text,i) => ({ number: i + 1, text, lower: false }));
    // At most one handoff inside the text, only when one paragraph alone
    // outweighs all the others by more than two to one.
    const dominant = total >= 180 ? lengths.findIndex(n => n > 2 * (total - n)) : -1;
    let sizes;
    if (dominant >= 0) {
      const before = lengths.slice(0, dominant).reduce((sum, n) => sum + n, 0);
      const text = paragraphs[dominant];
      const cut = handoffOffset(text, lengths[dominant], before, total);
      if (cut) {
        parts[dominant].text = text.slice(0, cut);
        parts.splice(dominant + 1, 0, { number: dominant + 1, text: text.slice(cut), lower: true });
        sizes = [dominant + 1, parts.length - dominant - 1];
      }
    }
    if (!sizes) sizes = wholeParagraphTurns(lengths, total);
    const slots = utmostParagraphSegments('');
    let cursor = 0;
    sizes.forEach((size, index) => {
      const group = parts.slice(cursor, cursor + size);
      cursor += size;
      const first = group[0], last = group.at(-1);
      const startParagraph = first.number, endParagraph = last.number;
      const endsAbove = !!parts[cursor]?.lower;
      const start = `第 ${startParagraph} 段${first.lower ? '下半' : ''}`;
      const end = `第 ${endParagraph} 段${endsAbove ? '上半' : ''}`;
      const label = startParagraph === endParagraph ? (endsAbove ? end : start)
        : first.lower || endsAbove ? start + '至' + end : `第 ${startParagraph}–${endParagraph} 段`;
      const texts = group.map(part => part.text);
      const stop = cursor < parts.length ? Array.from(texts.at(-1).trimEnd()).slice(-8).join('')
        .replace(/^.*[。！？；，,;](?=.{2,}$)/u, '') : '';
      slots[index] = {
        active: true, label,
        startParagraph, endParagraph, startsBelow: first.lower, endsAbove, count: texts.length, texts,
        characters: readingLength(texts.join('')), opening: openingCue(texts[0]),
        ending: stop,
        // Offset into the original paragraph, even if its first half was read earlier.
        stopOffset: endsAbove ? last.text.trimEnd().length : paragraphs[endParagraph - 1].length
      };
    });
    return slots;
  }

  function utmostParagraphSegments(body, slotCount = 4, byLength = false) {
    const maximum = Math.max(1, Math.min(4, Math.floor(Number(slotCount) || 4)));
    const paragraphs = String(body || '').split(/\n\s*\n+/).map((value) => value.trim()).filter(Boolean);
    const activeCount = Math.min(maximum, paragraphs.length);
    const weights = byLength ? paragraphs.map(readingLength) : null;
    const sizes = weights && activeCount ? balancedSizes(weights, activeCount)
      : Array.from({ length: activeCount }, (_, i) =>
        Math.floor(paragraphs.length / activeCount) + Number(i < paragraphs.length % activeCount));
    const segments = [];
    let paragraph = 1;
    for (let index = 0; index < maximum; index += 1) {
      const size = sizes[index] || 0;
      if (!size) {
        segments.push({ label: '備用名額', startParagraph: 0, endParagraph: 0, count: 0, active: false });
        continue;
      }
      const startParagraph = paragraph;
      const endParagraph = paragraph + size - 1;
      const label = startParagraph === endParagraph ? `第 ${startParagraph} 段` : `第 ${startParagraph}–${endParagraph} 段`;
      const extra = {};
      if (weights) {
        extra.opening = openingCue(paragraphs[startParagraph - 1]);
        extra.characters = weights.slice(startParagraph - 1, endParagraph).reduce((sum, value) => sum + value, 0);
      }
      segments.push({
        label, ...extra,
        startParagraph,
        endParagraph,
        count: size,
        active: true
      });
      paragraph = endParagraph + 1;
    }
    return segments;
  }

  function manualParagraphSegments(body) {
    return utmostParagraphSegments(body, 4, true);
  }

  // Only anonymous boundaries need to reach the projection window.
  function readingJoins(ids = []) {
    return ids.map((id, i) => !!id && id === ids[i - 1]);
  }

  function readingRange(segments, index, last) {
    const first = segments[index], end = segments[last];
    if (index === last) return { ...first, index, last };
    const { startParagraph, startsBelow } = first;
    const { endParagraph, endsAbove } = end;
    const label = startParagraph === endParagraph ? `第 ${startParagraph} 段`
      : startsBelow || endsAbove ? `第 ${startParagraph} 段${startsBelow ? '下半' : ''}至第 ${endParagraph} 段${endsAbove ? '上半' : ''}`
      : `第 ${startParagraph}–${endParagraph} 段`;
    const characters = segments.slice(index, last + 1).reduce((sum, part) => sum + part.characters, 0);
    return { index, last, startParagraph, endParagraph, startsBelow, endsAbove, label, characters };
  }

  function readingRuns(segments, joins = []) {
    const runs = [];
    for (let index = 0; index < segments.length;) {
      if (segments[index].active === false) { index++; continue; }
      let last = index;
      while (joins[last + 1] && segments[last + 1]?.active) last++;
      runs.push(readingRange(segments, index, last));
      index = last + 1;
    }
    return runs;
  }

  return { normalizeAssignment, findBibleBook, smartSegmentSizes, scriptureVerseUnits, scriptureSegments, utmostParagraphSegments, manualParagraphSegments, utmostReadingSegments, readingJoins, readingRange, readingRuns };
});
