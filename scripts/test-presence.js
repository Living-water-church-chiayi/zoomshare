'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { once } = require('node:events');
const vm = require('node:vm');
const { WebSocketServer } = require('ws');
const { buildRosterMatcher, deriveRosterPresence, matchRosterMemberIds, normalizeDisplayName } = require('../src/presence-shared');
const { smartSegmentSizes, scriptureSegments, utmostParagraphSegments } = require('../src/assignment-shared');
const {
  SCHEDULE_CACHE_TTL_MS,
  PresenceManager,
  createScheduleCacheEntry,
  validAssignmentStats,
  validScheduleCache
} = require('../src/presence');

const root = path.join(__dirname, '..');
const devotionalDate = require('../src/devotional-date');

async function liveService(t, manager, verifyClient) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient });
  t.after(async () => {
    manager.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  await once(server, 'listening');
  manager.device = { serviceUrl: `http://127.0.0.1:${server.address().port}`, token: 'trial' };
  manager.stopped = false;
  return server;
}

test('backs off after a refused WebSocket handshake and connects when the service returns', async (t) => {
  const manager = new PresenceManager();
  const attempts = [];
  const server = await liveService(t, manager, (_info, reply) => {
    attempts.push(performance.now());
    if (attempts.length === 1) reply(false, 503);
    else reply(true);
  });
  const states = [];
  manager.on('state', (state) => states.push(state));
  const signal = AbortSignal.timeout(6000);
  const accepted = once(server, 'connection', { signal });
  manager.connect();
  await accepted;
  if (manager.state.connection !== 'connected') await once(manager.socket, 'open', { signal });
  assert.ok(states.some((state) => state.connection === 'offline' && /503/.test(state.error)));
  assert.equal(attempts.length, 2);
  assert.ok(attempts[1] - attempts[0] >= 900);
  assert.equal(manager.state.connection, 'connected');
  assert.equal(manager.state.error, '');
});

test('a refused device token keeps its pairing error and stops automatic reconnects', async (t) => {
  const manager = new PresenceManager();
  let attempts = 0;
  await liveService(t, manager, (_info, reply) => {
    attempts += 1;
    reply(false, 401);
  });
  manager.connect();
  await once(manager, 'state', { signal: AbortSignal.timeout(6000) });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(manager.refreshBootstrap(), /配對已失效/);
  manager.connect();
  assert.equal(manager.state.connection, 'error');
  assert.match(manager.state.error, /重新配對/);
  assert.equal(manager.socket, null);
  assert.equal(manager.reconnectTimer, null);
  assert.equal(attempts, 1);
});

test('restores readers to their slots even before the daily passage has loaded', () => {
  const saved = { scripture: ['', 'second', 'third'], utmost: ['', '', '', 'fourth'] };
  const date = devotionalDate.dateKey();
  const assignmentStats = validAssignmentStats({ date, currentAssignment: saved });
  const host = fs.readFileSync(path.join(root, 'src', 'host', 'host.js'), 'utf8');
  const [pending, loaded] = JSON.parse(vm.runInNewContext(host + `
    hydrateAssignments(savedState);
    updateAssignmentSegments(null);
    const pending = assignmentPayload();
    updateAssignmentSegments({ startCh: 1, startV: 1, endCh: 1, endV: 13 });
    JSON.stringify([pending, assignmentPayload()]);
  `, {
    window: { PresenceShared: {}, AssignmentShared: require('../src/assignment-shared'), addEventListener() {} },
    DevotionalDate: devotionalDate, savedState: { assignmentStats }
  }));
  assert.deepEqual(pending, { date, ...saved });
  assert.deepEqual(loaded, { date, ...saved });
});

test('closing and reopening the host immediately preserves edits across slow saves and refreshes', async (t) => {
  const manager = new PresenceManager();
  manager.device = { serviceUrl: 'https://example.test', token: 'trial' };
  t.mock.method(manager, 'persistCache', async () => {});
  const responses = [];
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const response = Promise.withResolvers();
    responses.push({ path: new URL(url).pathname, body: options.body && JSON.parse(options.body), response });
    return response.promise;
  });
  const date = devotionalDate.dateKey();
  const refresh = manager.refreshBootstrap();
  const host = fs.readFileSync(path.join(root, 'src', 'host', 'host.js'), 'utf8');
  const writes = [];
  const hostApi = {
    saveAssignments(payload) {
      const write = manager.saveAssignments(payload);
      writes.push(write);
      return write;
    }
  };
  function reopenHost(action, memberId) {
    return vm.runInNewContext(host + `
      hydrateAssignments(savedState);
      renderState = () => {};
    ` + action, {
      window: { PresenceShared: {}, AssignmentShared: require('../src/assignment-shared'), hostApi, addEventListener() {} },
      rememberPick() {}, document: { getElementById: () => ({}) },
      DevotionalDate: devotionalDate, savedState: manager.publicState(), memberId
    });
  }
  function clickReader(memberId) {
    reopenHost("chooseCandidate({ target: { closest: () => ({ focus() {}, dataset: { kind: 'scripture', memberId } }) } });", memberId);
  }
  clickReader('first');
  assert.equal(writes.length, 1);
  assert.deepEqual(manager.publicState().assignmentStats.countedAssignment.scripture, []);
  await new Promise((resolve) => setImmediate(resolve));
  clickReader('last');
  assert.equal(writes.length, 2);
  assert.equal(reopenHost('assignmentPayload().scripture[0]'), 'last');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(responses.map((item) => item.path), ['/v1/bootstrap', '/v1/assignments']);
  function finishSave(index) {
    const { body, response } = responses[index];
    response.resolve(Response.json({ ok: true, assignmentStats: { date, currentAssignment: body } }));
  }
  finishSave(1);
  await writes[0];
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(manager.assignmentSaveQueue);
  assert.deepEqual(manager.publicState().assignmentStats.countedAssignment.scripture, ['first']);
  assert.equal(reopenHost('assignmentPayload().scripture[0]'), 'last');
  assert.equal(responses[2].body.scripture[0], 'last');
  finishSave(2);
  await writes[1];
  await manager.assignmentSaveQueue;
  assert.equal(manager.assignmentSaveQueue, null);
  assert.equal(manager.publicState().assignmentStats.countedAssignment, undefined);
  responses[0].response.resolve(Response.json({ ok: true, assignmentStats: { date, currentAssignment: {} } }));
  await refresh;
  assert.equal(reopenHost('assignmentPayload().scripture[0]'), 'last');
});

