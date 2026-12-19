/**
 * W3：stage2 方案杠杆 lever（harness | weight）的单测。
 *
 * 盯五件事：
 *   1. lever 只认 harness / weight：缺省或空串归 harness，别的值 parseStage2Plan 报 schema；
 *   2. stage2 提示词带 lever 输出字段与规矩；
 *   3. gate GA26：lever=weight 且 continue 时降级，理由「本机无训练通道，只标注」；harness / abort 不判；
 *   4. 规模账按 lever 分账：byScale / lastScale 只记 harness，weight 记到 byLever.weight；
 *   5. rewriteGaFix 给 GA26 一条改回 harness 的修法。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REWRITE_GATE_ACTIONS,
  checkStage2Plan,
  gateHitLines,
} from '../lib/gate.js';
import { buildStage2Prompt, parseStage2Plan, rewriteGaFix } from '../lib/proposer.js';
import {
  DEFAULT_LEVER,
  LEVERS,
  accumulateScale,
  scaleFactorOf,
} from '../lib/change-scale.js';

/* ── 夹具 ─────────────────────────────────────────────────────────── */

const cell = (primitive, objectKind) => ({
  primitive,
  primitiveKey: primitive,
  objectKind,
  objectKey: objectKind,
});

const CANDIDATE = {
  id: 'C01',
  read: cell('inspect', 'files'),
  action: cell('edit-file', 'files'),
  material: '翻仓库找跑不过的测试',
  motivation: 'hygiene',
  defaults: { impact: 'local-write', reversibility: 'auto' },
};

/** stage2 模型回复里那份 JSON（不带 lever，用例按需覆盖） */
const rawPlan = (over = {}) => ({
  pick: 'C01',
  step1: { read: 'lib/gate.js:36-70', verdict: 'continue', abortIf: '没有重复分支就 abort' },
  step2: { change: '删掉 lib/gate.js 里重复的分支', files: ['lib/gate.js'], estLines: 0, undo: 'git checkout -- lib/gate.js' },
  idea: 'lib/gate.js 里有 36 行重复分支，可以直接删掉',
  why: '上个提交复制粘贴留下的，没有别的调用方',
  object: { kind: 'files', value: 'lib/gate.js', anchor: 'lib/gate.js:36' },
  evidence: [{ claim: '重复分支在第 36 行', source: 'read', value: '36', at: '2026-11-10T05:28:00Z' }],
  plan: { steps: ['P1×files', 'P2×files'], files: ['lib/gate.js'], estLines: 0 },
  intent: {
    impact: { paths: ['lib/gate.js'], services: [], remotes: [] },
    reversibility: 'auto',
    dryRun: { ok: true, detail: 'read lib/gate.js' },
    undo: { kind: '', ref: '', howto: 'git checkout -- lib/gate.js' },
  },
  justify: {
    gain: '同一处重复分支从 36 行减到 12 行，判据在 gate.js:36',
    surface: '删掉重复分支后 gate.js 少一层嵌套，改一处不用同步两处',
    fallback: 'git checkout -- lib/gate.js 就能回到改前',
  },
  ...over,
});

const parse = (over = {}) => parseStage2Plan(JSON.stringify(rawPlan(over)), { candidates: [CANDIDATE] });

/** 一份能过其余关的方案（parse 输出的形状）；lever 由用例覆盖 */
const plan = (over = {}) => ({
  ...rawPlan(),
  lever: 'harness',
  ...over,
});

const CHECK_OPTS = { candidates: [CANDIDATE] };
const ga26Of = (verdict) => verdict.downgrade.find((one) => one.ga === 'GA26');

/* ── 1. 常量与 parse ──────────────────────────────────────────────── */

test('lever 常量：只认 harness / weight，默认 harness', () => {
  assert.deepEqual([...LEVERS], ['harness', 'weight']);
  assert.equal(DEFAULT_LEVER, 'harness');
  assert.equal(REWRITE_GATE_ACTIONS.GA26, 'silent');
});

test('parseStage2Plan：缺 lever 归 harness，空串也归 harness', () => {
  const missing = parse();
  assert.equal(missing.ok, true);
  assert.equal(missing.plan.lever, 'harness');
  assert.equal(parse({ lever: '' }).plan.lever, 'harness');
  assert.equal(parse({ lever: '  ' }).plan.lever, 'harness');
});

test('parseStage2Plan：weight / harness 原样收下', () => {
  assert.equal(parse({ lever: 'weight' }).plan.lever, 'weight');
  assert.equal(parse({ lever: 'harness' }).plan.lever, 'harness');
});

