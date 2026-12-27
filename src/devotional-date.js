'use strict';

(function exposeDevotionalDate(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DevotionalDate = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  // Legacy clients without a requested date still use the original boundary.
  let cutoff = '17:30';
  let locked = '';
  function preparationTime(value) {
    return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(value)) ? String(value) : '10:00';
  }
  function configure(value) { cutoff = preparationTime(value); }
  function lock(key) { locked = /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : ''; }
  function isClassDay(key) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
    const date = new Date(`${key}T00:00:00Z`);
    return date.getUTCDay() >= 2 && date.getUTCDay() <= 5 && date.toISOString().slice(0, 10) === key;
  }
  function nextClassDay(key) {
    const date = new Date(`${key}T00:00:00Z`);
    do { date.setUTCDate(date.getUTCDate() + 1); } while (date.getUTCDay() < 2 || date.getUTCDay() > 5);
    return date.toISOString().slice(0, 10);
  }
  // Keep the wall-clock hour for refresh/retry decisions; advance only the date.
  function dateParts(now = new Date(), timeZone = 'Asia/Taipei', classDaysOnly = true) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', hourCycle: 'h23'
    }).formatToParts(now);
    const values = Object.fromEntries(parts.map((part) => [part.type, Number.parseInt(part.value, 10)]));
    const [hour, minute] = cutoff.split(':').map(Number);
    const today = Date.UTC(values.year, values.month - 1, values.day);
    const key = new Date(today).toISOString().slice(0, 10);
    const pastCutoff = values.hour * 60 + values.minute >= hour * 60 + minute;
    const next = classDaysOnly ? nextClassDay(key) : new Date(today + 86400000).toISOString().slice(0, 10);
    const advance = pastCutoff || (classDaysOnly && !isClassDay(key));
    const target = new Date(`${locked || (advance ? next : key)}T00:00:00Z`);
    const daysAhead = (target.getTime() - today) / 86400000;
    return {
      year: target.getUTCFullYear(), month: target.getUTCMonth() + 1, day: target.getUTCDate(),
      hour: values.hour, minute: values.minute, daysAhead, preparingTomorrow: daysAhead === 1
    };
  }

  function dateKey(now = new Date(), timeZone = 'Asia/Taipei') {
    const { year, month, day } = dateParts(now, timeZone);
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  function dayLabel(now = new Date()) {
    const { daysAhead } = dateParts(now);
    return daysAhead === 0 ? '今天' : daysAhead === 1 ? '明天' : '下次上課';
  }
  return { dateParts, dateKey, preparationTime, configure, lock, isClassDay, nextClassDay, dayLabel };
});