test('legacy services that silently drop repeated readers leave a visible unsaved draft', async (t) => {
  const manager = new PresenceManager();
  manager.device = { serviceUrl: 'https://example.test', token: 'trial' };
  const date = devotionalDate.dateKey();
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    ok: true, assignmentStats: { date, currentAssignment: { scripture: [], utmost: ['A'] } }
  }));
  const utmost = ['A', 'A', 'A'];
  await assert.rejects(manager.saveAssignments({ date, scripture: [], utmost }), /同步服務未完整保留段落/);
  assert.deepEqual(manager.publicState().assignmentStats.currentAssignment.utmost, utmost);
  assert.match(manager.publicState().assignmentError, /未儲存/);
});

test('an unsuccessful assignment is marked unsaved and the next edit can succeed', async (t) => {
  const manager = new PresenceManager();
  manager.device = { serviceUrl: 'https://example.test', token: 'trial' };
  t.mock.method(manager, 'persistCache', async () => {});
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    attempts += 1;
    if (attempts === 1) return Response.json({ ok: false, error: '服務暫停' }, { status: 503 });
    const { date, scripture, utmost } = JSON.parse(body);
    return Response.json({ ok: true, assignmentStats: { date, currentAssignment: { scripture, utmost } } });
  });
  const edit = { date: devotionalDate.dateKey(), scripture: ['reader'], utmost: [] };
  await assert.rejects(manager.saveAssignments(edit), /服務暫停/);
  assert.match(manager.publicState().assignmentError, /未儲存.*服務暫停/);
  assert.deepEqual(manager.cachePayload().assignmentStats.currentAssignment.scripture, []);
  await manager.saveAssignments({ ...edit, utmost: ['', 'second'] });
  assert.equal(manager.publicState().assignmentError, undefined);
  assert.deepEqual(manager.cachePayload().assignmentStats.currentAssignment, { scripture: ['reader'], utmost: ['', 'second'] });
  assert.equal(attempts, 2);
});

