/**
 * 素材冷却窗口可配（proposer.materialCooldownMinutes / proposer.selfCooldownMinutes）。
 *
 * 覆盖四件事：
 *   1. 默认值仍是 12 小时（720 分钟）——不配就跟可配之前逐字一致；
 *   2. 归一：非法 / 负数回落默认、非整数截断、超上限夹边界，每种都只打日志不拒加载；
 *   3. 窗口真的生效：同一个时间点，1 小时窗口放行的素材在 12 小时窗口下仍被剔；
 *   4. 日志统计 summarizeMaterialPool 把两层分开数——线上「素材 12 条（内容冷却 11）」
 *      其实是内容冷却 11 + 自指冷却 1 = 可用 0 条，这个数必须能被单测钉住。
 *
 * lib/config.js 与 lib/index.js 不能直接 import（它们依赖宿主包 @deepseek-ai/schemastery），
 * 所以那两处的接线按源码断言，风格跟 test/ego-tick.test.mjs、test/arbiter.test.mjs 一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  COOLDOWN_MINUTES_MAX,
  MATERIAL_COOLDOWN_MINUTES_DEFAULT,
  MATERIAL_COOLDOWN_MS,
  SELF_COOLDOWN_MINUTES_DEFAULT,
  SELF_OPTIMIZE_COOLDOWN_MS,
  cooldownMsFromMinutes,
  filterMaterialsByCooldown,
  materialCoolingKeys,
  materialKeyOf,
  normalizeCooldownMinutes,
  summarizeMaterialPool,
} from '../lib/proposer.js';
import { PRIMITIVES, buildGrid } from '../lib/grid.js';

const NOW = Date.parse('2026-11-27T15:31:17Z');
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

const ALL_PRIMITIVES = Object.fromEntries(PRIMITIVES.map((p) => [p.key, true]));
const ALL_OBJECTS = Object.fromEntries(
  ['files', 'config', 'service', 'memory', 'ticket', 'session', 'externalDoc', 'externalRepo', 'plan'].map((k) => [k, true]),
);

const STALE = { text: '陈旧的备份、日志、临时文件是不是该清了', motivation: 'hygiene' };
const SELF = { text: '优化 dsh-ego 插件自己：写成 lib/x.js:行号 + 测试文件', motivation: 'self' };
const STATUS = { text: '宿主机器的状态：温度、内存、磁盘、服务、日志里有没有异常', motivation: 'status' };

const gridOf = (extra) => buildGrid({ primitives: ALL_PRIMITIVES, objects: ALL_OBJECTS, now: NOW, ...extra });

test('默认值仍是 12 小时：720 分钟 / 43200000 毫秒，常量与 schema 默认值同源', () => {
  assert.equal(MATERIAL_COOLDOWN_MINUTES_DEFAULT, 720);
  assert.equal(SELF_COOLDOWN_MINUTES_DEFAULT, 720);
  assert.equal(MATERIAL_COOLDOWN_MS, 720 * MINUTE);
  assert.equal(SELF_OPTIMIZE_COOLDOWN_MS, 720 * MINUTE);
  assert.equal(MATERIAL_COOLDOWN_MS, 12 * HOUR, '可配之前就是 12 小时，不配不能变');

  // config.js 的 schema 默认值与 DEFAULTS 都指向同一份分钟常量，别在两处各写一个数字
  const configSource = fs.readFileSync(new URL('../lib/config.js', import.meta.url), 'utf8');
  assert.match(configSource, /materialCooldownMinutes: z\.any\(\)\.default\(MATERIAL_COOLDOWN_MINUTES_DEFAULT\)/);
  assert.match(configSource, /selfCooldownMinutes: z\.any\(\)\.default\(SELF_COOLDOWN_MINUTES_DEFAULT\)/);
  assert.match(configSource, /materialCooldownMinutes: MATERIAL_COOLDOWN_MINUTES_DEFAULT/);
  assert.match(configSource, /selfCooldownMinutes: SELF_COOLDOWN_MINUTES_DEFAULT/);
});

test('归一：不配静默用默认，非法值回落默认并打一行日志', () => {
  const said = [];
  const warn = (line) => said.push(line);

  assert.equal(normalizeCooldownMinutes(undefined, { warn }), MATERIAL_COOLDOWN_MINUTES_DEFAULT);
  assert.equal(normalizeCooldownMinutes(null, { warn }), MATERIAL_COOLDOWN_MINUTES_DEFAULT);
  assert.equal(normalizeCooldownMinutes('', { warn }), MATERIAL_COOLDOWN_MINUTES_DEFAULT);
  assert.deepEqual(said, [], '没配不算错，别刷日志');

  assert.equal(normalizeCooldownMinutes(60, { warn }), 60, '合法值原样用');
  assert.equal(normalizeCooldownMinutes('180', { warn }), 180, '数字字符串也认');
  assert.equal(normalizeCooldownMinutes(0, { warn }), 0, '0 = 关掉这一层，不是回落默认');
  assert.deepEqual(said, [], '合法值也不刷日志');

  assert.equal(normalizeCooldownMinutes('abc', { warn }), MATERIAL_COOLDOWN_MINUTES_DEFAULT);
  assert.equal(normalizeCooldownMinutes(-5, { warn }), MATERIAL_COOLDOWN_MINUTES_DEFAULT);
  assert.equal(normalizeCooldownMinutes(30.7, { warn }), 30, '小数截成整分钟');
  assert.equal(normalizeCooldownMinutes(COOLDOWN_MINUTES_MAX + 1, { warn }), COOLDOWN_MINUTES_MAX, '超上限夹边界');
  assert.equal(said.length, 4, '四种异常各打一行日志');
  assert.ok(said[0].includes('不是数字'), said[0]);
  assert.ok(said[1].includes('负数'), said[1]);
  assert.ok(said[2].includes('不是整数'), said[2]);
  assert.ok(said[3].includes('上限'), said[3]);
});

test('分钟→毫秒：坏值回落给定毫秒，0 是合法窗口', () => {
  assert.equal(cooldownMsFromMinutes(60, MATERIAL_COOLDOWN_MS), HOUR);
  assert.equal(cooldownMsFromMinutes(0, MATERIAL_COOLDOWN_MS), 0);
  assert.equal(cooldownMsFromMinutes('90', MATERIAL_COOLDOWN_MS), 90 * MINUTE);
  assert.equal(cooldownMsFromMinutes('x', MATERIAL_COOLDOWN_MS), MATERIAL_COOLDOWN_MS);
  assert.equal(cooldownMsFromMinutes(-1, MATERIAL_COOLDOWN_MS), MATERIAL_COOLDOWN_MS);
});

test('内容冷却窗口从配置来：1 小时窗口放行的素材，默认 12 小时窗口下仍被剔', () => {
  const usedAt = (msAgo) => ({ [materialKeyOf(STALE.text)]: NOW - msAgo });

  // 30 分钟前提过：默认 12 小时窗口剔，1 小时窗口也剔
  assert.equal(materialCoolingKeys(usedAt(30 * MINUTE), { now: NOW }).has(materialKeyOf(STALE.text)), true);
  assert.equal(
    materialCoolingKeys(usedAt(30 * MINUTE), { now: NOW, cooldownMs: HOUR }).has(materialKeyOf(STALE.text)),
    true,
  );
  // 90 分钟前提过：默认窗口还剔着，1 小时窗口已经放行
  assert.equal(
    materialCoolingKeys(usedAt(90 * MINUTE), { now: NOW }).has(materialKeyOf(STALE.text)),
    true,
    '默认仍是 12 小时',
  );
  assert.equal(
    materialCoolingKeys(usedAt(90 * MINUTE), { now: NOW, cooldownMs: HOUR }).has(materialKeyOf(STALE.text)),
    false,
    '1 小时窗口要放回来',
  );
  // 0 = 关掉内容冷却
  assert.deepEqual(materialCoolingKeys(usedAt(MINUTE), { now: NOW, cooldownMs: 0 }), new Set());
});

test('filterMaterialsByCooldown 两层窗口各走各的配置', () => {
  const key = materialKeyOf(STALE.text);
  const materials = [STALE, STATUS];

  const hotContent = filterMaterialsByCooldown(materials, {
    state: { materialCooldowns: { [key]: NOW - 30 * MINUTE } },
    now: NOW,
    materialCooldownMs: HOUR,
  });
  assert.equal(hotContent.cooled, 1);
  assert.deepEqual(hotContent.materials.map((one) => one.text), [STATUS.text]);

  // 90 分钟前用过：1 小时窗口放回来
  assert.equal(filterMaterialsByCooldown(materials, {
    state: { materialCooldowns: { [key]: NOW - 90 * MINUTE } },
    now: NOW,
    materialCooldownMs: HOUR,
  }).cooled, 0);

  // 自指窗口同理：30 分钟前提过 self 方向，1 小时窗口剔；90 分钟前放回
  const selfAt = (msAgo) => filterMaterialsByCooldown([SELF, STATUS], {
    state: { lastSelfIdeaAt: NOW - msAgo },
    now: NOW,
    cooldownMs: HOUR,
  });
  assert.equal(selfAt(30 * MINUTE).cooled, 1);
  assert.equal(selfAt(90 * MINUTE).cooled, 0);

  // 0 = 关掉自指冷却：刚提过 self 方向也照样进池
  assert.equal(filterMaterialsByCooldown([SELF], {
    state: { lastSelfIdeaAt: NOW - MINUTE },
    now: NOW,
    cooldownMs: 0,
  }).cooled, 0);
});

test('buildGrid 用配置的窗口：self 素材 90 分钟前在 1 小时窗口下恢复，默认窗口仍空', () => {
  const materials = [SELF];
  assert.deepEqual(
    gridOf({ materials, lastSelfIdeaAt: NOW - 90 * MINUTE }),
    [],
    '默认 12 小时：90 分钟前还在冷却，没候选',
  );
  assert.ok(
    gridOf({ materials, lastSelfIdeaAt: NOW - 90 * MINUTE, selfCooldownMs: HOUR }).length > 0,
    '1 小时窗口：该放回来了',
  );

  const staleKey = materialKeyOf(STALE.text);
  assert.deepEqual(
    gridOf({ materials: [STALE], materialCooldowns: { [staleKey]: NOW - 90 * MINUTE } }),
    [],
    '默认 12 小时：内容冷却照旧',
  );
  assert.ok(
    gridOf({ materials: [STALE], materialCooldowns: { [staleKey]: NOW - 90 * MINUTE }, materialCooldownMs: HOUR }).length > 0,
    '1 小时窗口：内容冷却到期',
  );
});

test('summarizeMaterialPool：两层分开数，复现线上「12 条里可用 0 条」', () => {
  const total = summarizeMaterialPool([STALE, SELF, STATUS], { now: NOW });
  assert.deepEqual(total, { total: 3, contentCooled: 0, selfCooled: 0, available: 3 }, '没冷却时全可用');

  const oneContent = summarizeMaterialPool([STALE, SELF, STATUS], {
    state: { materialCooldowns: { [materialKeyOf(STALE.text)]: NOW - 30 * MINUTE } },
    now: NOW,
    materialCooldownMs: HOUR,
  });
  assert.deepEqual(oneContent, { total: 3, contentCooled: 1, selfCooled: 0, available: 2 });

  const oneSelf = summarizeMaterialPool([STALE, SELF, STATUS], {
    state: { lastSelfIdeaAt: NOW - 30 * MINUTE },
    now: NOW,
    cooldownMs: HOUR,
  });
  assert.deepEqual(oneSelf, { total: 3, contentCooled: 0, selfCooled: 1, available: 2 });

  /*
   * 2026-11-27 22:04 那一拍的真实形状：12 条素材里 11 条内容冷却、剩下那条是 self，
   * 而 lastSelfIdeaAt 还在 12 小时窗口里 → 可用 0 条。旧日志只打「内容冷却 11」，
   * 看着像还剩 1 条能试；新日志必须同时给出自指冷却与可用条数。
   */
  const twelve = Array.from({ length: 12 }, (_, i) => ({ text: `方向 ${i}：示例素材`, motivation: i === 11 ? 'self' : 'hygiene' }));
  // 内容冷却窗口取 1 小时：11 条都在 30 分钟前用过 → 全在窗口里
  const cooled = Object.fromEntries(twelve.slice(0, 11).map((item) => [materialKeyOf(item.text), NOW - 30 * MINUTE]));
  const live = summarizeMaterialPool(twelve, {
    state: { materialCooldowns: cooled, lastSelfIdeaAt: NOW - 3 * HOUR },
    now: NOW,
    cooldownMs: 12 * HOUR,
    materialCooldownMs: HOUR,
  });
  assert.deepEqual(live, { total: 12, contentCooled: 11, selfCooled: 1, available: 0 }, '内容冷却 11 + 自指冷却 1 = 可用 0');
  // 同一条素材若两层都命中，两个计数都算它，但可用条数只扣一次
  const both = summarizeMaterialPool([SELF], {
    state: { lastSelfIdeaAt: NOW - 30 * MINUTE, materialCooldowns: { [materialKeyOf(SELF.text)]: NOW - 30 * MINUTE } },
    now: NOW,
    cooldownMs: HOUR,
    materialCooldownMs: HOUR,
  });
  assert.deepEqual(both, { total: 1, contentCooled: 1, selfCooled: 1, available: 0 });
});

test('接线：apply 归一两个窗口并按固定文案打日志，引擎把窗口传给 grid', () => {
  const indexSource = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(indexSource, /cfg\.proposer\.materialCooldownMinutes = normalizeCooldownMinutes\(/);
  assert.match(indexSource, /cfg\.proposer\.selfCooldownMinutes = normalizeCooldownMinutes\(/);
  // 固定可 grep 的生效值文案（AGENTS.md 第 10 条）
  assert.match(indexSource, /素材冷却：内容 \$\{cfg\.proposer\.materialCooldownMinutes\} 分钟/);

  const engineSource = fs.readFileSync(new URL('../lib/engines/proposer.js', import.meta.url), 'utf8');
  assert.match(engineSource, /materialCooldownMs,\n      selfCooldownMs,/, '两个窗口都要传进 buildGrid');
  assert.match(engineSource, /｜可用 \$\{materialPool\.available\}\/\$\{materialPool\.total\}/, 'stage1_combos 要打可用条数');
  assert.match(engineSource, /summarizeMaterialPool\(section\.materials/, '统计走同一份判据');
});
