/**
 * GA17：代码只报「素材有没有文件锚点、方案第一步落在哪」，对不对交给 arbiter。
 *
 * 以前这里猜过两轮（eae50de）：先把「单字母 + 扩展名」当占位符剔掉，再把路径按分量
 * 尾部对齐硬判同一个文件。两次都是拿正则替模型判断「像不像例子 / 是不是一处」，
 * 于是出现假锚点把合规方案判降级。现在代码只抽字面路径，判断整条交给 arbiter。
 *
 * 盯四件事：
 *   1. 带扩展名的路径按字面抽，不猜占位符；无后缀的目录段路径（.git/refs/…）按形状收：
 *      至少三段、段名全 ASCII、至少一段带字母、不是 URL / ~ 简写；
 *   2. 默认 11 条素材里 9 条是纯方向描述，抽不出锚点 → 报「没有锚点」；
 *   3. 有锚点时把锚点和第一步落点都写进 subject，不再自己判对不上；
 *   4. 父目录不同 / 绝对相对写法不同这两种历史反例，也都只交事实、不硬判。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStage2Plan, materialFilePaths } from '../lib/gate.js';

/** 插件仓根（测试跑起来时的 cwd 不一定在这儿，无后缀相对路径按它解析）。 */
const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/* ── 夹具 ─────────────────────────────────────────────────────────── */

const cell = (primitive, objectKind) => ({
  primitive,
  primitiveKey: primitive,
  objectKind,
  objectKey: objectKind,
});

const candidate = (material) => ({
  id: 'C01',
  read: cell('inspect', 'files'),
  action: cell('edit-file', 'files'),
  material,
  motivation: 'self',
  note: '读 读 × 文件 → 动 改文件 × 文件｜有副作用 auto',
  defaults: { impact: 'local-write', reversibility: 'auto' },
});

const plan = (over = {}) => ({
  pick: 'C01',
  step1: { read: 'lib/gate.js:801', verdict: 'continue', abortIf: '那一行已经不是死代码就 abort' },
  step2: { change: '删掉 lib/gate.js 里那行死分支', files: ['lib/gate.js'], estLines: 3, undo: 'git checkout -- lib/gate.js' },
  idea: 'lib/gate.js 第 801 行有一条死分支，可以删掉',
  why: '没有别的调用方，测试能覆盖',
  object: { kind: 'files', value: 'lib/gate.js', anchor: 'lib/gate.js:801' },
  evidence: [{ claim: '死分支在第 801 行', source: 'read', value: '801', at: '2026-11-11T10:00:00Z' }],
  plan: { steps: ['P1×files', 'P2×files'], files: ['lib/gate.js'], estLines: 3 },
  intent: {
    impact: { paths: ['lib/gate.js'], services: [], remotes: [] },
    reversibility: 'auto',
    dryRun: { ok: true, detail: 'read lib/gate.js:801' },
    undo: { kind: 'git-checkout', ref: 'lib/gate.js', howto: 'git checkout -- lib/gate.js' },
  },
  ...over,
});

const ga17 = (verdict) => verdict.unsure.find((one) => one.ga === 'GA17');

/* ── 一、只抽字面路径，不猜占位符 ────────────────────────────────── */

test('GA17：带扩展名的路径按字面抽，x.js / x.test.mjs 也不替模型排除', () => {
  assert.deepEqual(
    materialFilePaths('必须写成 lib/x.js:行号，再跑 test/x.test.mjs').sort(),
    ['lib/x.js', 'test/x.test.mjs'],
  );
  assert.deepEqual(materialFilePaths('改成 a.ts 那种写法'), ['a.ts']);
  assert.deepEqual(materialFilePaths('改 lib/gate.js:801'), ['lib/gate.js']);
});

test('GA17：默认 11 条素材里 9 条是方向描述；timer 名单点名两张表，sync 点名本仓 .git 加两个 ref 和 reflog', () => {
  const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  const texts = [...patch.matchAll(/^\s*- text:\s*(.+)$/gm)].map((one) => one[1].trim());
  // 9 条通用方向 + 1 条 solution（取已定方案并落地）+ 1 条 timer 名单核对（点名两张表）
  assert.equal(texts.length, 11, '默认素材池是 11 条');
  const anchored = texts.filter((text) => materialFilePaths(text).length > 0);
  assert.equal(anchored.length, 2, `只有 timer 名单和 sync 两条该有锚点，实际：${anchored.length} 条`);
  assert.ok(anchored.some((text) => /timer-(aliases|groups)\.conf/.test(text)), '一条是 timer 名单那条');
  const sync = texts.find((text) => text.includes('有没有该推的提交'));
  assert.ok(sync, '素材池里要有 sync 那条');
  assert.deepEqual(
    materialFilePaths(sync).sort(),
    [
      '.git/refs/heads/main',
      '.git/refs/remotes/origin/main',
      '.git/logs/refs/heads/main',
      // 素材开头写的是 `~/fatfish/plugins/dsh-ego/.git`；`~` 开头的裸路径不算锚点
      // （looksLikeBarePath :101，与本文件 :163 同一口径），所以只有三个 ref/reflog 锚点。
    ].sort(),
    'sync 那条三个锚点：两个 ref 加 reflog（数领先/落后几条提交靠它），相对本仓根写',
  );
  for (const text of texts.filter((one) => !anchored.includes(one))) {
    assert.deepEqual(materialFilePaths(text), [], `这条素材不该抓出锚点：${text}`);
  }
});