test('switches the devotional date at 17:30 and keeps it through midnight and calendar boundaries', () => {
  for (const [instant, expected] of [
    ['2026-09-22T09:29:59.999Z', '2026-09-22'],
    ['2026-09-22T09:30:00.000Z', '2026-09-23'],
    ['2026-09-22T15:59:59.999Z', '2026-09-23'],
    ['2026-09-22T16:00:00.000Z', '2026-09-23'],
    ['2026-09-23T00:30:00.000Z', '2026-09-23'],
    ['2026-09-30T09:30:00.000Z', '2026-10-01'],
    ['2026-12-31T09:30:00.000Z', '2027-01-01'],
    ['2028-02-28T09:30:00.000Z', '2028-02-29'],
    ['2028-02-29T09:30:00.000Z', '2028-03-01']
  ]) assert.equal(devotionalDate.dateKey(new Date(instant)), expected, instant);
  assert.equal(devotionalDate.dateParts(new Date('2026-09-22T16:00:00Z')).hour, 0);
});

test('expires current-day schedule at 17:30 even when its five-minute TTL has not elapsed', () => {
  const before = new Date('2026-09-22T09:29:00Z');
  const boundary = new Date('2026-09-22T09:30:00Z');
  const current = createScheduleCacheEntry({ date: '2026-09-22', ok: true, found: true }, before);
  assert.ok(validScheduleCache(current, before));
  assert.equal(validScheduleCache(current, boundary), null);
  assert.equal(createScheduleCacheEntry({ date: '2026-09-22' }, boundary), null);
  assert.ok(createScheduleCacheEntry({ date: '2026-09-23' }, boundary));
  const late = createScheduleCacheEntry({ date: '2026-09-23' }, new Date('2026-09-22T15:59:00Z'));
  assert.ok(validScheduleCache(late, new Date('2026-09-22T16:01:00Z')));
});

test('expires presence schedule cache after five minutes or a Taipei date change', () => {
  const now = new Date('2026-08-25T01:00:00.000Z');
  const entry = createScheduleCacheEntry({ ok: true, found: false, date: '2026-08-25' }, now);

  assert.equal(entry.date, '2026-08-25');
  assert.equal(validScheduleCache(entry, new Date(now.getTime() + SCHEDULE_CACHE_TTL_MS - 1)).found, false);
  assert.equal(validScheduleCache(entry, new Date(now.getTime() + SCHEDULE_CACHE_TTL_MS + 1)), null);
  assert.equal(validScheduleCache(entry, new Date('2026-08-26T01:00:00.000Z')), null);
  assert.equal(validScheduleCache({ ok: true, found: false }, now), null);
  assert.equal(createScheduleCacheEntry({ ok: true, found: false }, now), null);
  assert.equal(createScheduleCacheEntry({ ok: true, found: false, date: '2026-08-24' }, now), null);
});

test('intelligently divides scripture into readable 3-to-6 verse sections', () => {
  assert.deepEqual(smartSegmentSizes(12), [6, 6]);
  assert.deepEqual(smartSegmentSizes(13), [5, 5, 3]);
  assert.deepEqual(smartSegmentSizes(16), [5, 5, 6]);
  assert.deepEqual(scriptureSegments({ startCh: 1, startV: 9, endCh: 1, endV: 21 }, []), [
    { label: '9–13 節', start: { chapter: 1, verse: 9 }, end: { chapter: 1, verse: 13 }, count: 5 },
    { label: '14–18 節', start: { chapter: 1, verse: 14 }, end: { chapter: 1, verse: 18 }, count: 5 },
    { label: '19–21 節', start: { chapter: 1, verse: 19 }, end: { chapter: 1, verse: 21 }, count: 3 }
  ]);
});

test('keeps four Utmost slots while grouping the actual paragraphs', () => {
  assert.deepEqual(utmostParagraphSegments('一\n\n二\n\n三\n\n四\n\n五', 4).map((item) => item.label), [
    '第 1–2 段', '第 3 段', '第 4 段', '第 5 段'
  ]);
});

