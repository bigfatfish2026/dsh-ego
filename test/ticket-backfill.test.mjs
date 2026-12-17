/**
 * 夜票号回填的单测（纯函数 + 临时 sqlite，不联网、不碰真库）
 *
 * 覆盖票面要求四种情形：唯一命中回填、多命中不回填、0 命中不回填、票号已被
 * 别的夜条目占用不回填；另加 413-420 八张真实票夹具与 sqlite 读数。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BACKFILL_WINDOW_MS,
  MIN_MATCH_GAP_MS,
  createTicketReader,
  matchNightTickets,
  pickClosestTicket,
  readTicketsFromDb,
} from '../lib/ticket-backfill.js';
import { createRoundEngine } from '../lib/engines/round.js';
import { isoWeekKey } from '../lib/night.js';
import { defaultState } from '../lib/state.js';

const minute = 60_000;
const T0 = Date.parse('2026-12-10T23:30:00.000Z');

test('唯一命中：窗口内只有一张票就回填', () => {
  const { fills, misses } = matchNightTickets(
    [{ callId: 'proactive-1', createdAt: T0, ticketId: '' }],
    [{ id: 't-one', createdAt: T0 + 3 * minute }],
  );
  assert.equal(misses.length, 0);
  assert.deepEqual(fills, [
    { callId: 'proactive-1', ticketId: 't-one', createdAt: new Date(T0 + 3 * minute).toISOString() },
  ]);
});

test('多命中：两张票差不到 3 分钟就留空，不猜', () => {
  const { fills, misses } = matchNightTickets(
    [{ callId: 'proactive-2', createdAt: T0, ticketId: '' }],
    [
      { id: 't-a', createdAt: T0 + 1 * minute },
      { id: 't-b', createdAt: T0 + 3 * minute },
    ],
  );
  assert.equal(fills.length, 0);
  assert.equal(misses.length, 1);
  assert.equal(misses[0].reason, 'multiple');
  assert.deepEqual(misses[0].candidates, ['t-a', 't-b']);
});

test('多命中差距大：取离 at 最近的一张', () => {
  const { fills, misses } = matchNightTickets(
    [{ callId: 'proactive-2b', createdAt: T0, ticketId: '' }],
    [
      { id: 't-far', createdAt: T0 + 11 * minute },
      { id: 't-near', createdAt: T0 + 2 * minute },
    ],
  );
  assert.equal(misses.length, 0);
  assert.deepEqual(fills, [
    { callId: 'proactive-2b', ticketId: 't-near', createdAt: new Date(T0 + 2 * minute).toISOString() },
  ]);
});

test('pickClosestTicket 纯函数：单张 / 差距大取最近 / 差距小留空 / 0 张 / 锚点非法', () => {
  assert.equal(pickClosestTicket([{ id: 't-one', createdAt: T0 + minute }], T0)?.id, 't-one');
  assert.equal(
    pickClosestTicket(
      [
        { id: 't-near', createdAt: T0 + minute },
        { id: 't-far', createdAt: T0 + 10 * minute },
      ],
      T0,
    )?.id,
    't-near',
  );
  assert.equal(
    pickClosestTicket(
      [
        { id: 't-a', createdAt: T0 + minute },
        { id: 't-b', createdAt: T0 + 2 * minute },
      ],
      T0,
    ),
    null,
  );
  assert.equal(pickClosestTicket([], T0), null);
  assert.equal(pickClosestTicket([{ id: 't-x', createdAt: T0 }], NaN), null);
  assert.equal(MIN_MATCH_GAP_MS, 3 * minute);
});

test('0 命中：窗口内没有票就留空', () => {
  const { fills, misses } = matchNightTickets(
    [{ callId: 'proactive-3', createdAt: T0, ticketId: '' }],
    [
      { id: 't-before', createdAt: T0 - minute },
      { id: 't-after', createdAt: T0 + BACKFILL_WINDOW_MS + minute },
    ],
  );
  assert.equal(fills.length, 0);
  assert.equal(misses.length, 1);
  assert.equal(misses[0].reason, 'none');
});

test('已被占用：票号已写在别的夜条目上就不再回填', () => {
  const { fills, misses } = matchNightTickets(
    [
      { callId: 'proactive-4', createdAt: T0, ticketId: 't-used' },
      { callId: 'proactive-5', createdAt: T0 + minute, ticketId: '' },
    ],
    [{ id: 't-used', createdAt: T0 + 2 * minute }],
  );
  assert.equal(fills.length, 0);
  assert.equal(misses.length, 1);
  assert.equal(misses[0].callId, 'proactive-5');
  assert.equal(misses[0].reason, 'none');
});

test('同一次扫描里两张空条目抢同一张票：先入队的那条拿到，另一条留空', () => {
  const { fills, misses } = matchNightTickets(
    [
      { callId: 'proactive-6', createdAt: T0, ticketId: '' },
      { callId: 'proactive-7', createdAt: T0 + 2 * minute, ticketId: '' },
    ],
    [{ id: 't-only', createdAt: T0 + 3 * minute }],
  );
  assert.deepEqual(fills.map((fill) => [fill.callId, fill.ticketId]), [['proactive-6', 't-only']]);
  assert.equal(misses.length, 1);
  assert.equal(misses[0].callId, 'proactive-7');
});

test('老条目用 at 当锚点；没有时间的空条目记 no-anchor', () => {
  const { fills, misses } = matchNightTickets(
    [
      { callId: 'proactive-old', at: T0, ticketId: '' },
      { callId: 'proactive-broken', ticketId: '' },
    ],
    [{ id: 't-old', createdAt: T0 + minute }],
  );
  assert.deepEqual(fills.map((fill) => [fill.callId, fill.ticketId]), [['proactive-old', 't-old']]);
  assert.equal(misses.length, 1);
  assert.equal(misses[0].reason, 'no-anchor');
});

test('413-420 八张真实票：8/8 唯一命中', () => {
  const entries = [
    ['proactive-2026-12-11-413', 1796926694091],
    ['proactive-2026-12-11-414', 1796927601264],
    ['proactive-2026-12-11-415', 1796928534145],
    ['proactive-2026-12-11-416', 1796932906691],
    ['proactive-2026-12-11-417', 1796933890162],
    ['proactive-2026-12-11-418', 1796942183348],
    ['proactive-2026-12-11-419', 1796943672222],
    ['proactive-2026-12-11-420', 1796945431868],
  ].map(([callId, createdAt]) => ({ callId, createdAt, ticketId: '' }));
  const tickets = [
    ['t-mxhvu4by-4p0w', '2026-12-10T18:20:25.582Z'],
    ['t-mxhwgvea-kqol', '2026-12-10T18:38:07.090Z'],
    ['t-mxhx3tru-s2f8', '2026-12-10T18:55:58.074Z'],
    ['t-mxhzhyo1-378e', '2026-12-10T20:02:56.833Z'],
    ['t-mxi047hh-l0j7', '2026-12-10T20:20:14.693Z'],
    ['t-mxi54xpw-aqwc', '2026-12-10T22:40:46.773Z'],
    ['t-mxi5xf1r-2aup', '2026-12-10T23:02:55.599Z'],
    ['t-mxi70ay1-dwqm', '2026-12-10T23:33:09.865Z'],
  ].map(([id, createdAt]) => ({ id, createdAt }));
  const { fills, misses } = matchNightTickets(entries, tickets);
  assert.equal(misses.length, 0);
  assert.deepEqual(
    fills.map((fill) => [fill.callId.slice(-3), fill.ticketId]),
    [
      ['413', 't-mxhvu4by-4p0w'],
      ['414', 't-mxhwgvea-kqol'],
      ['415', 't-mxhx3tru-s2f8'],
      ['416', 't-mxhzhyo1-378e'],
      ['417', 't-mxi047hh-l0j7'],
      ['418', 't-mxi54xpw-aqwc'],
      ['419', 't-mxi5xf1r-2aup'],
      ['420', 't-mxi70ay1-dwqm'],
    ],
  );
});

test('只读 sqlite：按 createdAt 区间取 id/createdAt', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ego-backfill-test-'));
  const file = path.join(dir, 'tickets.db');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE tickets (id TEXT PRIMARY KEY, createdAt TEXT NOT NULL);
    INSERT INTO tickets VALUES ('t-in', '2026-12-10T23:31:00.000Z');
    INSERT INTO tickets VALUES ('t-in-2', '2026-12-10T23:33:00.000Z');
    INSERT INTO tickets VALUES ('t-out', '2026-12-10T23:46:00.000Z');
  `);
  db.close();
  try {
    const rows = await readTicketsFromDb(file, {
      fromMs: T0,
      toMs: T0 + BACKFILL_WINDOW_MS,
    });
    assert.deepEqual(rows.map((row) => row.id), ['t-in', 't-in-2']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('读数优先走服务；服务读不到退只读库', async () => {
  const serviceTickets = [{ id: 't-svc', createdAt: new Date(T0 + minute).toISOString() }];
  const viaService = createTicketReader({
    readService: () => ({ payload: () => ({ tickets: serviceTickets }) }),
    readDb: () => {
      throw new Error('不该走库');
    },
  });
  assert.deepEqual(await viaService({ fromMs: T0, toMs: T0 + 8 * minute }), [
    { id: 't-svc', createdAt: new Date(T0 + minute).toISOString() },
  ]);

  const viaDb = createTicketReader({
    readService: () => {
      throw new Error('服务不在');
    },
    readDb: async () => [{ id: 't-db', createdAt: new Date(T0 + 2 * minute).toISOString() }],
  });
  assert.deepEqual(await viaDb({ fromMs: T0, toMs: T0 + 8 * minute }), [
    { id: 't-db', createdAt: new Date(T0 + 2 * minute).toISOString() },
  ]);
});

test('round 接线：回填写回台账并补工单池', async () => {
  const state = defaultState();
  state.nightTickets = [
    { callId: 'proactive-9', goal: 'bl-test-1 补一行说明', brief: '补一行说明', ticketId: '', at: T0 },
  ];
  const logs = [];
  const rows = [{ id: 'bl-test-1', title: '补一行说明', status: 'todo', note: '', ticketIds: [] }];
  const store = {
    rows,
    list: () => rows.map((row) => ({ ...row, ticketIds: [...(row.ticketIds ?? [])] })),
    upsert: (input) => {
      const row = rows.find((one) => one.id === input.id);
      if (!row) throw new Error(`工单 ${input.id} 不存在`);
      row.ticketIds = [...new Set([...(row.ticketIds ?? []), ...(input.tickets ?? [])])];
      return { id: row.id, action: 'updated' };
    },
    db: { close: () => {} },
  };
  const round = createRoundEngine({
    cfg: {
      quietStart: 23.66,
      quietEnd: 8,
      nightMode: true,
      pendingTtlMinutes: 30,
      targetSession: '',
      nightDigest: false,
      tickIntervalMinutes: 60,
      delayMaxMinutes: 8,
      diceProbability: 1,
    },
    state,
    save: () => {},
    log: (line) => logs.push(line),
    gate: {},
    ctx: {},
    proposer: {},
    adjudicator: {},
    scopeOf: () => 'c2c',
    fmt: (value) => String(value),
    readTickets: async () => [{ id: 't-backfilled', createdAt: new Date(T0 + 2 * minute).toISOString() }],
    openNightStore: async () => store,
  });

  const result = await round.backfillNightTickets(T0);
  assert.deepEqual(result, { filled: 1, missed: 0 });
  assert.equal(state.nightTickets[0].ticketId, 't-backfilled');
  assert.deepEqual(rows[0].ticketIds, ['t-backfilled']);
  assert.ok(logs.some((line) => line === 'night_backfill:proactive-9｜票号 t-backfilled｜how=time'));
});

test('round 接线：夜间自开票（goal 里没 bl- 号）记来源为空，不碰工单池', async () => {
  const state = defaultState();
  state.nightTickets = [
    { callId: 'proactive-11', goal: '提议中的一句话', brief: '提议中的一句话', ticketId: '', at: T0 },
  ];
  const logs = [];
  const upserts = [];
  const round = createRoundEngine({
    cfg: {
      quietStart: 23.66,
      quietEnd: 8,
      nightMode: true,
      pendingTtlMinutes: 30,
      targetSession: '',
      nightDigest: false,
      tickIntervalMinutes: 60,
      delayMaxMinutes: 8,
      diceProbability: 1,
    },
    state,
    save: () => {},
    log: (line) => logs.push(line),
    gate: {},
    ctx: {},
    proposer: {},
    adjudicator: {},
    scopeOf: () => 'c2c',
    fmt: (value) => String(value),
    readTickets: async () => [{ id: 't-night-own', createdAt: new Date(T0 + 2 * minute).toISOString() }],
    openNightStore: async () => ({
      list: () => [],
      upsert: (input) => {
        upserts.push(input);
        return { id: input.id, action: 'updated' };
      },
      db: { close: () => {} },
    }),
  });

  const result = await round.backfillNightTickets(T0);
  assert.deepEqual(result, { filled: 1, missed: 0 });
  assert.equal(state.nightTickets[0].ticketId, 't-night-own');
  assert.ok(
    logs.some((line) => line === 'night_backfill:proactive-11｜票号 t-night-own｜夜间自开票无来源工单｜提议中的一句话'),
  );
  assert.ok(!logs.some((line) => line.includes('缺 backlogId 或 ticketId')));
  assert.deepEqual(upserts, []);
});

test('round 接线：0 命中留空并记一行 miss，不硬猜', async () => {
  const state = defaultState();
  state.nightTickets = [
    { callId: 'proactive-10', goal: '/tmp/a 补一行', brief: '补一行', ticketId: '', at: T0 },
  ];
  const logs = [];
  const round = createRoundEngine({
    cfg: {
      quietStart: 23.66,
      quietEnd: 8,
      nightMode: true,
      pendingTtlMinutes: 30,
      targetSession: '',
      nightDigest: false,
      tickIntervalMinutes: 60,
      delayMaxMinutes: 8,
      diceProbability: 1,
    },
    state,
    save: () => {},
    log: (line) => logs.push(line),
    gate: {},
    ctx: {},
    proposer: {},
    adjudicator: {},
    scopeOf: () => 'c2c',
    fmt: (value) => String(value),
    readTickets: async () => [],
    openNightStore: async () => ({ list: () => [], db: { close: () => {} } }),
  });

  const result = await round.backfillNightTickets(T0 + 5 * minute);
  assert.deepEqual(result, { filled: 0, missed: 1 });
  assert.equal(state.nightTickets[0].ticketId, '');
  assert.ok(logs.some((line) => line.startsWith('night_backfill:miss｜新入队空票号 1 条：0命中 1')));
});

const HOUR = 60 * 60_000;

/** 每周对账的假装置：目标会话在活表、followup 记进 sent，日志进 logs */
function reconcileRig() {
  const state = defaultState();
  const logs = [];
  const sent = [];
  const round = createRoundEngine({
    cfg: {
      quietStart: 23.66,
      quietEnd: 8,
      nightMode: true,
      nightDigest: true,
      privateOnly: false,
      pendingTtlMinutes: 90,
      targetSession: 'session-owner',
      tickIntervalMinutes: 60,
      delayMaxMinutes: 8,
      diceProbability: 1,
    },
    state,
    save: () => {},
    log: (line) => logs.push(line),
    gate: {},
    ctx: {
      agents: {
        get: () => ({
          status: 'idle',
          session: {},
          followup: async (message) => {
            sent.push(message);
          },
        }),
      },
    },
    proposer: {},
    adjudicator: {},
    scopeOf: () => 'c2c',
    fmt: (value) => String(value),
    readTickets: async () => [],
    openNightStore: async () => ({ list: () => [], db: { close: () => {} } }),
  });
  return { state, logs, sent, round };
}

