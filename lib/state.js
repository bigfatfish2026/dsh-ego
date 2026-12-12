/**
 * 状态文件：state 里只放「跨进程还要记住的事」，纯函数部分（TTL、连败推后）单独导出，
 * 好让单测不碰磁盘。
 *
 * 字段：
 *   targetSession   学到的 私聊会话 id（config.targetSession 优先）
 *   nextRunAt       下一拍的时间戳（整点 + 随机延迟）
 *   lastRunAt       上一次真的掷了骰子的时间
 *   lastRollAt      上一次掷骰的时间（含没中）
 *   lastSpokeAt     上次开口（followup）的时间
 *   lastAskAt       上次走 ask 分支的时间
 *   lastReportAt    上次让用户「知道点事」的时间（ask 或 do 成功）
 *   lastAction      最近一次裁决结果 silent|ask|do
 *   lastReason      最近一次裁决理由（截 200 字）
 *   lastTicket      最近开的票号（ego 现在只提申请、不自己开票，这个字段只留给旧状态）
 *   lastSelfIdeaAt  上个「自我优化方向」点子的时间（12 小时冷却的锚点，缺省 0）
 *   materialCooldowns 素材内容级冷却账：`{ 素材 key: 上次用的毫秒时间 }`（12 小时窗口，
 *                    key 由 proposer.js 的 materialKeyOf 按正文算；grid 每拍拿它在 stage1 剔素材）
 *   recentCombos    最近几拍提过的「对」：`读原语|读对象→动作原语|动作对象`；
 *                   单段读写成箭尾留空的 `读原语|读对象→`（统一约定：不带箭头的老单格
 *                   写法会被丢，单段那一格就永远不轮换）。最多 10 条；stage1 命中整对剔掉、
 *                   并按读对象算新鲜度。老的一格格式（不含 `→`）读到直接丢
 *   lastActionCells 上一拍用掉的动作格（`原语|对象`，最多 2 条）：stage1 剔它，动作格不许连续两拍
 *   lastGridSeed    上一拍 stage1 加权抽取用的 seed（整数）：拿它重跑 buildGrid 就能复现抽到哪一格
 *   ticketSeq       开票申请序号（callId 的稳定尾巴）
 *   ticketRequests  [{ callId, goal, brief, at, [ticketId] }]：已经提上去的申请（防同一 callId 重复发，
 *                   最多 TICKET_REQUEST_LIMIT（50）条，超了挤掉最旧的那条）；[ticketId] 由回填票号时写入，
 *                   插件只记账、不读不写
 *   failStreak      连续失败拍数
 *   retryAfterAt    连败推后到什么时候
 *   pendingSayQueue    [{ id, text, at }]：想问用户但目标会话不在活表/正忙（有序队列）
 *   pendingTicketQueue [{ id, goal, brief, intent, callId, reason, at }]：开票申请没发出去（主会话不在活表/正忙）
 *   pendingSeq      队列条目 id 的递增序号
 *   pendingSay / pendingTicket  旧单槽，只留给回滚兼容，新代码不读不写（读到就迁移）
 *   busySkips       票台闸累计轮空次数（票台有未终态票、或查不到票台时跳过的那几拍）
 *   nightReconcileWeek 上次每周夜台账对账报过的 ISO 周键（形如 `2026-W50`）：同一周只报一次
 *   nightDigestKey  上一次早间汇总报过的批次键（夜键+条数+首末 at，见 night.js 的 nightDigestKey）：
 *                   同一夜同一批只报一次，隔夜或批次变了再报。盖戳（journal 的 digestAt）之外的
 *                   第二道闸——save() 会把 state 里的数组整份换成深拷贝，光靠条目戳会漏
 *   announceOwner   上次开机自报成功那次的进程实例指纹（pid:启动秒），用来区分热加载与真重启
 *   ownerPid        最后写盘那个进程的 pid：save 时盘上不是自己就先合并，不整文件盖（见 createStateStore）
 */
import fs from 'node:fs';
import path from 'node:path';
import { migrateLegacyPending, pendingHead, pruneQueue } from './pending-queue.js';
import { normalizeMaterialCooldowns } from './proposer.js';

export const STATE_VERSION = 1;

