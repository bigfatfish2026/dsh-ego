/**
 * 收方案（P10 close-plan）的判据与收尾器单测（lib/plan-status.js）。
 *
 * 盯四件事：
 *   1. 票号只认文件名锚定：正文里顺带提到的已 done 票号不算依据（演练里因此误删过）；
 *   2. 判据三条：文件名有票号 → 该票已完成 → 正文没有下一步；README 永远不收；
 *   3. 收尾顺序：备份副本 → md5 核对（对不上原件不动）→ 备份缺状态行补首行 → 删原件；
 *   4. scan 的原因分布能对上逐份结论。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BACKLOG_DONE_STATUS,
  README_NAME,
  TICKET_DONE_STATE,
  createPlanCloser,
  createPlanLookup,
  dateStampOf,
  hasStatusLine,
  isoStampOf,
  judgePlan,
  md5Of,
  openNextOf,
  planRefsOf,
  planStatusOf,
  plansDonePath,
  withDoneStatus,
} from '../lib/plan-status.js';

const DONE_LOOKUP = {
  ticketState: (id) => (id === 't-aaaa1111-bbbb' ? TICKET_DONE_STATE : ''),
  backlogStatus: (id) => (id === 'bl-aaaa1111-bbbb' ? BACKLOG_DONE_STATUS : ''),
};

const tmpdir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `dsh-ego-plan-${tag}-`));

const writePlan = (dir, name, text) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, text, 'utf8');
  return file;
};

/* ── 纯函数 ───────────────────────────────────────────────────────── */

test('planStatusOf：前 10 行认三种写法，第 11 行起不算', () => {
  assert.deepEqual(planStatusOf('状态：待办（方案已批）'), {
    value: '待办', line: 1, text: '状态：待办（方案已批）',
  });
  assert.equal(planStatusOf('**状态**：已完成').value, '已完成');
  assert.equal(planStatusOf('> 状态: 已完成').value, '已完成');
  assert.equal(planStatusOf('第一行\n\n状态：已实施\n').value, '已实施', '状态行不在第一行也认');
  assert.equal(planStatusOf('状态： 已完成 *（收）*').value, '已完成');
  // 第 11 行（前面正好 10 行）起不算：状态行要写在方案头部
  const late = `${Array.from({ length: 10 }, (_, i) => `第 ${i + 1} 行`).join('\n')}\n状态：已完成`;
  assert.equal(planStatusOf(late), null);
  assert.equal(planStatusOf('没有状态行'), null);
});

test('hasStatusLine：整篇任意一行有状态行就算有（补行判断用）', () => {
  assert.equal(hasStatusLine('状态：待办\n正文'), true);
  assert.equal(hasStatusLine('正文\n\n**状态**：已完成'), true);
  assert.equal(hasStatusLine('只有正文'), false);
});

test('openNextOf：票面那十个关键词逐个认，干净正文返回空串', () => {
  for (const word of ['下一步', '待办：', '未做', '等主人', '待定', '待开关', 'TODO', '[ ]', '未完成', '还剩']) {
    assert.equal(openNextOf(`正文\n${word} 后面的活\n`), word, word);
  }
  assert.equal(openNextOf('全部做完了，票也 done 了。'), '');
  // 状态行里的「待办」不带冒号不算：那是稿子的状态，不是「还有下一步」
  assert.equal(openNextOf('状态：待办（方案已批）'), '');
});