test('parseStage2Plan：lever 写了别的值报 schema 失败', () => {
  for (const lever of ['both', 'weights', 'model', 'weight+harness']) {
    const out = parse({ lever });
    assert.equal(out.ok, false, lever);
    assert.equal(out.reason, 'schema', lever);
    assert.match(out.detail, /lever 只认 harness \/ weight/);
  }
  const notString = parse({ lever: 1 });
  assert.equal(notString.ok, false);
  assert.equal(notString.reason, 'schema');
});

/* ── 2. 提示词 ────────────────────────────────────────────────────── */

test('buildStage2Prompt：schema 里带 lever，规矩写清两支', () => {
  const prompt = buildStage2Prompt([CANDIDATE], [], {});
  assert.ok(prompt.includes('"lever":"harness"'));
  assert.match(prompt, /lever 只写 harness 或 weight/);
  assert.match(prompt, /本机没有训练通道，weight 只标注不跑/);
});

/* ── 3. gate GA26 ─────────────────────────────────────────────────── */

test('checkStage2Plan：lever=weight 且 continue → 降级 GA26，理由固定', () => {
  const verdict = checkStage2Plan(plan({ lever: 'weight' }), CHECK_OPTS);
  assert.deepEqual(ga26Of(verdict), {
    ga: 'GA26',
    code: 'GA26',
    originalAction: 'silent',
    why: '本机无训练通道，只标注',
  });
  assert.ok(verdict.hits.includes('GA26'));
  const lines = gateHitLines(verdict).filter((line) => line.startsWith('ga_hit:GA26｜downgrade｜why:本机无训练通道，只标注'));
  assert.equal(lines.length, 1);
});

test('checkStage2Plan：lever=harness 不判 GA26', () => {
  const verdict = checkStage2Plan(plan({ lever: 'harness' }), CHECK_OPTS);
  assert.equal(ga26Of(verdict), undefined);
  assert.equal(verdict.hits.includes('GA26'), false);
  const noLever = plan();
  delete noLever.lever;
  assert.equal(ga26Of(checkStage2Plan(noLever, CHECK_OPTS)), undefined);
});

test('checkStage2Plan：verdict=abort 时 lever=weight 也不判 GA26', () => {
  const verdict = checkStage2Plan(plan({
    lever: 'weight',
    step1: { read: 'lib/gate.js:36-70', verdict: 'abort', abortIf: '没有重复分支就 abort' },
    step2: null,
  }), CHECK_OPTS);
  assert.equal(ga26Of(verdict), undefined);
});

/* ── 4. 分账 ──────────────────────────────────────────────────────── */

const scaleRec = ({ ts = 1000, lever, plan: body }) => ({
  ts,
  comboKey: 'inspect|files→edit-file|files',
  plan: { lever, ...body },
});

test('accumulateScale：byScale / lastScale 只记 harness，weight 另记 byLever.weight', () => {
  const table = new Map();
  const small = { plan: { steps: ['P1×files', 'P2×files'], files: ['/a'] }, step2: { files: ['/a'] } };
  const large = { plan: { steps: ['P1×files', 'P6×files'], files: ['/a'] }, step2: { files: ['/a'] } };
  accumulateScale(table, scaleRec({ ts: 1000, lever: 'harness', plan: small }), 'same');
  accumulateScale(table, scaleRec({ ts: 2000, lever: 'weight', plan: large }), 'worse');

  const entry = table.get('inspect|files→edit-file|files');
  assert.equal(entry.lastScale, 'small', 'weight 的大改不覆盖 harness 的 lastScale');
  assert.equal(entry.byScale.large.total, 0, 'weight 的账不进 byScale');
  assert.equal(entry.byScale.small.total, 1);
  assert.equal(entry.byLever.weight.large.total, 1);
  assert.equal(entry.byLever.weight.large.worse, 1);
  assert.equal(entry.byLever.harness.small.total, 1);
  assert.equal(entry.byLever.harness.small.worse, 0);
  assert.equal(scaleFactorOf(entry), 1, 'grid 只看 harness 的账');
});

/* ── 5. GA26 修法 ─────────────────────────────────────────────────── */

test('rewriteGaFix：GA26 给出改回 harness 的修法', () => {
  const fix = rewriteGaFix('GA26', '');
  assert.ok(fix.length > 0);
  assert.match(fix, /harness/);
});
