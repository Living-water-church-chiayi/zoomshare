import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyMeetingMutation,
  eventToMutation,
  hmacHex,
  normalizePersonName,
  parseRosterRows,
  parseScheduleRows,
  parseUtmostSharingRows,
  parseUtmostSharingSheets,
  snapshotFromMeeting
} from '../src/shared.mjs';
import worker, { MeetingPresence, verifiedZoomEvent } from '../src/index.mjs';
import DevotionalDate from '../../src/devotional-date.js';

test('removed Zoom host-grant route issues no grants while original bootstrap routing remains', async () => {
  const forwarded = [];
  const env = { MEETING_PRESENCE: { getByName: () => ({ fetch: async (request) => {
    forwarded.push(new URL(request.url).pathname);
    return Response.json({ ok: true });
  } }) } };
  const removed = await worker.fetch(new Request('https://presence.example.test/v1/zoom/control', {
    method: 'POST', headers: { authorization: 'Bearer paired-test-device' }
  }), env);
  assert.equal(removed.status, 404);
  assert.deepEqual(forwarded, []);
  assert.equal((await new MeetingPresence({}, {}).fetch(new Request('https://presence.internal/zoom/control', { method: 'POST' }))).status, 404);
  assert.equal((await worker.fetch(new Request('https://presence.example.test/v1/bootstrap'), env)).status, 200);
  assert.deepEqual(forwarded, ['/bootstrap']);
});

test('accepts an optional full-time roster column while keeping existing seven-column rosters valid', () => {
  const headers = ['編號', '姓名', 'Zoom別名', '可讀經文', '可讀竭誠獻上', '啟用', '排序'];
  const row = ['m1', '同工甲', '', '是', '是', '是', '1'];
  assert.equal(parseRosterRows([headers, row]).roster[0].isFullTime, false);
  assert.equal(parseRosterRows([[...headers, '全職同工'], [...row, '是']]).roster[0].isFullTime, true);
  assert.equal(parseRosterRows([[...headers, '全職同工'], [...row, '否']]).roster[0].isFullTime, false);
});

test('normalizes names without fuzzy matching', () => {
  assert.equal(normalizePersonName('  Ａmy   王  '), 'amy 王');
  assert.notEqual(normalizePersonName('王小明'), normalizePersonName('王小民'));
});

test('parses roster flags, aliases, ordering, and reports duplicate names', () => {
  const result = parseRosterRows([
    ['編號', '姓名', 'Zoom別名', '可讀經文', '可讀竭誠獻上', '啟用', '排序'],
    ['b', '王小明', '小明', '是', '否', '是', '2'],
    ['a', '王小明', 'Amy', '1', 'TRUE', '', '1'],
    ['off', '停用者', '', '是', '是', '否', '3']
  ]);
  assert.deepEqual(result.roster.map((item) => item.memberId), ['a', 'b', 'off']);
  assert.equal(result.roster[0].canReadScripture, true);
  assert.equal(result.roster[0].canReadUtmost, true);
  assert.match(result.errors.join('\n'), /王小明/);
});

test('allows duplicate Zoom aliases as shared accounts', () => {
  const result = parseRosterRows([
    ['編號', '姓名', 'Zoom別名', '可讀經文', '可讀竭誠獻上', '啟用', '排序'],
    ['17', '鈺珍阿姨', '黃鈺珍&沈星華', '是', '是', '是', '17'],
    ['18', '星華叔叔', '黃鈺珍&沈星華', '是', '否', '是', '18']
  ]);
  assert.deepEqual(result.roster.map((item) => item.memberId), ['17', '18']);
  assert.deepEqual(result.errors, []);
});

test('parses exact-year and recurring schedule rows in Taipei time', () => {
  const date = new Date('2026-07-20T01:00:00.000Z');
  const result = parseScheduleRows([
    ['7/20', '詩篇', '一', '二', '三', '四'],
    ['2026/7/20', '提摩太前書', '五', '1', '五', '25']
  ], date, 'Asia/Taipei');
  assert.deepEqual(result, {
    ok: true,
    found: true,
    date: '2026-07-20',
    row: { book: '提摩太前書', startCh: 5, startV: 1, endCh: 5, endV: 25 }
  });
});