export function defaultState() {
  return {
    version: STATE_VERSION,
    targetSession: '',
    // 上次「开机自报」成功那次的进程实例指纹（pid:启动秒）：同进程热加载不重发，真重启才重发
    announceOwner: '',
    nextRunAt: 0,
    lastRunAt: 0,
    lastRollAt: 0,
    lastSpokeAt: 0,
    lastAskAt: 0,
    lastReportAt: 0,
    lastAction: '',
    lastReason: '',
    lastTicket: '',
    lastSelfIdeaAt: 0,
    // 素材内容级冷却账（key → 上次用的毫秒时间）：窗口内用过的素材 stage1 不再进池
    materialCooldowns: {},
    // 上一拍用掉的素材：gate 的 GA13 轻校验读它（同一素材不许连续两拍）
    lastMaterial: '',
    recentCombos: [],
    // 上一拍用掉的动作格（`edit-file|files` 这种）：这一拍不许连用同一个动作格
    lastActionCells: [],
    // 上一拍 stage1 加权抽取的 seed：事后复现那一拍抽到哪一格
    lastGridSeed: 0,
    ticketSeq: 0,
    failStreak: 0,
    retryAfterAt: 0,
    pendingSayQueue: [],
    pendingTicketQueue: [],
    // 已经提上去的开票申请：同一 callId 不再发第二遍
    ticketRequests: [],
    pendingSeq: 0,
    // 票台闸轮空次数：跨重启累计，方便事后看它到底白等了多少拍
    busySkips: 0,
    // 每周夜台账对账上次报过的 ISO 周键（`2026-W50`）：同一周只报一次，跨周再报
    nightReconcileWeek: '',
    // 早间汇总上次报过的批次键（夜键+条数+首末 at）：同一夜同一批不重报，隔夜/批次变了再报
    nightDigestKey: '',
    // 旧单槽：只为回滚保留字段形状，新代码一律走上面两个队列
    pendingSay: null,
    pendingTicket: null,
    // 最后写盘那个进程的 pid：多实例/热重载时 save 靠它判断盘是不是自己写的
    ownerPid: 0,
  };
}

export function ensureDir(file) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    /* 建不了就算了，后面写会报错 */
  }
}

/** 读状态；文件不在或坏了都给一份干净的默认值，绝不让插件因为状态坏了不跑 */
export function readState(file) {
  let parsed = {};
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    parsed = {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
  const state = { ...defaultState(), ...parsed };
  for (const field of ['pendingSayQueue', 'pendingTicketQueue', 'ticketRequests', 'recentCombos', 'lastActionCells']) {
    if (!Array.isArray(state[field])) state[field] = [];
  }
  /*
   * 两段式换了记账口径（规则第七节）：老状态里的 `inspect|files` 是「一格」，
   * 新的对必须带 `→`，两者混在一起算新鲜度会把读格算重。老条目直接丢，重来一轮即可——
   * 这一条写在这里而不是 grid，是因为读盘只在 state 这一层，grid 拿到的必须已经是干净口径。
   */
  // 只认字符串：数字/null 一律丢，别让 String() 把 1 变成 '1' 混进键表
  state.recentCombos = state.recentCombos
    .filter((one) => typeof one === 'string')
    .map((one) => one.trim())
    .filter((one) => one.includes('→'));
  state.lastActionCells = state.lastActionCells
    .filter((one) => typeof one === 'string')
    .map((one) => one.trim())
    .filter((one) => one && !one.includes('→'));
  // 素材冷却账：老状态没有这一栏 / 写坏了都当空账，不能崩
  state.materialCooldowns = normalizeMaterialCooldowns(state.materialCooldowns);
  // 老状态文件里的单槽搬进队列：重启不丢还没说出口的那句话
  migrateLegacyPending(state);
  return state;
}

/** 原子写：先写 tmp 再 rename，断电最多丢一拍，不会留下半个 json */
function writeStateFile(file, state) {
  ensureDir(file);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/** 先写 tmp 再 rename：断电最多丢一拍，不会留下半个 json */
export function writeState(file, state) {
  try {
    writeStateFile(file, state);
    return true;
  } catch {
    return false;
  }
}

/** 同步睡几毫秒：save 是同步接口，锁等待不能走 setTimeout */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

/**
 * 同一文件写锁：O_EXCL 建 .lock。
 * 等锁超过 timeoutMs 抛错；锁文件本身超过 staleMs 没动才当持有者崩了删掉重试——
 * stale 阈值必须比等锁超时长，否则等待者会把正在写的那把锁当死锁删掉。
 */
function withStateLock(file, fn, { timeoutMs = 2000, staleMs = Math.max(timeoutMs * 10, 10000) } = {}) {
  const lock = `${file}.lock`;
  ensureDir(file);
  const started = Date.now();
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx'));
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (Date.now() - started >= timeoutMs) {
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) {
            fs.unlinkSync(lock);
            continue;
          }
        } catch {
          continue; // 刚被别的进程释放，重试
        }
        throw new Error(`state 写锁等待超时：${lock}`);
      }
      sleepSync(5);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lock);
    } catch {
      /* 已经释放 */
    }
  }
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 内存态相对基线改了哪些顶层字段（changed）与删掉了哪些键（removed） */
export function stateDiff(base = {}, current = {}) {
  const changed = [];
  const removed = [];
  for (const key of Object.keys(current)) {
    if (!sameJson(base[key], current[key])) changed.push(key);
  }
  for (const key of Object.keys(base)) {
    if (!Object.prototype.hasOwnProperty.call(current, key)) removed.push(key);
  }
  return { changed, removed };
}

