/**
 * findAgent 的会话 id 漂移兜底。
 *
 * 背景：qqbot 重启 warmup 会把 c2c 会话 id 从旧的派生值换成 prefs 里新铸的一个，
 * state.targetSession 还停在旧 id，按 id 查就判 missing。兜底的口径是「只认主私聊」：
 * 活表里那条会话的 session key 末段必须是用户私聊 openid（cfg.ownerOpenId），
 * 不再用「唯一 c2c」这种宽条件——sbi-live 之类的插件也挂 c2c 会话时不能串过去。
 *
 * 断言的口径：
 *   · 旧 id 查不到、活表里有主私聊 c2c → 兜底命中，并把新 id 回写 state；
 *   · 只有别人（sbi-live）的 c2c、没有主私聊 → 返回 undefined，不动 state；
 *   · 主私聊和 sbi-live 都在 → 只认主私聊；
 *   · 同一 openid 下两条 c2c（appId 不同）分不清 → 不猜；
 *   · 没配 openid、查得到的旧 id、不是钉住的目标 → 都保持原行为。
 * agents / scopeOf / sessionKeyOf 全是假的，不碰模型、不碰宿主。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoundEngine } from '../lib/engines/round.js';

const OLD = 'session-1bfd40ed-1111-4222-8333-444455556666';
const NEW = 'session-39d11583-3091-40d9-9cb0-c7ba7f13b4dd';
const SBI = 'session-84e46986-ea11-497d-a78d-c1ce46f5e533';
const OWNER = '64532D871A10E466D163FD001524AD83';
const MAIN_KEY = `qqbot:1905918172:c2c:${OWNER}`;
// sbi-live 的私聊会话：同样是 c2c，但 key 的末段不是用户 openid
const SBI_KEY = 'sbi-live:9000:c2c:room-BD816D36C5D621AB29FFB148BC33A175';
// 同一个用户 openid、不同 appId 的 c2c：光看末段分不出哪条是主会话
const OTHER_KEY = `qqbot:1905918173:c2c:${OWNER}`;

function makeRig({
  agents = {},
  list = [],
  c2c = [NEW],
  keys = { [NEW]: MAIN_KEY },
  target = OLD,
  pinned = '',
  owner = OWNER,
} = {}) {
  const logs = [];
  const saves = [];
  const calls = { get: [], list: 0 };
  const state = { targetSession: target };
  const scopes = new Map(c2c.map((id) => [id, 'c2c']));
  const ctx = {
    agents: {
      get(id) {
        calls.get.push(id);
        return agents[id];
      },
      list() {
        calls.list += 1;
        return list;
      },
    },
  };
  const round = createRoundEngine({
    cfg: { targetSession: pinned, ownerOpenId: owner },
    state,
    save: () => saves.push({ ...state }),
    log: (line) => logs.push(line),
    gate: {},
    ctx,
    proposer: { async propose() {} },
    adjudicator: { getVetoLedger() {} },
    scopeOf: (id) => scopes.get(id),
    sessionKeyOf: (id) => keys[id],
    fmt: (t) => String(t),
    openNightStore: async () => ({ list: () => [], upsert: () => ({}), db: { close() {} } }),
  });
  return { round, state, logs, saves, calls };
}

test('旧 id 查不到、活表里有主私聊 c2c：兜底命中并回写新 id', () => {
  const agent = { id: NEW, status: 'idle' };
  const rig = makeRig({ list: [agent] });

  const found = rig.round.findAgent(OLD);

  assert.equal(found, agent, '返回活表里那条主私聊 agent');
  assert.equal(rig.state.targetSession, NEW, '新 id 回写 state.targetSession');
  assert.equal(rig.saves.length, 1, '回写后落盘一次');
  assert.match(rig.logs.at(-1), /目标会话 id 漂移/, '留一行漂移日志');
});

test('配置里写死的 pinned 旧 id 也走同一条兜底', () => {
  const agent = { id: NEW, status: 'idle' };
  const rig = makeRig({ list: [agent], target: '', pinned: OLD });

  assert.equal(rig.round.findAgent(OLD), agent);
  assert.equal(rig.state.targetSession, NEW);
});

test('活表里只有 sbi-live 的 c2c、没有主私聊：不认 sbi-live', () => {
  const sbi = { id: SBI, status: 'idle' };
  const rig = makeRig({ list: [sbi], c2c: [SBI], keys: { [SBI]: SBI_KEY } });

  assert.equal(rig.round.findAgent(OLD), undefined, 'sbi-live 的 c2c 不能当主会话');
  assert.equal(rig.state.targetSession, OLD, '旧 id 原样留着，下一拍还能再兜');
  assert.equal(rig.saves.length, 0);
});

test('主私聊和 sbi-live 都在：只认主私聊', () => {
  const main = { id: NEW, status: 'idle' };
  const sbi = { id: SBI, status: 'idle' };
  const rig = makeRig({
    list: [sbi, main],
    c2c: [SBI, NEW],
    keys: { [SBI]: SBI_KEY, [NEW]: MAIN_KEY },
  });

  const found = rig.round.findAgent(OLD);

  assert.equal(found, main, '返回主私聊那条，不返回 sbi-live');
  assert.equal(rig.state.targetSession, NEW, '回写的是主私聊的新 id');
  assert.equal(rig.saves.length, 1);
});

test('同一个 openid 下两条 c2c（appId 不同）分不清：不猜', () => {
  const a = { id: NEW, status: 'idle' };
  const b = { id: SBI, status: 'idle' };
  const rig = makeRig({
    list: [a, b],
    c2c: [NEW, SBI],
    keys: { [NEW]: MAIN_KEY, [SBI]: OTHER_KEY },
  });

  assert.equal(rig.round.findAgent(OLD), undefined);
  assert.equal(rig.state.targetSession, OLD);
});

test('没配用户 openid：不拿活表里的 c2c 乱兜', () => {
  const agent = { id: NEW, status: 'idle' };
  const rig = makeRig({ list: [agent], owner: '' });

  assert.equal(rig.round.findAgent(OLD), undefined);
  assert.equal(rig.state.targetSession, OLD);
});

test('活表里也没有私聊会话：仍返回 undefined，不动 state', () => {
  // 列表里只有一个认不出私聊的会话（scopeOf 拿不到 c2c）
  const group = { id: 'session-1800e9e3-2c8e-483b-ac56-91f4edd075a1', status: 'idle' };
  const rig = makeRig({ list: [group], c2c: [], keys: {} });

  assert.equal(rig.round.findAgent(OLD), undefined);
  assert.equal(rig.state.targetSession, OLD, '旧 id 原样留着，下一拍还能再兜');
  assert.equal(rig.saves.length, 0);
});

test('旧 id 直接查得到：原行为不变，不查活表列表', () => {
  const agent = { id: OLD, status: 'idle' };
  const other = { id: NEW, status: 'idle' };
  const rig = makeRig({ agents: { [OLD]: agent }, list: [other] });

  assert.equal(rig.round.findAgent(OLD), agent);
  assert.equal(rig.calls.list, 0, 'get 命中就不该走兜底');
  assert.equal(rig.state.targetSession, OLD);
  assert.equal(rig.saves.length, 0);
});

test('查不到的 id 不是钉住的目标：不拿活表里的 c2c 乱兜', () => {
  const agent = { id: NEW, status: 'idle' };
  const other = 'session-deadbeef-0000-4000-8000-000000000000';
  const rig = makeRig({ list: [agent], target: other });

  assert.equal(rig.round.findAgent(OLD), undefined);
  assert.equal(rig.state.targetSession, other);
});
