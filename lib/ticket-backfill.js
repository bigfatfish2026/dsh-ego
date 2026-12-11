/**
 * 夜票号回填：开票申请递出去时票还不存在（route.js 的 requestTicket 只回
 * ok/requested/callId），票台上也没有 ego 的 callId，唯一稳定的键是时间。
 *
 * 实测 413-420 八张票的 createdAt 减 ego 入队 at 落在 +1.2 ~ +7.1 分钟，
 * 所以按「入队 at 起 8 分钟」找：窗口内只有一张、且这张票没被别的夜条目占用，
 * 才写回 ticketId；0 张或多张都留空，不猜（多张时只记日志）。
 *
 * 纯匹配（matchNightTickets）与读数分开：单测喂假票数组，不碰 sqlite / 宿主 ctx。
 */
import { probed } from './helpers.js';
import { DEFAULT_TICKETS_DB, TICKETS_SERVICE } from './ticket-gate.js';

/** 入队 at 到票 createdAt 的时间窗：8 分钟是实测值（10 分钟就会撞上别的票）。 */
export const BACKFILL_WINDOW_MS = 8 * 60_000;

/** 毫秒时间戳 → ISO；非法值返回空串。 */
function isoOf(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

/** 把票的 createdAt（ISO 串或毫秒数）归一成毫秒；认不出返回 NaN。 */
function createdAtOf(ticket) {
  if (Number.isFinite(ticket?.createdAt)) return Number(ticket.createdAt);
  return Date.parse(String(ticket?.createdAt ?? ''));
}

/** 一条夜台账的锚点是 createdAt（新条目）或 at（老条目，入队时刻）。 */
function anchorOf(entry) {
  const value = entry?.createdAt ?? entry?.at;
  return Number.isFinite(value) ? Number(value) : Date.parse(String(value ?? ''));
}

/**
 * 在票数组里给空票号的夜条目找唯一一张票。
 *
 * entries: [{ callId, createdAt|at, ticketId }]
 * tickets: [{ id, createdAt }]
 *
 * 规则（顺序固定，结果可复现）：
 *   1. 已经有 ticketId 的条目不动，它占用的票号别人不能再用；
 *   2. 空条目按锚点从早到晚处理，窗口 [锚点, 锚点 + windowMs] 内筛未占用的票；
 *   3. 恰好一张才回填并占住；0 张记 none，多张记 multiple，都留空。
 *
 * 返回 { fills, misses }：fills 按 callId 给票号，misses 带原因和候选票号。
 */
export function matchNightTickets(entries, tickets, { windowMs = BACKFILL_WINDOW_MS } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const pool = (Array.isArray(tickets) ? tickets : [])
    .map((ticket) => ({ id: String(ticket?.id ?? '').trim(), createdAt: createdAtOf(ticket) }))
    .filter((ticket) => ticket.id && Number.isFinite(ticket.createdAt));
  const window = Math.max(0, Number(windowMs) || 0);

  const claimed = new Set(
    list.map((entry) => String(entry?.ticketId ?? '').trim()).filter(Boolean),
  );
  const pending = list
    .map((entry, index) => ({ entry, index, anchor: anchorOf(entry) }))
    .filter(({ entry, anchor }) => !String(entry?.ticketId ?? '').trim() && Number.isFinite(anchor))
    .sort((a, b) => a.anchor - b.anchor || a.index - b.index);

  const fills = [];
  const misses = [];
  for (const { entry, anchor } of pending) {
    const callId = String(entry?.callId ?? '');
    const candidates = pool.filter(
      (ticket) =>
        ticket.createdAt >= anchor
        && ticket.createdAt <= anchor + window
        && !claimed.has(ticket.id),
    );
    if (candidates.length === 1) {
      claimed.add(candidates[0].id);
      fills.push({ callId, ticketId: candidates[0].id, createdAt: isoOf(candidates[0].createdAt) });
    } else {
      misses.push({
        callId,
        anchor: isoOf(anchor),
        reason: candidates.length === 0 ? 'none' : 'multiple',
        candidates: candidates.map((ticket) => ticket.id),
      });
    }
  }
  // 没有锚点的条目也算 miss：没时间就没法按窗口对，记出来别让它静默留着
  for (const entry of list) {
    if (String(entry?.ticketId ?? '').trim()) continue;
    if (Number.isFinite(anchorOf(entry))) continue;
    misses.push({ callId: String(entry?.callId ?? ''), anchor: '', reason: 'no-anchor', candidates: [] });
  }
  return { fills, misses };
}

/** 票读数归一：只留 id / createdAt，别的字段不往下传。 */
function normalizeTickets(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({ id: String(row?.id ?? '').trim(), createdAt: String(row?.createdAt ?? '') }))
    .filter((row) => row.id && row.createdAt);
}