test('uses the next devotional day for both scripture and sharing after 17:30', () => {
  const now = new Date('2026-09-22T09:30:00Z');
  const schedule = parseScheduleRows([
    ['9/22', '約翰壹書', '1', '1', '2', '6'],
    ['9/23', '約翰壹書', '2', '7', '2', '29']
  ], now);
  assert.equal(schedule.date, '2026-09-23');
  assert.equal(schedule.row.startV, 7);
  const sharing = parseUtmostSharingRows([[null, '9月22日', '今天', null, '9月23日', '明天']], now);
  assert.equal(sharing.date, schedule.date);
  assert.equal(sharing.sharer, '明天');
  assert.equal(parseScheduleRows([['9/22', '約翰壹書', '1', '1', '2', '6']], now).found, false);
});

test('saves evening preparation on tomorrow and retains it after midnight', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-09-22T09:30:00Z') });
  const values = new Map();
  const presence = new MeetingPresence({ storage: {
    get: async (key) => values.get(key),
    put: async (key, value) => { values.set(key, value); }
  } }, {});
  presence.authorizedDevice = async () => ({ deviceId: 'host' });
  const request = (date) => new Request('https://example.com/v1/assignments', {
    method: 'POST', body: JSON.stringify({ date, scripture: ['reader'], utmost: [] })
  });
  assert.equal((await presence.recordAssignments(request('2026-09-22'))).status, 400);
  const response = await presence.recordAssignments(request('2026-09-23'));
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(values.get('assignmentHistory')), ['2026-09-23']);
  t.mock.timers.setTime(new Date('2026-09-22T16:00:00Z').getTime());
  const summary = await presence.assignmentSummary('host');
  assert.equal(summary.date, '2026-09-23');
  assert.deepEqual(summary.currentAssignment.scripture, ['reader']);
});

test('finds today and the next Utmost sharing assignment in horizontal week columns', () => {
  const rows = [
    [],
    [null, '第一週', '分享', '主持人', '第二週', '分享', '主持人'],
    [null, '7月20日', '今天分享者', null, '7月27日', '下週分享者', null]
  ];
  assert.deepEqual(parseUtmostSharingRows(rows, new Date('2026-07-20T04:00:00Z')), {
    found: true,
    date: '2026-07-20',
    sharer: '今天分享者',
    next: { date: '2026-07-27', sharer: '下週分享者' }
  });
});

test('finds sharing columns after layout changes and ignores helper dates and hosts', () => {
  const result = parseUtmostSharingRows([
    ['標題'],
    ['備註', '備註', '第一週', '主持人', '分享', '第二週', '分享者', '日期_輔助', '結果'],
    ['', '', '１０月１３日', '主持甲', '月琴', '10/14', '信一', '10月13日', '錯誤輔助'],
    ['', '', '2月30日', '主持乙', '無效日期', '', '', '', '']
  ], new Date('2026-10-13T01:00Z'));
  assert.deepEqual(result, { found: true, date: '2026-10-13', sharer: '月琴', next: { date: '2026-10-14', sharer: '信一' } });
});

test('matches full dates and does not assign old-year sharing rows to this year', () => {
  const now = new Date('2026-10-13T01:00Z');
  const result = parseUtmostSharingSheets([
    { name: '2025.10-12月', rows: [['日期', '分享'], ['10月13日', '去年的'], ['10月14日', '去年下次']] },
    { name: '新表', rows: [['分享者', '日期', '主持人'], ['月琴', '2026年10月13日', '主持甲'], ['信一', '2026/10/14', '主持乙']] }
  ], now);
  assert.deepEqual(result, { found: true, date: '2026-10-13', sharer: '月琴', next: { date: '2026-10-14', sharer: '信一' } });
});

test('carries fourth-quarter January into next year and finds next sharing across tabs', () => {
  const sheets = [
    { name: '2026.10-12月', rows: [['日期', '分享'], ['12月31日', '年底'], ['1月1日', '元旦']] },
    { name: '2027.1-3月', rows: [['日期', '分享'], ['1月5日', '新季度']] }
  ];
  assert.deepEqual(parseUtmostSharingSheets(sheets, new Date('2026-12-31T09:30Z')), {
    found: true, date: '2027-01-01', sharer: '元旦', next: { date: '2027-01-05', sharer: '新季度' }
  });
  assert.equal(parseUtmostSharingSheets(sheets, new Date('2026-01-01T01:00Z')).found, false);
});