test('matches normalized Zoom names and aliases exactly', () => {
  const roster = [{
    memberId: 'member-1',
    name: '王小明',
    aliases: ['Amy 王'],
    canReadScripture: true,
    canReadUtmost: false,
    enabled: true,
    order: 1
  }];
  const snapshot = {
    status: 'active',
    participants: [
      { sessionId: 'a', displayName: '  ＡＭＹ   王 ' },
      { sessionId: 'b', displayName: '李小民' }
    ]
  };
  const derived = deriveRosterPresence(snapshot, roster);
  assert.equal(normalizeDisplayName('  ＡＭＹ   王 '), 'amy 王');
  assert.equal(derived.participants[0].memberId, 'member-1');
  assert.equal(derived.participants[1].memberId, '');
  assert.deepEqual(derived.scriptureCandidates.map((member) => member.memberId), ['member-1']);
  assert.equal(derived.utmostCandidates.length, 0);
});

test('matches unique consecutive Chinese name characters inside a longer Zoom name', () => {
  const roster = [
    {
      memberId: 'hui-zhen', name: '慧貞老師', aliases: ['慧貞'], canReadScripture: true,
      canReadUtmost: true, enabled: true, order: 1
    },
    {
      memberId: 'xian-tang', name: '献堂', aliases: ['羅爸爸', '献堂'], canReadScripture: true,
      canReadUtmost: true, enabled: true, order: 2
    }
  ];
  const derived = deriveRosterPresence({
    status: 'active',
    participants: [
      { sessionId: 'teacher', displayName: 'Teacher Amy 慧貞' },
      { sessionId: 'luo', displayName: '小組-献堂-手機' },
      { sessionId: 'generic', displayName: '今天代班老師' }
    ]
  }, roster);

  assert.equal(derived.participants[0].memberId, 'hui-zhen');
  assert.equal(derived.participants[1].memberId, 'xian-tang');
  assert.equal(derived.participants[2].memberId, '');
});

test('ignores church name prefixes when fuzzy matching Zoom display names', () => {
  const roster = [
    {
      memberId: 'xiu-zhu', name: '秀珠阿姨', aliases: ['秀珠'], canReadScripture: true,
      canReadUtmost: true, enabled: true, order: 1
    },
    {
      memberId: 'hui-wen', name: '惠文阿姨', aliases: ['惠文', '嘉義活水早靈修班'], canReadScripture: true,
      canReadUtmost: true, enabled: true, order: 2
    }
  ];
  const matcher = buildRosterMatcher(roster);
  const derived = deriveRosterPresence({
    status: 'active',
    participants: [{ sessionId: 'xiu-zhu', displayName: '嘉義活水-詹秀珠' }]
  }, roster);

  assert.equal(matcher.matchByHanToken.has('嘉義'), false);
  assert.equal(matcher.matchByHanToken.has('義活'), false);
  assert.equal(matcher.matchByHanToken.has('活水'), false);
  assert.deepEqual(matcher.errors, []);
  assert.deepEqual(matchRosterMemberIds(matcher, '活水-詹秀珠'), ['xiu-zhu']);
  assert.deepEqual(matchRosterMemberIds(matcher, '嘉義活水-詹秀珠'), ['xiu-zhu']);
  assert.equal(derived.participants[0].memberId, 'xiu-zhu');
  assert.deepEqual(matchRosterMemberIds(matcher, '嘉義活水早靈修班'), ['hui-wen']);
});

test('does not guess when the same two-character fragment belongs to multiple members', () => {
  const roster = [
    { memberId: 'a', name: '王小明', aliases: [], enabled: true },
    { memberId: 'b', name: '李小明', aliases: [], enabled: true }
  ];
  const matcher = buildRosterMatcher(roster);
  const derived = deriveRosterPresence({
    status: 'active', participants: [{ sessionId: 'guest', displayName: '訪客 小明 同學' }]
  }, roster);

  assert.equal(matcher.matchByHanToken.has('小明'), false);
  assert.match(matcher.errors.join('\n'), /小明/);
  assert.equal(derived.participants[0].memberId, '');
});

test('does not warn when different members only share surname plus first given-name character', () => {
  const roster = [
    { memberId: '24', name: '淑玲阿姨', aliases: ['嘉義活水-李淑玲'], enabled: true },
    { memberId: '34', name: '淑貞阿姨', aliases: ['李淑貞'], enabled: true },
    { memberId: '35', name: '怡君姊姊', aliases: ['施怡君'], enabled: true },
    { memberId: '36', name: '怡婷姊姊', aliases: ['施怡婷'], enabled: true }
  ];
  const matcher = buildRosterMatcher(roster);

  assert.deepEqual(matcher.errors, []);
  assert.equal(matcher.matchByHanToken.has('李淑'), false);
  assert.equal(matcher.matchByHanToken.has('施怡'), false);
  assert.deepEqual(matchRosterMemberIds(matcher, '李淑'), []);
  assert.deepEqual(matchRosterMemberIds(matcher, '施怡'), []);
  assert.deepEqual(matchRosterMemberIds(matcher, '嘉義活水-李淑玲'), ['24']);
  assert.deepEqual(matchRosterMemberIds(matcher, '李淑貞'), ['34']);
  assert.deepEqual(matchRosterMemberIds(matcher, '施怡君'), ['35']);
});