test('24h 内新 miss 立报，每周对账不掺和', async () => {
  const { state, logs, sent, round } = reconcileRig();
  const now = new Date(2026, 11, 9, 10, 0).getTime();
  state.nightTickets = [
    { callId: 'p-fresh', goal: '/tmp/a', brief: '补一行', ticketId: '', at: now - 2 * HOUR, createdAt: now - 2 * HOUR },
  ];

  await round.backfillNightTickets(now);
  assert.ok(
    logs.some((line) => line.startsWith('night_backfill:miss｜新入队空票号 1 条')),
    '24h 内的新 miss 仍旧当拍报',
  );
  const reconciled = await round.reconcileNightTickets(now);
  assert.deepEqual(reconciled, { skipped: true, total: 0 }, '没超期条目不进对账');
  assert.equal(sent.length, 0);
  assert.equal(logs.filter((line) => line.startsWith('night_reconcile:')).length, 0);
});

test('超期条目本周已对账过就不再报', async () => {
  const { state, logs, sent, round } = reconcileRig();
  const now = new Date(2026, 11, 9, 10, 0).getTime();
  state.nightTickets = [
    { callId: 'p-old', goal: '/tmp/b', brief: '补两行', ticketId: '', at: now - 30 * HOUR, createdAt: now - 30 * HOUR },
  ];
  state.nightReconcileWeek = isoWeekKey(now);

  const result = await round.reconcileNightTickets(now);
  assert.deepEqual(result, { skipped: true, total: 1 });
  assert.equal(logs.filter((line) => line.startsWith('night_reconcile:')).length, 0);
  assert.equal(sent.length, 0, '本周报过了就不再提醒');
});

