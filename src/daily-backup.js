'use strict';

const fs = require('fs/promises');
const path = require('path');

// Three rotating slots per source. The exact date and request identity must
// match even if an old slot survives a long break between meetings.
module.exports = function dailyBackup(directory) {
  const slot = (type, day) => path.join(directory(), 'reading-' + type + '-' + (Date.parse(day) / 86400000 % 3) + '.json');
  async function read(type, day, key) {
    try {
      const data = JSON.parse(await fs.readFile(slot(type, day), 'utf8'));
      if (data.day === day && data.key === JSON.stringify(key)) return data.value;
    } catch {}
    return null;
  }
  async function write(type, day, key, value) {
    const file = slot(type, day);
    const temp = file + '.' + require('crypto').randomUUID();
    try {
      await fs.writeFile(temp, JSON.stringify({ day, key: JSON.stringify(key), value }), { mode: 0o600 });
      await fs.rename(temp, file);
    } catch { await fs.unlink(temp).catch(() => {}); }
  }
  async function fetch(type, day, key, load) {
    try {
      const result = await load();
      if (!result.ok) throw new Error(result.error || '讀取失敗');
      const saved = { ...result, savedAt: new Date().toISOString() };
      await write(type, day, key, saved);
      return saved;
    } catch (error) {
      const saved = await read(type, day, key);
      if (!saved) throw error;
      return { ...saved, stale: true, error: error.message };
    }
  }
  return { read, write, fetch };
};