test('does not identify an unlisted 詹秀琴 as 秀珠 through their surname prefix', () => {
  const roster = [{
    memberId: '8', name: '秀珠阿姨', aliases: ['詹秀珠', '活水-詹秀珠'],
    canReadScripture: true, canReadUtmost: true, enabled: true, order: 8
  }];
  const matcher = buildRosterMatcher(roster);
  assert.equal(matcher.matchByHanToken.has('詹秀'), false);
  for (const displayName of ['詹秀琴', '活水-詹秀琴', '嘉義活水詹秀琴', '秀琴 的 A56', '詹秀']) {
    const derived = deriveRosterPresence({ status: 'active', participants: [{ sessionId: 'q', displayName }] }, roster);
    assert.deepEqual(derived.participants[0].memberIds, [], displayName);
    assert.deepEqual(derived.onlineMembers, [], displayName);
    assert.deepEqual(derived.scriptureCandidates, [], displayName);
    assert.deepEqual(derived.utmostCandidates, [], displayName);
  }
  for (const displayName of ['詹秀珠', '活水-詹秀珠', '嘉義活水詹秀珠', '秀珠 的 iPhone']) {
    assert.deepEqual(matchRosterMemberIds(matcher, displayName), ['8'], displayName);
  }
  const both = deriveRosterPresence({ status: 'active', participants: [
    { sessionId: 'z', displayName: '詹秀珠' }, { sessionId: 'q', displayName: '詹秀琴' }
  ] }, roster);
  assert.deepEqual(both.participants.map((participant) => participant.memberIds), [['8'], []]);
  // After 秀珠 leaves, 秀琴 must not keep her marked online.
  assert.deepEqual(deriveRosterPresence({ status: 'active', participants: [both.participants[1]] }, roster).onlineMembers, []);
});

test('keeps surname-prefix lookalikes separate when both people are registered', () => {
  const matcher = buildRosterMatcher([
    { memberId: 'z', name: '秀珠阿姨', aliases: ['詹秀珠'], enabled: true },
    { memberId: 'q', name: '秀琴阿姨', aliases: ['詹秀琴'], enabled: true }
  ]);
  assert.deepEqual(matchRosterMemberIds(matcher, '活水-詹秀珠'), ['z']);
  assert.deepEqual(matchRosterMemberIds(matcher, '活水-詹秀琴'), ['q']);
  assert.deepEqual(matchRosterMemberIds(matcher, '秀琴 的 A56'), ['q']);
  assert.deepEqual(matcher.errors, []);
});

test('requires a supplied surname to agree with 淑貞 registered aliases', () => {
  const roster = [
    { memberId: '24', name: '淑玲阿姨', aliases: ['嘉義活水-李淑玲'], enabled: true },
    { memberId: '34', name: '淑貞阿姨', aliases: ['李淑貞'], enabled: true, canReadScripture: true }
  ];
  const matcher = buildRosterMatcher(roster);
  for (const name of ['陳淑貞', '活水-陳淑貞', '林淑貞的iPhone', '詹淑貞', '李淑珍']) {
    assert.deepEqual(matchRosterMemberIds(matcher, name), [], name);
  }
  for (const name of ['李淑貞', '活水-李淑貞', '嘉義活水李淑貞', '淑貞 的 iPhone', '老師淑貞']) {
    assert.deepEqual(matchRosterMemberIds(matcher, name), ['34'], name);
  }
  assert.deepEqual(matchRosterMemberIds(matcher, '嘉義活水-李淑玲'), ['24']);
  assert.deepEqual(deriveRosterPresence({ status: 'active', participants: [
    { sessionId: 'other', displayName: '陳淑貞' }
  ] }, roster).scriptureCandidates, []);
});

