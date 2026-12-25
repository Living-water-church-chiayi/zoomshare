'use strict';

function monday(date) {
  const day = new Date(date + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

// A replacement changes the week's pick, never its weight in the ranking.
function select(history, day, input) {
  const week = monday(day);
  const title = typeof input?.title === 'string' && input.title.trim();
  if (input?.week !== week || typeof input.id !== 'string' || !/^[\w-]{11}$/.test(input.id) ||
      !title || title.length > 128 || /[\x00-\x1f]/.test(title)) throw new Error('請確認本週日期、影片連結及歌名');
  const previous = history[week];
  if (previous?.id === input.id && previous.title === title) return history;
  if ((previous?.revision || 0) !== input.revision) throw new Error('本週選曲已變更，請重新整理後再確認');
  const next = { ...history, [week]: { id: input.id, title, revision: (previous?.revision || 0) + 1 } };
  return Object.fromEntries(Object.entries(next).sort(([a], [b]) => b.localeCompare(a)).slice(0, 104));
}

function summary(history, day) {
  const week = monday(day);
  const before = new Date(week + 'T00:00:00Z');
  before.setUTCDate(before.getUTCDate() - 7);
  const previous = before.toISOString().slice(0, 10);
  const counts = new Map();
  const recent = [];
  for (const date of Object.keys(history).sort().reverse()) {
    if (date > week) continue;
    const song = history[date];
    recent.push({ ...song, date });
    if (!counts.has(song.id)) counts.set(song.id, { ...song, count: 0 });
    counts.get(song.id).count++;
  }
  return { week, current: history[week], previous: history[previous] && { ...history[previous], date: previous }, recent: recent.slice(0, 8),
    top: [...counts.values()].sort((a, b) => b.count - a.count).slice(0, 5) };
}
module.exports = { select, summary };