/**
 * 夜台账条目的身份键：三方合并按它认同一条，盖「已汇总」戳也按它认。
 * 口径只有这一份（night.js 的 markDigested 直接 import 它），别在别处再写一遍。
 */
export function journalKey(entry) {
  const id = entry?.hash ?? entry?.callId ?? '';
  return `${entry?.kind ?? ''}|${id}|${entry?.at ?? ''}`;
}

function callIdKey(entry) {
  return String(entry?.callId ?? entry?.id ?? '');
}

/**
 * 数组的三方合并：base 是基线、current 是内存态、disk 是盘上最新。
 * 只认 key：基线有、内存没有 = 删；其余以盘上的条目为底，内存改过的按 key 覆盖，
 * 内存新增的追加。别的进程新加的条目、后补的 ticketId 都不会被盖掉。
 */
function mergeKeyedArray(keyOf, base, current, disk) {
  const baseList = Array.isArray(base) ? base : [];
  const curList = Array.isArray(current) ? current : [];
  const diskList = Array.isArray(disk) ? disk : [];
  const baseByKey = new Map(baseList.map((entry) => [keyOf(entry), entry]));
  const curByKey = new Map(curList.map((entry) => [keyOf(entry), entry]));
  const removed = new Set([...baseByKey.keys()].filter((key) => !curByKey.has(key)));
  const out = [];
  const seen = new Set();
  for (const entry of diskList) {
    const key = keyOf(entry);
    if (removed.has(key)) continue;
    const moved = curByKey.get(key);
    out.push(moved !== undefined && !sameJson(moved, baseByKey.get(key)) ? moved : entry);
    seen.add(key);
  }
  for (const entry of curList) {
    const key = keyOf(entry);
    if (seen.has(key)) continue;
    out.push(entry);
    seen.add(key);
  }
  return out;
}

/** 素材冷却账按键合并：删掉的删、改过的按内存值、别的进程新加的留着 */
function mergeCooldowns(base, current, disk) {
  const baseMap = base && typeof base === 'object' ? base : {};
  const curMap = current && typeof current === 'object' ? current : {};
  const out = { ...(disk && typeof disk === 'object' ? disk : {}) };
  for (const key of Object.keys(baseMap)) {
    if (!Object.prototype.hasOwnProperty.call(curMap, key)) delete out[key];
  }
  for (const key of Object.keys(curMap)) {
    if (!sameJson(baseMap[key], curMap[key])) out[key] = curMap[key];
  }
  return out;
}

/** 数组字段按哪个 key 合并；不在这里的数组整体覆盖 */
const KEYED_ARRAYS = {
  nightJournal: journalKey,
  nightTickets: callIdKey,
  ticketRequests: callIdKey,
  pendingSayQueue: callIdKey,
  pendingTicketQueue: callIdKey,
  pendingNightTicketQueue: callIdKey,
};

/**
 * 三方合并：base = 上次读/写盘时的快照，current = 本进程内存态，disk = 盘上最新态。
 * 只把「本进程相对 base 改过 / 删掉的字段」写到 disk 上；数组按 key 合并，
 * 别的进程新增的条目和补的票号不会被内存态盖回去。
 */