test('planRefsOf：只认文件名锚定的票号；正文里提到的只进 mentioned', () => {
  const refs = planRefsOf('backlog-bl-aaaa1111-bbbb.md', '正文提到 bl-cccc2222-dddd 与 t-eeee3333-ffff，都不算依据');
  assert.deepEqual(refs.backlog, ['bl-aaaa1111-bbbb']);
  assert.deepEqual(refs.tickets, []);
  assert.equal(refs.anchored, true);
  assert.deepEqual(refs.mentioned.backlog, ['bl-cccc2222-dddd']);
  assert.deepEqual(refs.mentioned.tickets, ['t-eeee3333-ffff']);

  // 带后缀的文件名照样认；没有票号的文件名 anchored=false
  assert.deepEqual(planRefsOf('backlog-bl-aaaa1111-bbbb-fix.md').backlog, ['bl-aaaa1111-bbbb']);
  assert.deepEqual(planRefsOf('backlog-t-aaaa1111-bbbb-p2.md').tickets, ['t-aaaa1111-bbbb']);
  const plain = planRefsOf('sqlite-to-pgsql-full-plan.md', '正文提到 bl-aaaa1111-bbbb');
  assert.equal(plain.anchored, false, '文件名没有票号就不锚定，正文提到也不算');
  assert.deepEqual(plain.mentioned.backlog, ['bl-aaaa1111-bbbb']);
});

test('md5Of / 日期戳 / 备份路径 / 补状态行都是确定的', () => {
  assert.equal(md5Of('abc'), '900150983cd24fb0d6963f7d28e17f72');
  const at = new Date(2026, 11, 12, 9, 5, 7);
  assert.equal(dateStampOf(at), '20261212');
  assert.equal(isoStampOf(at), '2026-12-12 09:05:07');
  assert.equal(plansDonePath('/x/plans/backlog-bl-a-b.md', at, '/tmp/done'), '/tmp/done/20261212/backlog-bl-a-b.md');

  const filled = withDoneStatus('# 方案\n正文', at);
  assert.equal(filled.split('\n')[0], '状态：已完成（close-plan 补，2026-12-12 09:05:07）', '缺状态行就补在首行');
  assert.ok(filled.endsWith('# 方案\n正文'), '原件正文一个字节不动，只在最前面加一行');
  assert.equal(withDoneStatus('状态：待办\n正文', at), '状态：待办\n正文', '已有状态行就不再补');
});

/* ── 判据 ────────────────────────────────────────────────────────── */