test('keeps blank sharing cells blank and reports conflicting overlapping dates', () => {
  const sheets = [{ name: '2026.10-12月', rows: [['日期', '分享', '主持人'], ['10月13日', '', '主持人'], ['10月14日', '信一', '']] }];
  const now = new Date('2026-10-13T01:00Z');
  assert.deepEqual(parseUtmostSharingSheets(sheets, now), {
    found: false, date: '2026-10-13', sharer: '', next: { date: '2026-10-14', sharer: '信一' }
  });
  sheets.push({ name: '2026.10-12月副本', rows: [['日期', '分享'], ['10月13日', '不同人選']] });
  const result = parseUtmostSharingSheets(sheets, now);
  assert.equal(result.found, false);
  assert.match(result.error, /不同分享者/);
});

test('does not substitute a host when a dated table lacks its sharing column', () => {
  const result = parseUtmostSharingSheets([
    { name: '2026.10-12月', rows: [['日期', '主持人'], ['10月13日', '主持人']] }
  ], new Date('2026-10-13T01:00Z'));
  assert.equal(result.found, false);
  assert.equal(result.sharer, '');
  assert.match(result.error, /日期與分享欄位/);
});

test('filters webhook events by account and meeting number', () => {
  const payload = {
    event: 'meeting.participant_joined',
    event_ts: 100,
    payload: {
      account_id: 'account',
      object: {
        id: 77730692079,
        uuid: 'meeting-instance',
        participant: { participant_uuid: 'participant-1', user_id: 'connection-1', user_name: '王小明', join_time: '2026-07-20T01:00:00Z' }
      }
    }
  };
  assert.equal(eventToMutation(payload, 'wrong', '77730692079'), null);
  assert.equal(eventToMutation(payload, 'account', '123'), null);
  assert.deepEqual(eventToMutation(payload, 'account', '777 3069 2079'), {
    type: 'meeting.participant_joined',
    meetingNumber: '77730692079',
    meetingUuid: 'meeting-instance',
    eventTs: 100,
    participant: {
      sessionId: 'connection-1',
      displayName: '王小明',
      joinedAt: '2026-07-20T01:00:00Z'
    }
  });
});

test('keeps two connections from the same signed-in Zoom user', () => {
  const basePayload = {
    event: 'meeting.participant_joined',
    event_ts: 100,
    payload: {
      account_id: 'account',
      object: {
        id: 77730692079,
        uuid: 'meeting-instance',
        participant: {
          participant_uuid: 'shared-account-uuid',
          user_id: 'connection-1',
          user_name: 'Desktop',
          join_time: '2026-07-20T01:00:00Z'
        }
      }
    }
  };
  const secondPayload = structuredClone(basePayload);
  secondPayload.event_ts = 200;
  secondPayload.payload.object.participant.user_id = 'connection-2';
  secondPayload.payload.object.participant.user_name = 'Phone';
  secondPayload.payload.object.participant.join_time = '2026-07-20T01:01:00Z';

  const first = eventToMutation(basePayload, 'account', '77730692079');
  const second = eventToMutation(secondPayload, 'account', '77730692079');
  let state = applyMeetingMutation(null, {}, first);
  state = applyMeetingMutation(state.meeting, state.versions, second);

  assert.equal(snapshotFromMeeting(state.meeting).participants.length, 2);
});

test('maintains an idempotent meeting snapshot and keeps the final peak count', () => {
  const start = { type: 'meeting.started', meetingNumber: '777', meetingUuid: 'm1', eventTs: 10 };
  const joined = {
    type: 'meeting.participant_joined', meetingNumber: '777', meetingUuid: 'm1', eventTs: 20,
    participant: { sessionId: 'p1', displayName: '王小明', joinedAt: '' }
  };
  const staleLeave = { ...joined, type: 'meeting.participant_left', eventTs: 15 };
  const leave = { ...joined, type: 'meeting.participant_left', eventTs: 30 };
  let state = applyMeetingMutation(null, {}, start);
  state = applyMeetingMutation(state.meeting, state.versions, joined);
  assert.deepEqual(snapshotFromMeeting(state.meeting).participants.map((item) => item.displayName), ['王小明']);
  assert.equal(snapshotFromMeeting(state.meeting).peakParticipants, 1);
  state = applyMeetingMutation(state.meeting, state.versions, staleLeave);
  assert.equal(snapshotFromMeeting(state.meeting).participants.length, 1);
  state = applyMeetingMutation(state.meeting, state.versions, leave);
  assert.equal(snapshotFromMeeting(state.meeting).participants.length, 0);
  state = applyMeetingMutation(state.meeting, state.versions, { type: 'meeting.ended', meetingUuid: 'm1', eventTs: 40 });
  assert.equal(state.meeting.status, 'ended');
  assert.deepEqual(state.versions, {});
  assert.deepEqual(snapshotFromMeeting(state.meeting), {
    status: 'idle',
    meetingNumber: '777',
    meetingUuid: 'm1',
    peakParticipants: 1,
    participants: []
  });
});

