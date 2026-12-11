/**
 * 状态文件的单测：TTL 过期、连败推后、读写往返（只碰临时目录）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  STATE_VERSION,
  createStateStore,
  defaultState,
  isExpired,
  prunePending,
  readState,
  recordFailure,
  recordSuccess,
  writeState,
} from '../lib/state.js';

const T0 = new Date('2026-11-08T06:50:00Z').getTime();

test('存着的话过了 TTL 就不再用', () => {
  const state = defaultState();
  state.pendingSayQueue = [{ id: 'p1', text: '要不要把备份清了', at: T0 }];
  state.pendingSeq = 1;
  const fresh = prunePending(state, T0 + 29 * 60 * 1000, 30);
  assert.equal(fresh.say?.text, '要不要把备份清了', '29 分钟还在');
  assert.equal(fresh.droppedSay, 0);

  const stale = prunePending(state, T0 + 30 * 60 * 1000, 30);
  assert.equal(stale.say, null, '正好 30 分钟算过期');
  assert.equal(stale.droppedSay, 1);
  assert.equal(state.pendingSayQueue.length, 0, '过期条目要从队列里摘掉');
});

test('存的票一样有 TTL，两条队列互不影响', () => {
  const state = defaultState();
  state.pendingTicketQueue = [{ id: 'p1', goal: '把 TODO 补完', brief: 'TODO', callId: 'proactive-2026-11-08-1', at: T0 }];
  state.pendingSayQueue = [{ id: 'p2', text: '还在', at: T0 }];
  state.pendingSeq = 2;
  const kept = prunePending(state, T0 + 60 * 1000, 30);
  assert.equal(kept.ticket?.callId, 'proactive-2026-11-08-1');
  assert.equal(kept.droppedTicket, 0);
  assert.equal(kept.droppedSay, 0);

  const gone = prunePending(state, T0 + 31 * 60 * 1000, 30);
  assert.equal(gone.ticket, null);
  assert.equal(gone.droppedTicket, 1);
  assert.equal(gone.droppedSay, 1, '话那条也一起过期了');
  assert.equal(state.pendingSayQueue.length + state.pendingTicketQueue.length, 0);
});

test('没写 at 的 pending 当过期，TTL 写 0 表示不过期', () => {
  assert.equal(isExpired({ text: 'x' }, T0, 30 * 60 * 1000), true);
  assert.equal(isExpired({ text: 'x', at: T0 }, T0 + 10 * 60 * 1000, 0), false);
  assert.equal(isExpired(null, T0, 30 * 60 * 1000), true);
});

test('连续失败 3 拍推后 60 分钟，成功清零', () => {
  const state = defaultState();
  recordFailure(state, T0, { maxFailStreak: 3, backoffMinutes: 60 });
  assert.equal(state.failStreak, 1);
  assert.equal(state.retryAfterAt, 0, '第一拍还不推');

  recordFailure(state, T0 + 1000, { maxFailStreak: 3, backoffMinutes: 60 });
  assert.equal(state.failStreak, 2);
  assert.equal(state.retryAfterAt, 0);

  recordFailure(state, T0 + 2000, { maxFailStreak: 3, backoffMinutes: 60 });
  assert.equal(state.failStreak, 3);
  assert.equal(state.retryAfterAt, T0 + 2000 + 60 * 60 * 1000, '第三拍推后 60 分钟');

  recordFailure(state, T0 + 3000, { maxFailStreak: 3, backoffMinutes: 60 });
  assert.equal(state.failStreak, 4);
  assert.equal(state.retryAfterAt, T0 + 3000 + 60 * 60 * 1000, '继续往后推');

  recordSuccess(state);
  assert.equal(state.failStreak, 0);
  assert.equal(state.retryAfterAt, 0);
});

test('状态读写：写坏了给默认值，写下去能读回来', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ego-state-'));
  const file = path.join(dir, 'nested', 'ego.state.json');
  const missing = readState(file);
  assert.equal(missing.nextRunAt, 0);
  assert.equal(missing.retryAfterAt, 0);

  const state = defaultState();
  state.targetSession = 'abc';
  state.failStreak = 2;
  state.pendingSayQueue = [{ id: 'p1', text: '你好', at: T0 }];
  state.pendingSeq = 1;
  assert.equal(writeState(file, state), true);
  const back = readState(file);
  assert.equal(back.targetSession, 'abc');
  assert.equal(back.failStreak, 2);
  assert.equal(back.pendingSayQueue[0].text, '你好');
  assert.equal(back.pendingSeq, 1, 'id 序号要跨进程留着，不然会重号');

  fs.writeFileSync(file, '{坏掉的 json', 'utf8');
  assert.equal(readState(file).failStreak, 0, '坏文件不抛，给默认值');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('recentCombos：老 state 没有这一栏也给空数组，坏值不炸，写下去读回来还在', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ego-recent-'));
  const file = path.join(dir, 'state.json');

  // 老 state：根本没有 recentCombos 这个键（版本号不动，靠 defaultState 合并补上）
  const legacy = defaultState();
  delete legacy.recentCombos;
  delete legacy.lastActionCells;
  fs.writeFileSync(file, JSON.stringify(legacy), 'utf8');
  const read = readState(file);
  assert.deepEqual(read.recentCombos, [], '缺一栏就补空数组');
  assert.deepEqual(read.lastActionCells, [], '两段式新加的动作格那一栏也要补空数组');
  assert.equal(read.version, defaultState().version, 'STATE_VERSION 不动');

  // 坏值（字符串）当空数组，不让 stage1 拿它去算
  fs.writeFileSync(file, JSON.stringify({ ...legacy, recentCombos: 'inspect|files' }), 'utf8');
  assert.deepEqual(readState(file).recentCombos, []);

  // 两段式的对：`读|对象→动|对象` 原样往返
  const pair = 'inspect|files→edit-file|files';
  const state = defaultState();
  state.recentCombos = [pair, 'inspect|config→edit-config|config'];
  assert.equal(writeState(file, state), true);
  assert.deepEqual(readState(file).recentCombos, [pair, 'inspect|config→edit-config|config']);

  // 单段读的键是箭尾留空的写法（`inspect|session→`），落盘再读回来还得在
  const singleKey = 'inspect|session→';
  state.recentCombos = [pair, singleKey];
  assert.equal(writeState(file, state), true);
  assert.deepEqual(readState(file).recentCombos, [pair, singleKey], '箭尾留空的单段键往返不掉');

  // 上一版的单格格式（没有 →）读到就丢：单位已经变成对，老键没法对上任何一对
  fs.writeFileSync(file, JSON.stringify({
    ...legacy,
    recentCombos: ['inspect|files', 'edit-file|files', pair],
  }), 'utf8');
  assert.deepEqual(readState(file).recentCombos, [pair], '没有 → 的老键直接丢');

  // 箭尾留空的单段键和不带箭头的上一版单段写法要分开：留前者、丢后者
  fs.writeFileSync(file, JSON.stringify({
    ...legacy,
    recentCombos: ['inspect|session', singleKey, pair],
  }), 'utf8');
  assert.deepEqual(readState(file).recentCombos, [singleKey, pair], '判别只看有没有箭头，箭尾空不空不当老键');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('lastActionCells：动作格连续两拍冷却那一栏，坏的丢掉、没有 → 的也丢掉', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ego-cells-'));
  const file = path.join(dir, 'state.json');
  const base = defaultState();

  fs.writeFileSync(file, JSON.stringify({ ...base, lastActionCells: 'edit-file|files' }), 'utf8');
  assert.deepEqual(readState(file).lastActionCells, [], '坏值当空数组');

  fs.writeFileSync(file, JSON.stringify({ ...base, lastActionCells: [1, null, 'edit-file|files', 'edit-file|config'] }), 'utf8');
  assert.deepEqual(readState(file).lastActionCells, ['edit-file|files', 'edit-file|config'], '只留字符串格子键');

  fs.writeFileSync(file, JSON.stringify({ ...base, lastActionCells: ['delete|files→edit-file|files'] }), 'utf8');
  assert.deepEqual(readState(file).lastActionCells, [], '动作格那一栏记的是单格，带 → 的是对，不要');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('materialCooldowns：老 state 没有这一栏给空账，坏值不炸，写下去读回来还在', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ego-matcool-'));
  const file = path.join(dir, 'state.json');
  try {
    const legacy = defaultState();
    delete legacy.materialCooldowns;
    fs.writeFileSync(file, JSON.stringify(legacy), 'utf8');
    assert.deepEqual(readState(file).materialCooldowns, {}, '缺一栏补空账');

    fs.writeFileSync(file, JSON.stringify({ ...legacy, materialCooldowns: ['坏', '值'] }), 'utf8');
    assert.deepEqual(readState(file).materialCooldowns, {}, '数组/坏值当空账');

    fs.writeFileSync(file, JSON.stringify({ ...legacy, materialCooldowns: { abcd1234: T0, '': T0, x: 'abc' } }), 'utf8');
    assert.deepEqual(readState(file).materialCooldowns, { abcd1234: T0 }, '只留非空 key + 正数毫秒');

    const state = defaultState();
    state.materialCooldowns = { abcd1234: T0 };
    assert.equal(writeState(file, state), true);
    assert.deepEqual(readState(file).materialCooldowns, { abcd1234: T0 }, '往返不掉');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** 把文件 mtime 往前推 1 秒：模拟「另一个进程在上次读盘之后又写过」 */