test('judgePlan：三条判据 + README 与状态行兜底', () => {
  const ok = judgePlan({
    name: 'backlog-bl-aaaa1111-bbbb.md',
    text: '状态：已完成\n全部做完了。',
    lookup: DONE_LOOKUP,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.reasons, []);
  assert.equal(ok.status, '已完成');

  const noRef = judgePlan({ name: 'sqlite-to-pgsql-full-plan.md', text: '正文提到 bl-aaaa1111-bbbb', lookup: DONE_LOOKUP });
  assert.equal(noRef.ok, false);
  assert.equal(noRef.code, 'no-ref');

  const refOpen = judgePlan({ name: 'backlog-bl-cccc2222-dddd.md', text: '状态：待办', lookup: DONE_LOOKUP });
  assert.equal(refOpen.ok, false);
  assert.equal(refOpen.code, 'ref-open');
  assert.match(refOpen.reasons[0], /查不到/);

  const next = judgePlan({ name: 'backlog-bl-aaaa1111-bbbb.md', text: '状态：已完成\n下一步：再跑一轮', lookup: DONE_LOOKUP });
  assert.equal(next.ok, false);
  assert.equal(next.code, 'open-next');
  assert.match(next.reasons.join(''), /下一步/);

  // 缺状态行时用工单库状态代替
  const noStatus = judgePlan({ name: 'backlog-bl-aaaa1111-bbbb.md', text: '没有状态行', lookup: DONE_LOOKUP });
  assert.equal(noStatus.ok, true);
  assert.equal(noStatus.status, BACKLOG_DONE_STATUS, '缺状态行拿 backlog 状态顶上');

  // t-id 走 tickets.db
  const ticketDone = judgePlan({ name: 'backlog-t-aaaa1111-bbbb.md', text: '做完了', lookup: DONE_LOOKUP });
  assert.equal(ticketDone.ok, true);
  assert.equal(ticketDone.refs.tickets[0], 't-aaaa1111-bbbb');
});

test('createPlanLookup：两个库只读查得到，查不到返回空串', () => {
  const dir = tmpdir('db');
  const ticketsDb = path.join(dir, 'tickets.db');
  const backlogDb = path.join(dir, 'backlog.db');
  const t = new DatabaseSync(ticketsDb);
  t.exec('CREATE TABLE tickets (id TEXT PRIMARY KEY, state TEXT)');
  t.prepare('INSERT INTO tickets VALUES (?, ?)').run('t-aaaa1111-bbbb', 'done');
  t.close();
  const b = new DatabaseSync(backlogDb);
  b.exec('CREATE TABLE backlog (id TEXT PRIMARY KEY, status TEXT)');
  b.prepare('INSERT INTO backlog VALUES (?, ?)').run('bl-aaaa1111-bbbb', '已完成');
  b.close();

  const lookup = createPlanLookup({ ticketsDb, backlogDb });
  assert.equal(lookup.ticketState('t-aaaa1111-bbbb'), 'done');
  assert.equal(lookup.ticketState('t-cccc2222-dddd'), '');
  assert.equal(lookup.backlogStatus('bl-aaaa1111-bbbb'), '已完成');
  assert.equal(lookup.backlogStatus('bl-cccc2222-dddd'), '');
  lookup.close();

  // 库不存在：查不到（不建库、不抛）
  const missing = createPlanLookup({ ticketsDb: path.join(dir, 'nope.db'), backlogDb: path.join(dir, 'nope2.db') });
  assert.equal(missing.ticketState('t-aaaa1111-bbbb'), '');
  assert.equal(missing.backlogStatus('bl-aaaa1111-bbbb'), '');
  assert.ok(missing.errors.length >= 1, `读不到要有原因：${missing.errors.join('；')}`);
  missing.close();
});

/* ── 收尾器 ──────────────────────────────────────────────────────── */

function makeCloser(tag = 'close') {
  const root = tmpdir(tag);
  const plansDir = path.join(root, 'plans');
  const doneRoot = path.join(root, 'backups', 'plans-done');
  fs.mkdirSync(plansDir, { recursive: true });
  const closer = createPlanCloser({
    plansDir,
    egoRoot: root,
    doneRoot,
    lookup: DONE_LOOKUP,
    now: () => new Date(2026, 11, 12, 9, 5, 7),
  });
  return { root, plansDir, doneRoot, closer };
}

test('scanPlans：README 排除、无票号不收、可收的逐份列出并给原因分布', () => {
  const { plansDir, closer } = makeCloser('scan');
  writePlan(plansDir, README_NAME, '# plans\n说明');
  writePlan(plansDir, 'backlog-bl-aaaa1111-bbbb.md', '状态：已完成\n做完了');
  writePlan(plansDir, 'backlog-bl-aaaa1111-bbbb-p2.md', '状态：已完成\n做完了');
  writePlan(plansDir, 'backlog-bl-cccc2222-dddd.md', '状态：待办\n下一步：还没做');
  writePlan(plansDir, 'sqlite-to-pgsql-full-plan.md', '正文提到 bl-aaaa1111-bbbb，但自己在用');
  writePlan(plansDir, 'notes.txt', '不是 md');

  const scan = closer.scanPlans();
  assert.equal(scan.total, 5, '只数 .md，README 也进清单');
  assert.equal(scan.closable, 2);
  assert.deepEqual(scan.reasons, { readme: 1, 'ref-open': 1, 'no-ref': 1 });
  const names = scan.items.filter((one) => one.ok).map((one) => one.name);
  assert.deepEqual(names, ['backlog-bl-aaaa1111-bbbb-p2.md', 'backlog-bl-aaaa1111-bbbb.md']);
});

test('closePlan：备份副本 md5 与原件一致 → 补状态行 → 删原件', () => {
  const { plansDir, doneRoot, closer } = makeCloser('ok');
  const text = '# 方案\n正文两行\n';
  const file = writePlan(plansDir, 'backlog-bl-aaaa1111-bbbb.md', text);

  const result = closer.closePlan(file);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.backupPath, path.join(doneRoot, '20261212', 'backlog-bl-aaaa1111-bbbb.md'));
  assert.equal(result.md5Before, md5Of(text));
  assert.equal(fs.existsSync(file), false, '原件删掉');
  const backup = fs.readFileSync(result.backupPath, 'utf8');
  assert.equal(backup.split('\n')[0], '状态：已完成（close-plan 补，2026-12-12 09:05:07）');
  assert.ok(backup.endsWith(text), '补行之后正文不变');
  assert.equal(result.md5After, md5Of(backup));
  assert.notEqual(result.md5After, result.md5Before, '补行后另记 md5（跟原件不再相等）');
  assert.equal(result.statusAdded, true);
});