test('generates Zoom-compatible HMAC values', async () => {
  assert.equal(
    await hmacHex('secret', 'value'),
    '50e03ebe65be98bb8bf11ba2c892d54c079aca2b0d3b0162769c6d757a25434f'
  );
});

test('validates Zoom webhook challenge and signed meeting events', async () => {
  const env = {
    ZOOM_WEBHOOK_SECRET: 'webhook-secret-long',
    ZOOM_ACCOUNT_ID: 'account',
    ZOOM_MEETING_NUMBER: '77730692079'
  };
  const challenge = await verifiedZoomEvent(new Request('https://example.test/zoom/webhook', {
    method: 'POST',
    body: JSON.stringify({ event: 'endpoint.url_validation', payload: { plainToken: 'plain' } })
  }), env);
  assert.equal(challenge.validation.plainToken, 'plain');
  assert.equal(challenge.validation.encryptedToken, await hmacHex('webhook-secret-long', 'plain'));

  const payload = JSON.stringify({
    event: 'meeting.started',
    event_ts: Date.now(),
    payload: { account_id: 'account', object: { id: 77730692079, uuid: 'meeting-1' } }
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${await hmacHex('webhook-secret-long', `v0:${timestamp}:${payload}`)}`;
  const verified = await verifiedZoomEvent(new Request('https://example.test/zoom/webhook', {
    method: 'POST',
    headers: { 'x-zm-request-timestamp': timestamp, 'x-zm-signature': signature },
    body: payload
  }), env);
  assert.equal(verified.mutation.type, 'meeting.started');
  assert.deepEqual(verified.diagnostic, {
    eventName: 'meeting.started',
    outcome: 'accepted',
    reason: 'accepted'
  });
  await assert.rejects(
    verifiedZoomEvent(new Request('https://example.test/zoom/webhook', {
      method: 'POST',
      headers: { 'x-zm-request-timestamp': timestamp, 'x-zm-signature': 'v0=bad' },
      body: payload
    }), env),
    /signature/i
  );
});

test('stores name-free webhook health counters', async () => {
  const values = new Map();
  const storage = {
    get: async (key) => values.get(key),
    put: async (key, value) => values.set(key, value)
  };
  const presence = new MeetingPresence({ storage }, {});
  for (const entry of [
    { eventName: 'meeting.started', outcome: 'accepted', reason: 'accepted' },
    { eventName: 'meeting.participant_joined', outcome: 'ignored', reason: 'meeting_mismatch' },
    { eventName: 'webhook.error', outcome: 'error', reason: 'invalid_signature', participantName: '不應保存' }
  ]) {
    const response = await presence.recordDiagnostic(new Request('https://example.test/diagnostic', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(entry)
    }));
    assert.equal(response.status, 200);
  }
  const diagnostics = await (await presence.diagnostics()).json();
  assert.equal(diagnostics.received, 3);
  assert.equal(diagnostics.accepted, 1);
  assert.equal(diagnostics.ignored, 1);
  assert.equal(diagnostics.errors, 1);
  assert.equal(diagnostics.byEvent['meeting.participant_joined'].lastReason, 'meeting_mismatch');
  assert.doesNotMatch(JSON.stringify(diagnostics), /不應保存/);
});

test('summarizes shared reading history without storing participant names', async () => {
  const values = new Map([
    ['assignmentHistory', {
      '2026-07-21': {
        hostA: { scripture: ['member-1'], utmost: [], updatedAt: '2026-07-21T01:00:00Z' }
      },
      '2026-07-22': {
        hostB: { scripture: [], utmost: ['member-2'], updatedAt: '2026-07-22T01:00:00Z' }
      }
    }]
  ]);
  const presence = new MeetingPresence({ storage: { get: async (key) => values.get(key) } }, {});
  const summary = await presence.assignmentSummary('hostB', '2026-07-22');
  assert.equal(summary.memberStats['member-1'].readYesterday, true);
  assert.equal(summary.memberStats['member-1'].totalCount, 1);
  assert.equal(summary.memberStats['member-2'].utmostCount, 1);
  assert.deepEqual(summary.currentAssignment, { scripture: [], utmost: ['member-2'] });
  assert.doesNotMatch(JSON.stringify(values.get('assignmentHistory')), /displayName|participantName/);
});

test('saves vacant reader slots at their original positions and clears all-empty assignments', async () => {
  const values = new Map();
  const presence = new MeetingPresence({ storage: {
    get: async (key) => values.get(key),
    put: async (key, value) => values.set(key, value)
  } }, {});
  presence.authorizedDevice = async () => ({ deviceId: 'hostA' });
  const date = DevotionalDate.dateKey();
  const save = async (scripture, utmost) => {
    const response = await presence.recordAssignments(new Request('https://example.test/assignments', {
      method: 'POST', body: JSON.stringify({ date, scripture, utmost })
    }));
    assert.equal(response.status, 200);
    return (await response.json()).assignmentStats;
  };
  const scripture = ['', 'reader-two', '', 'reader-four', ...Array(16).fill(''), 'reader-twenty-one'];
  const utmost = ['', '', '', 'reader-last'];
  const stats = await save([...scripture.slice(0, 2), 'reader-two', ...scripture.slice(3)], utmost);
  assert.deepEqual(stats.currentAssignment, { scripture, utmost });
  assert.deepEqual((await presence.assignmentSummary('hostA', date)).currentAssignment, { scripture, utmost });
  assert.deepEqual(Object.keys(stats.memberStats).sort(), ['reader-four', 'reader-last', 'reader-twenty-one', 'reader-two']);
  assert.equal(stats.memberStats['reader-two'].scriptureCount, 1);
  for (const slots of [['A','A','A'], ['A','B','A'], ['A','A','A']]) {
    const written = await save([], slots);
    const restored = await presence.assignmentSummary('hostA', date);
    assert.deepEqual(restored, written);
    assert.deepEqual(restored.currentAssignment.utmost, slots);
    assert.equal(restored.memberStats.A.utmostCount, 1);
    assert.equal(restored.memberStats.A.totalCount, 1);
    assert.equal(Object.keys(restored.memberStats).length, new Set(slots).size);
  }
  const cleared = await save(['', ''], ['', '', '', '']);
  assert.deepEqual(cleared.currentAssignment, { scripture: [], utmost: [] });
  assert.deepEqual(values.get('assignmentHistory'), {});
});

test('merges current daily data into a stale bootstrap when the roster bridge is unauthorized', async () => {
  const valuesByType = DevotionalDate.dateParts();
  const today = DevotionalDate.dateKey();
  const csvDate = `${Number(valuesByType.month)}/${Number(valuesByType.day)}`;
  const values = new Map([
    ['bootstrapCache', {
      roster: [{
        memberId: 'cached', name: '快取名單', aliases: [], canReadScripture: true,
        canReadUtmost: true, enabled: true, order: 1
      }],
      rosterErrors: [],
      schedule: { ok: true, found: false, date: '2026-08-25' },
      utmostSharing: {
        found: false, date: '2026-08-25', sharer: '',
        next: { date: '2026-08-25', sharer: '舊資料' }
      },
      fetchedAt: '2026-08-25T00:00:00.000Z',
      stale: false
    }]
  ]);
  const storage = {
    get: async (key) => values.get(key),
    put: async (key, value) => {
      if (typeof key === 'object' && value === undefined) {
        for (const [entryKey, entryValue] of Object.entries(key)) values.set(entryKey, entryValue);
      } else values.set(key, value);
    }
  };
  const env = {
    INSTALL_KEY: 'this-is-a-long-install-key',
    GOOGLE_SHEET_ID: 'sheet-id',
    GOOGLE_APPS_SCRIPT_URL: 'https://script.google.com/macros/s/deployment-id/exec',
    GOOGLE_APPS_SCRIPT_SECRET: 'a-very-long-bridge-secret-value',
    APP_TIME_ZONE: 'Asia/Taipei'
  };
  const presence = new MeetingPresence({ storage }, env);
  const pairResponse = await presence.pair(new Request('https://example.test/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client-ip': '192.0.2.10' },
    body: JSON.stringify({ installKey: env.INSTALL_KEY, label: '測試主持台' })
  }));
  const { deviceToken } = await pairResponse.json();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('https://docs.google.com/spreadsheets/d/sheet-id/export')) {
      return new Response(`日期,書卷,開始章,開始節,結束章,結束節\n${csvDate},雅各書,1,1,1,18\n`);
    }
    return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
      headers: { 'content-type': 'application/json' }
    });
  };
  try {
    const response = await presence.bootstrap(new Request('https://example.test/bootstrap', {
      headers: { authorization: `Bearer ${deviceToken}` }
    }));
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.stale, true);
    assert.equal(data.error, 'Google 服務名單授權失效');
    assert.equal(data.roster[0].name, '快取名單');
    assert.equal(data.schedule.date, today);
    assert.equal(data.schedule.row.book, '雅各書');
    assert.equal(data.utmostSharing.date, today);
    assert.notEqual(data.utmostSharing.next && data.utmostSharing.next.date, '2026-08-25');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('pairs seven hosts with independent device tokens', async () => {
  const values = new Map();
  const storage = {
    get: async (key) => values.get(key),
    put: async (key, value) => {
      if (typeof key === 'object' && value === undefined) {
        for (const [entryKey, entryValue] of Object.entries(key)) values.set(entryKey, entryValue);
      } else values.set(key, value);
    }
  };
  const presence = new MeetingPresence({ storage }, { INSTALL_KEY: 'this-is-a-long-install-key' });
  const tokens = new Set();
  for (let index = 1; index <= 7; index++) {
    const response = await presence.pair(new Request('https://example.test/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client-ip': `192.0.2.${index}` },
      body: JSON.stringify({ installKey: 'this-is-a-long-install-key', label: `主持人 ${index}` })
    }));
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    tokens.add(data.deviceToken);
  }
  assert.equal(tokens.size, 7);
  assert.equal(Object.keys(values.get('devices')).length, 7);
  const denied = await presence.pair(new Request('https://example.test/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client-ip': '198.51.100.1' },
    body: JSON.stringify({ installKey: 'wrong-install-key', label: '攻擊者' })
  }));
  assert.equal(denied.status, 401);
});

test('two hosts can work on different Taipei dates without deleting tomorrow', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-31T02:00:00Z') });
  const values = new Map();
  const service = new MeetingPresence({ storage: valuesStorage(values) }, {});
  service.authorizedDevice = async () => ({ deviceId: 'host' });
  async function write(date, id) {
    return service.recordAssignments(new Request('https://example.test/assignments', {
      method: 'POST', headers: { 'x-reading-date': date }, body: JSON.stringify({ date, scripture: [id] })
    }));
  }
  assert.equal((await write('2027-01-01', 'B')).status, 200);
  assert.equal((await write('2026-12-31', 'A')).status, 200);
  assert.equal((await write('2027-01-02', 'C')).status, 400);
  assert.deepEqual((await service.assignmentSummary('host', '2027-01-01')).currentAssignment.scripture, ['B']);
  assert.deepEqual((await service.assignmentSummary('host', '2026-12-31')).currentAssignment.scripture, ['A']);
});

function valuesStorage(values) {
  return { get: async key => values.get(key), put: async (key,value) => values.set(key,value) };
}

test('shared weekly picks are authenticated, count once, reject stale edits and show the previous week', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-10T02:00:00Z') });
  const values = new Map();
  const service = new MeetingPresence({ storage: valuesStorage(values) }, {});
  const env = { MEETING_PRESENCE: { getByName: () => service } };
  const send = (day, data) => worker.fetch(new Request('https://example.test/v1/songs', {
    method: data ? 'POST' : 'GET', headers: { 'x-reading-date': day }, body: JSON.stringify(data)
  }), env);
  const sunday = '2027-01-10', monday = '2027-01-11';
  assert.equal((await send(sunday)).status, 401);
  service.authorizedDevice = async () => ({ deviceId: 'host' });
  const a = { week: '2027-01-04', title: '甲', id: 'aaaaaaaaaaa', revision: 0 };
  assert.equal((await send('2027-01-12')).status, 200, 'Sunday can request the next Tuesday');
  assert.equal((await send('2027-01-13')).status, 400, 'Wednesday is outside the service window');
  assert.equal((await send('2027-02-02')).status, 400, 'Arbitrary later classes remain unavailable');
  assert.equal((await send(sunday, a)).status, 200);
  assert.equal((await send(sunday, a)).status, 200);
  const b = { ...a, title: '乙', id: 'bbbbbbbbbbb' };
  assert.equal((await send(sunday, b)).status, 409);
  assert.equal((await send(sunday, { ...b, revision: 1 })).status, 200);
  const next = await (await send(monday)).json();
  assert.equal(next.previous.title, '乙');
  assert.equal(next.current, undefined);
  assert.equal(next.top.length, 1);
  assert.equal(next.top[0].count, 1);
  const result = await (await send(monday, { ...b, week: monday })).json();
  assert.equal(result.top[0].count, 2);
  assert.equal((await send(monday, { ...b, id: 'bad', week: monday })).status, 409);
});