/**
 * 只读 sqlite 读票：`SELECT id, createdAt FROM tickets WHERE createdAt BETWEEN ? AND ?`。
 * readOnly 打开的写法跟 ticket-gate.js 的 scanOpenFromDb 一致（别加 immutable=1）。
 */
export async function readTicketsFromDb(file = DEFAULT_TICKETS_DB, { fromMs, toMs } = {}) {
  let sqlite;
  try {
    sqlite = await import('node:sqlite');
  } catch (error) {
    throw new Error(`node:sqlite 不可用：${String(error?.message ?? error)}`);
  }
  const DatabaseSync = sqlite?.DatabaseSync;
  if (typeof DatabaseSync !== 'function') throw new Error('node:sqlite 没有 DatabaseSync');

  const from = isoOf(Number(fromMs));
  const to = isoOf(Number(toMs));
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = from && to
      ? db.prepare('SELECT id, createdAt FROM tickets WHERE createdAt BETWEEN ? AND ? ORDER BY createdAt').all(from, to)
      : db.prepare('SELECT id, createdAt FROM tickets ORDER BY createdAt').all();
    return normalizeTickets(rows);
  } finally {
    try {
      db?.close?.();
    } catch {
      /* 关库失败不影响读数 */
    }
  }
}

/**
 * 建一个「读票台」函数：`dispatcher/tickets` 服务优先（payload 里有 createdAt），
 * 服务不在或读数失败就退只读 sqlite。两种都读不到就抛错，上层记一行日志、留空。
 *
 * 传 fromMs/toMs 时只读窗口内的票；服务那一路没有服务端过滤，拿回来自己筛。
 */
export function createTicketReader({
  ctx,
  dbPath = DEFAULT_TICKETS_DB,
  readService,
  readDb,
} = {}) {
  const serviceOf = typeof readService === 'function' ? readService : () => probed(ctx, TICKETS_SERVICE);
  const dbOf = typeof readDb === 'function' ? readDb : readTicketsFromDb;

  return async function readTickets({ fromMs, toMs } = {}) {
    const from = Number(fromMs);
    const to = Number(toMs);
    const inRange = (ticket) => {
      const at = createdAtOf(ticket);
      return Number.isFinite(at) && (!Number.isFinite(from) || at >= from) && (!Number.isFinite(to) || at <= to);
    };

    let serviceError = '';
    try {
      const service = serviceOf();
      if (service && typeof service.payload === 'function') {
        const payload = service.payload();
        return normalizeTickets(payload?.tickets).filter(inRange);
      }
      serviceError = `没有 ${TICKETS_SERVICE} 服务`;
    } catch (error) {
      serviceError = `读 ${TICKETS_SERVICE} 服务失败：${String(error?.message ?? error)}`;
    }

    try {
      return normalizeTickets(await dbOf(dbPath, { fromMs: from, toMs: to })).filter(inRange);
    } catch (error) {
      throw new Error(`${serviceError || '服务读不到'}；读库失败：${String(error?.message ?? error)}`);
    }
  };
}