test('closePlan：已有状态行的备份不补行；md5 对不上就原件不动', () => {
  const { plansDir, closer } = makeCloser('status');
  const text = '**状态**：已完成\n正文';
  const file = writePlan(plansDir, 'backlog-bl-aaaa1111-bbbb.md', text);
  const result = closer.closePlan(file);
  assert.equal(result.ok, true);
  assert.equal(result.statusAdded, false);
  assert.equal(fs.readFileSync(result.backupPath, 'utf8'), text, '已有状态行原样备份');

  const { plansDir: dir2, closer: closer2 } = makeCloser('mismatch');
  const file2 = writePlan(dir2, 'backlog-bl-aaaa1111-bbbb.md', '状态：已完成\n正文');
  const broken = createPlanCloser({
    plansDir: dir2,
    egoRoot: path.dirname(dir2),
    doneRoot: path.join(path.dirname(dir2), 'backups', 'plans-done'),
    lookup: DONE_LOOKUP,
    io: {
      md5File: (target) => (String(target).includes('plans-done') ? 'deadbeef' : md5Of(fs.readFileSync(target))),
    },
  });
  const bad = broken.closePlan(file2);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'backup-mismatch');
  assert.equal(fs.existsSync(file2), true, 'md5 对不上不许删原件');
  assert.equal(fs.existsSync(bad.backupPath), true, '备份副本留着，等于一份草稿');
  // closer2 只用来确认同一份文件在正常实现下能收
  assert.equal(closer2.describe(file2).status, 'ok');
});

test('closePlan：README 不收、没票号不收、plans/ 外的不收、票没做完不收', () => {
  const { root, plansDir, closer } = makeCloser('guard');
  writePlan(plansDir, README_NAME, '说明');
  writePlan(plansDir, 'sqlite-to-pgsql-full-plan.md', '状态：待办');
  writePlan(plansDir, 'backlog-bl-cccc2222-dddd.md', '状态：待办');
  const outside = path.join(root, 'outside.md');
  fs.writeFileSync(outside, '状态：已完成\nbl-aaaa1111-bbbb', 'utf8');

  assert.equal(closer.closePlan(path.join(plansDir, README_NAME)).code, 'readme');
  assert.equal(closer.closePlan(path.join(plansDir, 'sqlite-to-pgsql-full-plan.md')).code, 'no-ref');
  assert.equal(closer.closePlan(path.join(plansDir, 'backlog-bl-cccc2222-dddd.md')).code, 'ref-open');
  assert.equal(closer.closePlan(outside).code, 'outside');
  assert.equal(closer.closePlan(path.join(plansDir, 'nope.md')).code, 'missing');
  assert.equal(fs.existsSync(path.join(plansDir, README_NAME)), true, '被拦下的一份都不删');

  // describe 是 gate GA22 的入参形状：status + reason
  const described = closer.describe('backlog-bl-aaaa1111-bbbb.md');
  assert.equal(described.status, 'missing', '相对路径先按 plans/ 找，找不到就是 missing');
});