test('allows an explicit shared Zoom account name to mark multiple roster members online', () => {
  const roster = [
    { memberId: '17', name: '鈺珍阿姨', aliases: ['黃鈺珍&沈星華'], canReadScripture: true, canReadUtmost: true, enabled: true, order: 17 },
    { memberId: '18', name: '星華叔叔', aliases: ['黃鈺珍&沈星華'], canReadScripture: true, canReadUtmost: false, enabled: true, order: 18 }
  ];
  const matcher = buildRosterMatcher(roster);
  const derived = deriveRosterPresence({
    status: 'active',
    participants: [{ sessionId: 'shared', displayName: '黃鈺珍&沈星華' }]
  }, roster);

  assert.deepEqual(matcher.errors, []);
  assert.deepEqual(matchRosterMemberIds(matcher, '黃鈺珍&沈星華'), ['17', '18']);
  assert.deepEqual(derived.participants[0].memberIds, ['17', '18']);
  assert.deepEqual(derived.onlineMembers.map((member) => member.memberId), ['17', '18']);
  assert.deepEqual(derived.scriptureCandidates.map((member) => member.memberId), ['17', '18']);
  assert.deepEqual(derived.utmostCandidates.map((member) => member.memberId), ['17']);
  assert.equal(derived.acceptedSharedDuplicateMessages.has('姓名或別名重複「黃鈺珍&沈星華」：17、18'), true);
  assert.equal(derived.acceptedSharedDuplicateMessages.has('姓名片段重複「星華」：17、18'), true);
});

test('allows identical Zoom aliases as shared accounts but only for exact matches', () => {
  const roster = [
    { memberId: 'a', name: '甲', aliases: ['家用 iPad'], enabled: true, order: 1 },
    { memberId: 'b', name: '乙', aliases: ['家用 iPad'], enabled: true, order: 2 }
  ];
  const matcher = buildRosterMatcher(roster);
  const derived = deriveRosterPresence({
    status: 'active',
    participants: [
      { sessionId: 'exact', displayName: '家用 iPad' },
      { sessionId: 'fuzzy', displayName: '今天用家用 iPad 加入' }
    ]
  }, roster);

  assert.deepEqual(matcher.errors, []);
  assert.deepEqual(matchRosterMemberIds(matcher, '家用 iPad'), ['a', 'b']);
  assert.deepEqual(derived.participants[0].memberIds, ['a', 'b']);
  assert.deepEqual(derived.participants[1].memberIds, []);
  assert.deepEqual(derived.onlineMembers.map((member) => member.memberId), ['a', 'b']);
});

test('reports duplicate roster names instead of treating them as a shared account', () => {
  const roster = [
    { memberId: 'a', name: '王小明', aliases: [], enabled: true },
    { memberId: 'b', name: '王小明', aliases: [], enabled: true }
  ];
  const matcher = buildRosterMatcher(roster);
  assert.equal(matcher.matchByName.has('王小明'), false);
  assert.deepEqual(matchRosterMemberIds(matcher, '王小明'), []);
  assert.match(matcher.errors.join('\n'), /王小明/);
});

test('keeps a member online until all matching Zoom sessions leave', () => {
  const roster = [{
    memberId: 'member-1', name: '王小明', aliases: [], canReadScripture: true,
    canReadUtmost: true, enabled: true, order: 1
  }];
  const twoDevices = deriveRosterPresence({
    status: 'active',
    participants: [
      { sessionId: 'phone', displayName: '王小明' },
      { sessionId: 'computer', displayName: '王小明' }
    ]
  }, roster);
  assert.equal(twoDevices.onlineMembers.length, 1);
  const oneDevice = deriveRosterPresence({
    status: 'active', participants: [{ sessionId: 'computer', displayName: '王小明' }]
  }, roster);
  assert.equal(oneDevice.onlineMembers.length, 1);
  assert.equal(deriveRosterPresence({ status: 'active', participants: [] }, roster).onlineMembers.length, 0);
});

test('reports duplicate names instead of guessing', () => {
  const roster = [
    { memberId: 'a', name: '甲', aliases: [], enabled: true },
    { memberId: 'b', name: '甲', aliases: [], enabled: true }
  ];
  const matcher = buildRosterMatcher(roster);
  assert.equal(matcher.matchByName.has('甲'), false);
  assert.match(matcher.errors.join('\n'), /甲/);
});