test('跨周再报一次：空票号与队列 pending 一起汇总，同一周第二次静默', async () => {
  const { state, logs, sent, round } = reconcileRig();
  const now = new Date(2026, 11, 9, 10, 0).getTime();
  state.nightTickets = [
    { callId: 'p-old', goal: '/tmp/b', brief: '补两行', ticketId: '', at: now - 30 * HOUR, createdAt: now - 30 * HOUR },
  ];
  state.pendingNightTicketQueue = [
    { id: 'q1', callId: 'p-queued', goal: '/tmp/c', brief: '补三行', at: now - 26 * HOUR },
  ];
  state.nightReconcileWeek = isoWeekKey(now - 7 * 24 * HOUR);

  const first = await round.reconcileNightTickets(now);
  assert.equal(first.ok, true);
  assert.equal(first.total, 2);
  assert.equal(first.reminded, true);
  assert.equal(sent.length, 1, '一次 owner 提醒');
  assert.match(sent[0].content[0].text, /超 24h 还没开票 2 条（空票号 1、申请压着 1/);
  assert.equal(state.nightReconcileWeek, isoWeekKey(now), '本周键落盘');
  const lines = logs.filter((line) => line.startsWith('night_reconcile:'));
  assert.equal(lines.length, 1, '一周只留一行汇总日志');
  assert.match(lines[0], /night_reconcile:2026-W50｜超期未开票 2 条（空票号 1、队列 pending 1）/);

  const second = await round.reconcileNightTickets(now + HOUR);
  assert.deepEqual(second, { skipped: true, total: 2 });
  assert.equal(sent.length, 1, '同一周不再发第二条');
});