function bumpMtime(file) {
  const next = new Date(Date.now() + 1000);
  fs.utimesSync(file, next, next);
}

test('两个进程交替写：后写的先合并盘上改动，不互相盖', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ego-store-'));
  const file = path.join(dir, 'state.json');
  try {
    const a = createStateStore(file, { pid: 1001 });
    const b = createStateStore(file, { pid: 1002 });

    a.state.nextRunAt = 111;
    assert.equal(a.save().ok, true);
    assert.equal(a.save().merged, false, '第一次写盘上没有别人的改动');

    bumpMtime(file);
    b.state.failStreak = 7;
    const savedByB = b.save();
    assert.equal(savedByB.ok, true);
    assert.equal(savedByB.merged, true, 'B 的内存基线过期，必须先读盘合并');

    bumpMtime(file);
    a.state.busySkips = 3;
    assert.equal(a.save().ok, true);

    const disk = readState(file);
    assert.equal(disk.nextRunAt, 111, 'A 早先写的字段没被盖');
    assert.equal(disk.failStreak, 7, 'B 写的字段没被 A 的旧内存态盖回默认值');
    assert.equal(disk.busySkips, 3);
    assert.equal(disk.ownerPid, 1001, 'ownerPid 是最後一个写盘的进程');
    assert.equal(disk.version, STATE_VERSION, 'version 跟着写盘走');
    assert.equal(fs.existsSync(`${file}.lock`), false, '锁用完要删掉');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同进程热重载：旧实例的下一拍不会把新实例写下的字段盖掉', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ego-reload-'));
  const file = path.join(dir, 'state.json');
  try {
    const oldInst = createStateStore(file);
    const newInst = createStateStore(file);

    oldInst.state.lastAction = 'ask';
    oldInst.save();
    bumpMtime(file);
    newInst.state.lastReason = '新实例写的理由';
    newInst.state.ticketSeq = 9;
    newInst.save();
    bumpMtime(file);

    oldInst.state.nextRunAt = 222;
    oldInst.save();

    const disk = readState(file);
    assert.equal(disk.nextRunAt, 222, '旧实例自己改的字段照写');
    assert.equal(disk.lastReason, '新实例写的理由', '新实例写的字段没被旧内存态盖回去');
    assert.equal(disk.ticketSeq, 9);
    assert.equal(disk.lastAction, 'ask', '旧实例更早写的字段也还在');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('夜间账本按 key 合并：一边销账、一边新增、一边补票号都不丢', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ego-store-night-'));
  const file = path.join(dir, 'state.json');
  try {
    const a = createStateStore(file, { pid: 1001 });
    const b = createStateStore(file, { pid: 1002 });
    const e1 = { kind: 'do', callId: 'proactive-1', title: '一', at: 1 };
    const e2 = { kind: 'do', callId: 'proactive-2', title: '二', at: 2 };
    const e3 = { kind: 'do', callId: 'proactive-3', title: '三', at: 3 };

    a.state.nightJournal = [e1, e2];
    a.state.nightTickets = [{ callId: 'proactive-1', goal: 'g', brief: 'b', ticketId: '', at: 1 }];
    a.save();
    bumpMtime(file);

    b.state.nightJournal = [e1, e2, e3];
    b.save();
    bumpMtime(file);

    a.state.nightJournal = [e1];
    a.state.nightTickets = [{ callId: 'proactive-1', goal: 'g', brief: 'b', ticketId: 't-abc', at: 1 }];
    a.save();

    const disk = readState(file);
    assert.deepEqual(disk.nightJournal.map((one) => one.callId), ['proactive-1', 'proactive-3'], 'A 销掉的 2 没回来，B 新增的 3 还在');
    assert.equal(disk.nightTickets.length, 1);
    assert.equal(disk.nightTickets[0].ticketId, 't-abc', 'A 补的票号落盘');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('素材冷却账按 key 合并：删掉的删、改过的更新、别进程新增的留着', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ego-store-mat-'));
  const file = path.join(dir, 'state.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ ...defaultState(), materialCooldowns: { a: 1, b: 2 } }), 'utf8');
    const mine = createStateStore(file, { pid: 1001 });
    const other = createStateStore(file, { pid: 1002 });

    other.state.materialCooldowns = { a: 1, b: 2, c: 3 };
    other.save();
    bumpMtime(file);

    mine.state.materialCooldowns = { a: 1, b: 9 };
    mine.save();

    const disk = readState(file);
    assert.deepEqual(disk.materialCooldowns, { a: 1, b: 9, c: 3 }, 'a 不动、b 按内存更新、c 是别进程新加的');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('盘上 state 坏了也能写：按默认值兜底，不崩', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ego-store-bad-'));
  const file = path.join(dir, 'state.json');
  try {
    fs.writeFileSync(file, '{坏掉的 json', 'utf8');
    const store = createStateStore(file, { pid: 1001 });
    store.state.failStreak = 2;
    assert.equal(store.save().ok, true);
    const disk = readState(file);
    assert.equal(disk.failStreak, 2);
    assert.equal(disk.version, STATE_VERSION);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('锁被占着时 save 超时返回 ok:false，不抛也不整文件盖', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ego-store-lock-'));
  const file = path.join(dir, 'state.json');
  try {
    const store = createStateStore(file, { pid: 1001, lockTimeoutMs: 30 });
    fs.writeFileSync(`${file}.lock`, 'held', 'utf8');
    store.state.failStreak = 1;
    const result = store.save();
    assert.equal(result.ok, false);
    assert.match(result.error, /锁等待超时/);
    assert.equal(fs.existsSync(file), false, '拿不到锁就不写');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