test('keeps device secrets out of renderer bridges', () => {
  const preload = fs.readFileSync(path.join(root, 'src', 'host', 'host-preload.js'), 'utf8');
  const presence = fs.readFileSync(path.join(root, 'src', 'presence.js'), 'utf8');
  assert.match(presence, /safeStorage\.encryptString/);
  assert.doesNotMatch(preload, /deviceToken|encryptedToken|safeStorage/);
  assert.match(presence, /authorization: `Bearer \$\{this\.device\.token\}`/);
});

test('macOS compatibility is bound to one unchanged device file and can only relaunch before the first window', async t => {
  const { pairingStartup } = require('../src/presence');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pair-startup-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const file = path.join(dir, 'presence-device.json');
  const marker = path.join(dir, 'presence-storage.json');
  let restarts = 0, name = '靈修班主持助手';
  const application = { isPackaged:true, commandLine:{hasSwitch:()=>false}, getPath:()=>dir,
    getName:()=>name, setName:value=>{name=value;}, relaunch:()=>{restarts++;}, exit:code=>assert.equal(code,0) };
  const launch = () => pairingStartup(application,'darwin');
  assert.equal(launch(),null);
  const original = JSON.stringify({serviceUrl:'https://example.invalid',deviceId:'test',label:'test',encryptedToken:'opaque'});
  fs.writeFileSync(file,original);
  assert.equal(pairingStartup(application,'win32'),null);
  assert.equal(pairingStartup({...application,isPackaged:false},'darwin'),null);
  assert.equal(pairingStartup({...application,commandLine:{hasSwitch:()=>true}},'darwin'),null);
  const first = launch();
  assert.equal(first.legacy,false);
  assert.equal(first.retryLegacy(),true);
  assert.equal(first.retryLegacy(),false);
  assert.equal(restarts,1);
  const legacy = launch();
  assert.equal(name,'lingxiu-cover');
  legacy.restoreName();
  assert.equal(name,'靈修班主持助手');
  assert.equal(legacy.pending,true);
  assert.equal(legacy.retryLegacy(),false);
  legacy.mark('verified');
  assert.equal(fs.readFileSync(file,'utf8'),original);
  const again = launch();
  assert.equal(again.legacy,true);
  again.restoreName();
  assert.equal(again.pending,false);
  fs.writeFileSync(file,original.replace('opaque','replacement'));
  assert.equal(again.matches(),false);
  assert.equal(launch().legacy,false);
  fs.writeFileSync(marker,'{');
  assert.equal(launch().retryLegacy(),false);
  fs.unlinkSync(file);
  assert.equal(launch(),null);
  assert.equal(restarts,1);
  const main = fs.readFileSync(path.join(root,'src/main.js'),'utf8');
  assert.match(main,/pairingStartup\(app\)[\s\S]*app\.whenReady\(\)\.then\(async \(\) => \{\s*storageStartup\?\.restoreName\(\)[\s\S]*presenceManager\.start\(true\)[\s\S]*await createWindow\(\)/);
  assert.equal(main.match(/presenceManager\.start\(true\)/g).length,1);
});

test('pending pairing preserves the original file on lock, network failure and authorization denial', async t => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pair-check-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const file = path.join(dir,'presence-device.json');
  const stored = JSON.stringify({serviceUrl:'https://example.invalid',deviceId:'synthetic',label:'fixture',encryptedToken:'bW9jaw=='});
  fs.writeFileSync(file,stored);
  let available = false, status = 0, requests = 0, mode = 'pending';
  const module = {exports:{}};
  const source = fs.readFileSync(path.join(root,'src/presence.js'),'utf8');
  const safeStorage = { isEncryptionAvailable:()=>available, decryptString:()=> 'x'.repeat(43) };
  const load = name => name === 'electron' ? { app:{getPath:()=>dir,isPackaged:true}, safeStorage }
    : name.startsWith('./') ? require(path.join(root,'src',name)) : require(name);
  const fetch = async (address,options) => {
    requests++;
    assert.equal(address,'https://example.invalid/v1/bootstrap');
    assert.ok(!options.body);
    if (!status) throw Error('offline');
    return Response.json({ok:true,assignmentStats:{}},{status});
  };
  vm.compileFunction(source,['module','require','fetch'])(module,load,fetch);
  const startup = {matches:()=>true, pending:true, mark:newMode=>{mode=newMode;}};
  const manager = new module.exports.PresenceManager({startup});
  assert.equal(await manager.loadDevice(),false);
  assert.equal(requests,0);
  assert.equal(manager.state.retryPairing,true);
  await assert.rejects(manager.pair({}),/重試原有配對/);
  available = true;
  assert.equal(await manager.loadDevice(),false);
  assert.match(manager.state.error,/連線後重試/);
  assert.equal(mode,'pending');
  await assert.rejects(manager.pair({}),/重試原有配對/);
  for (status of [401,403]) {
    assert.equal(await manager.loadDevice(),false);
    assert.equal(manager.device,null);
    assert.equal(manager.state.retryPairing,false);
    assert.equal(mode,'revoked');
    assert.match(manager.state.error,/配對已失效/);
  }
  status = 200;
  const valid = new module.exports.PresenceManager({startup});
  assert.equal(await valid.loadDevice(),true);
  assert.equal(mode,'verified');
  assert.equal(valid.publicState().configured,true);
  assert.equal(JSON.stringify(valid.publicState()).includes('x'.repeat(43)),false);
  await assert.rejects(valid.pair({}),/已保留配對/);
  assert.equal(fs.readFileSync(file,'utf8'),stored);
});

test('host console is a separate locked-down renderer', () => {
  const main = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'host', 'index.html'), 'utf8');
  assert.match(main, /HOST_ENTRY_PATH/);
  assert.match(main, /contextIsolation: true,[\s\S]*?nodeIntegration: false,[\s\S]*?sandbox: true/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /id="scriptureAssignments"/);
  assert.match(html, /id="utmostAssignments"/);
  assert.match(html, /id="scriptureEligibleList"/);
  assert.match(html, /id="utmostEligibleList"/);
  assert.doesNotMatch(html, /id="slotPicker"/);
  assert.match(html, /id="allOnlineList"/);
  assert.match(html, /id="rosterList"/);
  assert.match(html, /id="openRosterSheetButton"/);
});