export function mergeStateChanges({ base = {}, current = {}, disk = {} } = {}) {
  const merged = { ...(disk && typeof disk === 'object' ? disk : {}) };
  const { changed, removed } = stateDiff(base, current);
  for (const key of removed) delete merged[key];
  for (const key of changed) {
    const keyOf = KEYED_ARRAYS[key];
    if (keyOf) {
      merged[key] = mergeKeyedArray(keyOf, base[key], current[key], merged[key]);
    } else if (key === 'materialCooldowns') {
      merged[key] = mergeCooldowns(base[key], current[key], merged[key]);
    } else {
      merged[key] = current[key];
    }
  }
  return merged;
}

function applyState(target, source) {
  for (const key of Object.keys(target)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) delete target[key];
  }
  Object.assign(target, source);
}

/**
 * state 的读写入口：setup 时 read 一次，之后 save() 都走「锁内 read-modify-write」。
 *
 * 旧 save 是整文件覆盖内存态，多实例 / 热重载时谁最后写谁赢：夜里记的账会被
 * 旧内存态盖回原样。现在每次 save：
 *   1. 进 .lock（跨进程 O_EXCL）；
 *   2. 比盘上 mtime 与内存基线，一致就直写；不一致先读盘；
 *   3. 拿磁盘态做三方合并，只落自己改过的字段（数组按 key 合）；
 *   4. 写 ownerPid / version，更新内存态与基线。
 *
 * pid 可注入，单测用它模拟两个进程。
 */
export function createStateStore(file, { pid = process.pid, lockTimeoutMs = 2000 } = {}) {
  const state = readState(file);
  let base = cloneState(state);
  let baseMtime = mtimeOf(file);
  const ownerPid = Number(pid) || 0;

  function save() {
    try {
      return withStateLock(
        file,
        () => {
          const diskMtime = mtimeOf(file);
          const current = cloneState(state);
          let merged = current;
          let mergedWithDisk = false;
          if (diskMtime > 0 && Math.abs(diskMtime - baseMtime) > 0.001) {
            const disk = readState(file);
            merged = mergeStateChanges({ base, current, disk });
            mergedWithDisk = true;
          }
          merged.ownerPid = ownerPid;
          merged.version = STATE_VERSION;
          writeStateFile(file, merged);
          applyState(state, merged);
          base = cloneState(merged);
          baseMtime = mtimeOf(file);
          return { ok: true, merged: mergedWithDisk, ownerPid };
        },
        { timeoutMs: lockTimeoutMs },
      );
    } catch (error) {
      return { ok: false, merged: false, error: String(error?.message ?? error) };
    }
  }

  return {
    state,
    save,
    get pid() {
      return ownerPid;
    },
    get mtime() {
      return baseMtime;
    },
  };
}

/** pending 条目过没过期（没有 at 的当过期，TTL ≤ 0 当不过期） */
export function isExpired(entry, now, ttlMs) {
  if (!entry) return true;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
  const at = Number(entry.at);
  if (!Number.isFinite(at) || at <= 0) return true;
  return now - at >= ttlMs;
}

/**
 * 看这一拍还能不能用 pending：每类队伍各扫一遍清过期的，队头返回给调用方去重试。
 * 不改 state 以外的副作用——过期条目已经就地摘掉了，落盘由调用方决定。
 * @returns {{say: object|null, ticket: object|null, droppedSay: number, droppedTicket: number}}
 */
export function prunePending(state, now, ttlMinutes = 30) {
  const ttlMs = Number(ttlMinutes) * 60 * 1000;
  const droppedSay = pruneQueue(state, 'say', now, ttlMs, isExpired);
  const droppedTicket = pruneQueue(state, 'ticket', now, ttlMs, isExpired);
  return {
    say: pendingHead(state, 'say'),
    ticket: pendingHead(state, 'ticket'),
    droppedSay,
    droppedTicket,
  };
}

/** 记一次失败：连续 maxFailStreak 拍就推后 backoffMinutes，之后每拍继续往后推 */
export function recordFailure(state, now, { maxFailStreak = 3, backoffMinutes = 60 } = {}) {
  state.failStreak = (Number(state.failStreak) || 0) + 1;
  if (state.failStreak >= maxFailStreak) {
    state.retryAfterAt = now + Number(backoffMinutes) * 60 * 1000;
  }
  return state.failStreak;
}

/** 成功一拍：连败清零，惩罚解除 */
export function recordSuccess(state) {
  state.failStreak = 0;
  state.retryAfterAt = 0;
}