/* ── 二、有锚点也只交事实 ────────────────────────────────────────── */

test('GA17：素材只剩占位符时按「有锚点」报事实，不再拿假文件判降级', () => {
  const fakeOnly = candidate('优化 dsh-ego 插件自己：必须写成 lib/x.js:行号 + 跑 test/x.test.mjs');
  const verdict = checkStage2Plan(plan(), { candidates: [fakeOnly] });
  const note = ga17(verdict);
  assert.ok(note);
  assert.match(note.why, /有文件锚点 lib\/x\.js、test\/x\.test\.mjs/);
  assert.match(note.subject, /step1\.read=lib\/gate\.js:801/);
  assert.equal(verdict.downgrade.some((one) => one.ga === 'GA17'), false, '像不像例子是 arbiter 的判断');
});

test('GA17：素材和第一步都指向 lib/gate.js 时，仍把两处事实交 arbiter', () => {
  const withFile = candidate('优化 dsh-ego 插件自己：lib/gate.js 第 801 行的死分支可以删');
  const verdict = checkStage2Plan(plan(), { candidates: [withFile] });
  const note = ga17(verdict);
  assert.ok(note);
  assert.match(note.why, /lib\/gate\.js/);
  assert.match(note.subject, /step1\.read=lib\/gate\.js:801/);
  assert.equal(verdict.downgrade.some((one) => one.ga === 'GA17'), false);
});

/* ── 三、历史反例：父目录不同 / 绝对相对写法 ────────────────────── */

test('GA17：素材 /opt/other/gate.js、方案 lib/gate.js——两条路径都列出来，不下结论', () => {
  const other = candidate('/opt/other/gate.js 那份实现有问题');
  const verdict = checkStage2Plan(plan(), { candidates: [other] });
  const note = ga17(verdict);
  assert.ok(note);
  assert.match(note.why, /opt\/other\/gate\.js/);
  assert.match(note.subject, /object\.value=lib\/gate\.js/);
  assert.equal(verdict.downgrade.some((one) => one.ga === 'GA17'), false, '父目录不同不再是代码判的死罪');
});

test('GA17：素材绝对、方案相对，原文都写进 subject 让 arbiter 对', () => {
  const abs = candidate('/srv/app/plugins/dsh-ego/lib/gate.js 的十七关注释');
  const verdict = checkStage2Plan(plan(), { candidates: [abs] });
  const note = ga17(verdict);
  assert.ok(note);
  assert.match(note.subject, /srv\/app\/plugins\/dsh-ego\/lib\/gate\.js/);
  assert.match(note.subject, /step1\.read=lib\/gate\.js:801/);
  assert.equal(verdict.downgrade.some((one) => one.ga === 'GA17'), false);
});

/* ── 四、无后缀路径：靠形状收窄，不查盘 ────────────────────────── */

test('GA17：有后缀 / 无后缀 / URL / 纯单词 / 相对路径五类边界', () => {
  // ① 有后缀：老口径，按字面抽，不查盘
  assert.deepEqual(materialFilePaths('改 lib/gate.js:801，再跑 test/x.test.mjs'), ['lib/gate.js', 'test/x.test.mjs']);
  // ② 无后缀：绝对路径，段段像路径就收（.git/refs 下的分支尖端文件）
  const heads = path.join(repoRoot, '.git/refs/heads/main');
  assert.deepEqual(materialFilePaths(`读 ${heads} 比 sha`), [heads.slice(1)]);
  // ③ URL：带 :// 的不算
  assert.deepEqual(materialFilePaths('见 https://example.com/a/b/c 这份说明'), []);
  // ④ 纯单词：没有目录分隔不算
  assert.deepEqual(materialFilePaths('read 和 sync 都只是动作名'), []);
  // ⑤ 相对路径：目录段够三段就收；两段 / 纯数字 / ~ 简写仍不算
  assert.deepEqual(
    materialFilePaths('.git/refs/heads/main 与 refs/remotes/origin/main'),
    ['.git/refs/heads/main', 'refs/remotes/origin/main'],
  );
  assert.deepEqual(materialFilePaths('and/or、9/10、2026/11/28 都不算路径'), []);
  assert.deepEqual(materialFilePaths('去 glob ~/.dsh/backlog 里翻'), []);
});

test('GA17：模板占位截出来的残段（plans/backlog-）不算锚点', () => {
  const text = '写方案文档到 /work/alice/fatfish/plans/backlog-<票号>.md'
    + '（<票号>换成当前票号，例 /work/alice/fatfish/plans/backlog-t-mwxxxxxx-xxxx.md）；只写文档不动手';
  assert.deepEqual(materialFilePaths(text), ['work/alice/fatfish/plans/backlog-t-mwxxxxxx-xxxx.md']);
});

test('GA17：sync 素材的两个 ref 锚点写进 why，不再报「没有可认的文件锚点」', () => {
  const material = candidate(
    `本地仓库和远端是不是同步：读 ${path.join(repoRoot, '.git/refs/heads/main')}`
    + ` 与 ${path.join(repoRoot, '.git/refs/remotes/origin/main')} 比 sha 定方向`,
  );
  const verdict = checkStage2Plan(plan(), { candidates: [material] });
  const note = ga17(verdict);
  assert.ok(note);
  assert.match(note.why, /素材里有文件锚点 .*refs\/heads\/main/);
  assert.match(note.why, /refs\/remotes\/origin\/main/);
  assert.doesNotMatch(note.why, /没有可认的文件锚点/);
});
