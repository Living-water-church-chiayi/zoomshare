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
  // Keep the wall-clock hour for refresh/retry decisions; advance only the date.
  function dateParts(now = new Date(), timeZone = 'Asia/Taipei') {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', hourCycle: 'h23'
    }).formatToParts(now);
    const values = Object.fromEntries(parts.map((part) => [part.type, Number.parseInt(part.value, 10)]));
    const [hour, minute] = cutoff.split(':').map(Number);
    const preparingTomorrow = values.hour * 60 + values.minute >= hour * 60 + minute;
    if (locked) {
      const [year, month, day] = locked.split('-').map(Number);
      return { year, month, day, hour: values.hour, minute: values.minute,
        preparingTomorrow: Date.UTC(year, month - 1, day) > Date.UTC(values.year, values.month - 1, values.day) };
    }
    const target = new Date(Date.UTC(values.year, values.month - 1, values.day + Number(preparingTomorrow)));
    return {
      year: target.getUTCFullYear(), month: target.getUTCMonth() + 1, day: target.getUTCDate(),
      hour: values.hour, minute: values.minute, preparingTomorrow
    };
  }

  function dateKey(now = new Date(), timeZone = 'Asia/Taipei') {
    const { year, month, day } = dateParts(now, timeZone);
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  return { dateParts, dateKey, preparationTime, configure, lock };
});