test('keeps the host roster current without removing manual refresh', () => {
  const main = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
  const presence = fs.readFileSync(path.join(root, 'src', 'presence.js'), 'utf8');
  const host = fs.readFileSync(path.join(root, 'src', 'host', 'host.js'), 'utf8');
  const hostPreload = fs.readFileSync(path.join(root, 'src', 'host', 'host-preload.js'), 'utf8');

  assert.match(main, /const HOST_PRESENCE_REFRESH_INTERVAL_MS = 60_000;/);
  assert.match(main, /function startHostPresenceRefresh\(\)[\s\S]*?refreshHostPresence\(\);[\s\S]*?setInterval\(refreshHostPresence, HOST_PRESENCE_REFRESH_INTERVAL_MS\)/);
  assert.match(main, /function openHostWindow\(\)[\s\S]*?startHostPresenceRefresh\(\)/);
  assert.match(main, /window\.on\('closed',[\s\S]*?stopHostPresenceRefresh\(\)/);
  assert.match(presence, /if \(this\.bootstrapRefreshPromise\) return this\.bootstrapRefreshPromise;/);
  assert.match(presence, /this\.bootstrapGeneration \+= 1;[\s\S]*?this\.bootstrapRefreshPromise = null;/);
  assert.match(presence, /generation !== this\.bootstrapGeneration \|\| device !== this\.device/);
  assert.match(presence, /const reconnected = this\.connectedOnce;[\s\S]*?if \(reconnected\) this\.refreshBootstrap\(\)/);
  assert.match(host, /refreshButton'[\s\S]*?refreshHostDailyData\(\)/);
  assert.match(host, /function refreshHostDailyData\(\)[\s\S]*?window\.hostApi\.refresh\(\)/);
  assert.match(host, /function renderRoster\(roster\)/);
  assert.match(host, /openRosterSheetButton'[\s\S]*?window\.hostApi\.openRosterSheet\(\)/);
  assert.match(hostPreload, /openRosterSheet: \(\) => ipcRenderer\.invoke\('host:open-roster-sheet'\)/);
  assert.match(main, /trustedHandle\('host:open-roster-sheet'[\s\S]*?openApprovedExternal\(ROSTER_SHEET_URL\)/);
});
