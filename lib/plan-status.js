/**
 * plans/ 的收尾：判一份方案能不能收、备份、删原件、扫目录上报。
 *
 * 为什么单独一个模块：gate 是纯函数、不 import fs（`test/gate-stage2.test.mjs` 钉着），
 * 「这份方案能不能收」要读盘 + 查两个工单库，只能从 index.js 注入进去。把这份
 * 实现放在这里，index 注入、单测直接调，gate 里只留一句 `deps.isClosablePlan(...)`。
 *
 * 判据（主会话第 3 轮口径，票 t-mxjp7i9v-ogbl）：
 *   ① 票号锚定**文件名**：只认文件名里的 `bl-…` / `t-…`；正文里顺带提到的票号不算依据，
 *      文件名里没有票号的一律不收（留在 plans/ 里等人收）；
 *   ② 该票号已完成：t-id 在 tickets.db `state='done'`，bl-id 在 backlog.db `status='已完成'`；
 *   ③ `openNextOf` 为空：正文里还有「下一步 / 待办：/ 未做 / TODO / [ ] …」就不收。
 * 另加两条硬约束：README.md 永远不收；删除前备份副本的 md5 必须与原件一致。
 *
 * 演练教训（2026-12-12，/tmp/plans-scan-ogbl.mjs）：按「正文里出现的任一票号」判，
 * 99 份里 55 份会被误判可收——`sqlite-to-pgsql-full-plan.md` 正文提到已 done 的票，
 * 但它自己在用的方案（「批 2 代码侧待开关」）。所以票号必须锚定文件名。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

/* ══ 路径与常量 ════════════════════════════════════════════════════ */

/** 工作区根：`DSH_EGO_ROOT` 可覆盖（跟 AGENTS.md 的口径一致） */
export const DEFAULT_EGO_ROOT = process.env.DSH_EGO_ROOT || path.join(os.homedir(), 'fatfish');
/** 方案目录：`DSH_EGO_PLANS_DIR` 可覆盖 */
export const DEFAULT_PLANS_DIR = process.env.DSH_EGO_PLANS_DIR || path.join(DEFAULT_EGO_ROOT, 'plans');
/** 收掉的方案往这儿放：`<YYYYMMDD>/<原文件名>` */
export const DEFAULT_PLANS_DONE_ROOT = path.join(DEFAULT_EGO_ROOT, 'backups', 'plans-done');
export const DEFAULT_TICKETS_DB = process.env.DSH_EGO_TICKETS_DB
  || path.join(os.homedir(), '.dsh', 'dispatcher', 'tickets.db');
export const DEFAULT_BACKLOG_DB = process.env.DSH_EGO_BACKLOG_DB
  || path.join(os.homedir(), '.dsh', 'backlog', 'backlog.db');

/** README.md 永远不收（不是方案） */
export const README_NAME = 'README.md';
/** 工单已完成：tickets.db 的 state 值 */
export const TICKET_DONE_STATE = 'done';
/** 工单池已完成：backlog.db 的 status 值 */
export const BACKLOG_DONE_STATUS = '已完成';
/** 状态行只在前 10 行里认（方案头部的固定位置） */
export const STATUS_SCAN_LINES = 10;
/** 备份副本缺状态行时补的这一行 */
export const DONE_STATUS_LINE = '状态：已完成';

/**
 * 状态行：`状态：待办`、`**状态**：已完成`、`> 状态: xxx` 都认。
 * 值截到空白 / 中文标点 / `*` 为止——`已完成（close-plan 补…）` 取「已完成」。
 */
export const STATUS_LINE_RE = /^[ \t>*]*状态[ \t]*\**[：:][ \t]*\**[^\s（(，,*]+/;

/**
 * 「还有下一步」的关键词。命中任意一个就不收；这是判据 ③，宁可留下等人收。
 * 口径来自票面（主会话第 3 轮）：`下一步|待办[：:]|未做|等主人|待定|待开关|TODO|\[ \]|未完成|还剩`。
 */
export const OPEN_NEXT_RE = /下一步|待办[：:]|未做|等主人|待定|待开关|TODO|\[ \]|未完成|还剩/;

/**
 * 文件名里的票号：`bl-<…>-<4 位>` / `t-<…>-<4 位>`。
 * 前后不许再连着字母数字，免得从更长的串里截半截；`backlog-bl-xxx-yyyy-fix.md`
 * 这种带后缀的文件名照样认（后缀前是 `-`，不粘连）。
 */
export const BL_ID_SCAN = /(?:^|[^a-z0-9])(bl-[a-z0-9]{4,}-[a-z0-9]{4})(?![a-z0-9])/gi;
export const TICKET_ID_SCAN = /(?:^|[^a-z0-9])(t-[a-z0-9]{4,}-[a-z0-9]{4})(?![a-z0-9])/gi;

/* ══ 纯函数：状态行 / 下一步 / 票号 / md5 ══════════════════════════ */

/** 一个 `{value, line}` 的状态行；前 10 行里没有返回 null。 */
export function planStatusOf(text) {
  const lines = String(text ?? '').split('\n').slice(0, STATUS_SCAN_LINES);
  for (let i = 0; i < lines.length; i += 1) {
    const matched = lines[i].match(STATUS_LINE_RE);
    if (!matched) continue;
    const value = matched[0].replace(/^[ \t>*]*状态[ \t]*\**[：:][ \t]*\**/, '').trim();
    return { value, line: i + 1, text: lines[i].trim() };
  }
  return null;
}

/** 整篇里有没有状态行（补行判断用；展示走 planStatusOf 的前 10 行口径）。 */
export function hasStatusLine(text) {
  return String(text ?? '').split('\n').some((line) => /^[ \t>*]*状态[ \t]*\**[：:]/.test(line));
}

/** 正文里第一个「还没做完」的关键词；没有返回空串。 */
export function openNextOf(text) {
  const matched = String(text ?? '').match(OPEN_NEXT_RE);
  return matched ? matched[0] : '';
}

/**
 * md5 十六进制。入参给 Buffer 或字符串（按 utf8）；不给算法选项——
 * 这里只用来核对「备份副本跟原件一模一样」，md5 够用，别换成要依赖的东西。
 */
export function md5Of(input) {
  return crypto.createHash('md5').update(input).digest('hex');
}

/** 从一个字符串里按给定扫描器抽 id（去重、保序）。 */
function idsIn(text, scanner) {
  const source = String(text ?? '');
  const rx = new RegExp(scanner.source, scanner.flags.includes('g') ? scanner.flags : `${scanner.flags}g`);
  const out = [];
  for (const matched of source.matchAll(rx)) {
    const id = String(matched[1] ?? '').trim();
    if (id) out.push(id);
  }
  return [...new Set(out)];
}

/**
 * 文件名锚定的票号。
 * `text` 只用来说明「正文里提过哪些」（`mentioned`），**不参与判定**——
 * 演练里正文票号造成的误判就是这条要挡的。
 *
 * @param {string} name 文件名或路径
 * @param {string} [text] 方案正文（只填 mentioned，不进 anchored）
 * @returns {{tickets: string[], backlog: string[], anchored: boolean,
 *   mentioned: {tickets: string[], backlog: string[]}}}
 */
export function planRefsOf(name, text = '') {
  const base = path.basename(String(name ?? ''));
  const tickets = idsIn(base, TICKET_ID_SCAN);
  const backlog = idsIn(base, BL_ID_SCAN);
  return {
    tickets,
    backlog,
    anchored: tickets.length > 0 || backlog.length > 0,
    mentioned: {
      tickets: idsIn(text, TICKET_ID_SCAN),
      backlog: idsIn(text, BL_ID_SCAN),
    },
  };
}

/** `<YYYYMMDD>`，本机本地时区（这台机器就是北京时间）。 */
export function dateStampOf(now = new Date()) {
  const at = now instanceof Date ? now : new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`;
}

/** `YYYY-MM-DD HH:mm:ss`，本地时区，写进备份副本补的状态行。 */
export function isoStampOf(now = new Date()) {
  const at = now instanceof Date ? now : new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
    + ` ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
}

/** 备份路径：`<doneRoot>/<YYYYMMDD>/<原文件名>`。 */
export function plansDonePath(file, now = new Date(), doneRoot = DEFAULT_PLANS_DONE_ROOT) {
  return path.join(doneRoot, dateStampOf(now), path.basename(String(file ?? '')));
}

/**
 * 给备份副本补状态行：整篇没有状态行才在首行插一条，有就原样返回。
 * 补的是备份副本，不是原件——原件删之前保持一个字节不动（md5 核对的就是它）。
 */
export function withDoneStatus(text, now = new Date()) {
  const source = String(text ?? '');
  if (hasStatusLine(source)) return source;
  return `${DONE_STATUS_LINE}（close-plan 补，${isoStampOf(now)}）\n${source}`;
}

/* ══ 工单库：只读查「这票完成了没有」 ══════════════════════════════ */

/**
 * node:sqlite 的可选加载：宿主没有内置 sqlite 时降级成「查不到」（一律按未完成算，
 * 宁可留着方案也不误删）。动态 import 放在模块顶层，加载一次。
 */
let sqliteModule = null;
try {
  sqliteModule = await import('node:sqlite');
} catch {
  sqliteModule = null;
}

/**
 * 两个工单库的只读查询器。`{ readOnly: true }`、不建库、不 checkpoint（跟
 * lib/backlog-pool.js / lib/ticket-gate.js 一个口径；不加 immutable=1，那会读不到 WAL）。
 *
 * @param {{ticketsDb?: string, backlogDb?: string}} [options]
 * @returns {{ticketState: (id: string) => string, backlogStatus: (id: string) => string,
 *   errors: string[], close: () => void}}
 */
export function createPlanLookup({ ticketsDb = DEFAULT_TICKETS_DB, backlogDb = DEFAULT_BACKLOG_DB } = {}) {
  const DatabaseSync = sqliteModule?.DatabaseSync;
  const errors = [];
  const cache = new Map();
  let ticketStmt = null;
  let backlogStmt = null;
  let ticketsHandle = null;
  let backlogHandle = null;

  const open = (file, label) => {
    if (typeof DatabaseSync !== 'function') {
      errors.push(`${label}:node:sqlite 没有 DatabaseSync`);
      return null;
    }
    try {
      return new DatabaseSync(file, { readOnly: true });
    } catch (error) {
      errors.push(`${label}:${String(error?.message ?? error)}`);
      return null;
    }
  };

  ticketsHandle = open(String(ticketsDb ?? ''), 'tickets');
  backlogHandle = open(String(backlogDb ?? ''), 'backlog');
  try {
    ticketStmt = ticketsHandle ? ticketsHandle.prepare('SELECT state FROM tickets WHERE id = ?') : null;
  } catch (error) {
    errors.push(`tickets:${String(error?.message ?? error)}`);
  }
  try {
    backlogStmt = backlogHandle ? backlogHandle.prepare('SELECT status FROM backlog WHERE id = ?') : null;
  } catch (error) {
    errors.push(`backlog:${String(error?.message ?? error)}`);
  }

  const query = (kind, stmt, id) => {
    const key = `${kind}|${id}`;
    if (cache.has(key)) return cache.get(key);
    let value = '';
    try {
      const row = stmt?.get(String(id ?? ''));
      value = String(row?.state ?? row?.status ?? '').trim();
    } catch (error) {
      errors.push(`${kind}:${String(error?.message ?? error)}`);
      value = '';
    }
    cache.set(key, value);
    return value;
  };

  return {
    ticketState: (id) => query('ticket', ticketStmt, id),
    backlogStatus: (id) => query('backlog', backlogStmt, id),
    errors,
    close: () => {
      for (const handle of [ticketsHandle, backlogHandle]) {
        try {
          handle?.close();
        } catch {
          /* close 失败不影响结果 */
        }
      }
    },
  };
}

/* ══ 判定：一份方案能不能收 ══════════════════════════════════════════ */

/**
 * 判文本层（不读盘）：票号锚定 + 都已完成 + 没有下一步。
 *
 * @param {{name: string, text: string, lookup: ReturnType<typeof createPlanLookup>}} input
 * @returns {{ok: boolean, code: string, reasons: string[],
 *   refs: ReturnType<typeof planRefsOf>, status: string, statusLine: object|null}}
 */
export function judgePlan({ name, text, lookup }) {
  const refs = planRefsOf(name, text);
  const reasons = [];
  let code = '';

  if (!refs.anchored) {
    code = 'no-ref';
    reasons.push('文件名里没有票号（正文里提到的票号不算依据）');
  } else {
    const unfinished = [];
    for (const id of refs.tickets) {
      const state = String(lookup?.ticketState?.(id) ?? '');
      if (state !== TICKET_DONE_STATE) unfinished.push(`${id}（工单 ${state || '查不到'}）`);
    }
    for (const id of refs.backlog) {
      const state = String(lookup?.backlogStatus?.(id) ?? '');
      if (state !== BACKLOG_DONE_STATUS) unfinished.push(`${id}（工单池 ${state || '查不到'}）`);
    }
    if (unfinished.length > 0) {
      code = 'ref-open';
      reasons.push(`引用票号还没完成：${unfinished.join('、')}`);
    }
    const next = openNextOf(text);
    if (next) {
      code = code || 'open-next';
      reasons.push(`正文还有没做完的（命中「${next}」）`);
    }
  }

  const statusLine = planStatusOf(text);
  let status = statusLine?.value ?? '';
  if (!status) {
    // 缺状态行时用工单库状态代替（票面口径），日志里照实说来源
    const blStatus = refs.backlog.map((id) => String(lookup?.backlogStatus?.(id) ?? '')).find(Boolean) ?? '';
    status = blStatus || (refs.tickets.length > 0 ? BACKLOG_DONE_STATUS : '');
  }

  return { ok: reasons.length === 0, code, reasons, refs, status, statusLine };
}

/* ══ 收尾器：定位 / 备份 / 删 / 扫 ═══════════════════════════════════ */

/**
 * 生成一个收尾器。fs 与工单库都可注入：单测给 tmp 目录 + stub lookup，线上给默认实现。
 *
 * @param {{
 *   plansDir?: string,
 *   egoRoot?: string,
 *   doneRoot?: string,
 *   lookup?: ReturnType<typeof createPlanLookup>,
 *   io?: Record<string, Function>,
 *   now?: () => Date,
 * }} [options]
 */
export function createPlanCloser({
  plansDir = DEFAULT_PLANS_DIR,
  egoRoot = DEFAULT_EGO_ROOT,
  doneRoot = DEFAULT_PLANS_DONE_ROOT,
  lookup = createPlanLookup(),
  io = {},
  now = () => new Date(),
} = {}) {
  const plansRoot = path.resolve(String(plansDir));
  const egoRootPath = path.resolve(String(egoRoot));
  const doneRootPath = path.resolve(String(doneRoot));
  const read = io.readFile ?? ((file) => fs.readFileSync(file, 'utf8'));
  const write = io.writeFile ?? ((file, text) => fs.writeFileSync(file, text, 'utf8'));
  const mkdirp = io.mkdirp ?? ((dir) => fs.mkdirSync(dir, { recursive: true }));
  const unlink = io.unlink ?? ((file) => fs.unlinkSync(file));
  const exists = io.exists ?? ((file) => fs.existsSync(file));
  const readdir = io.readdir ?? ((dir) => fs.readdirSync(dir));
  const realpath = io.realpath ?? ((file) => fs.realpathSync(file));
  const md5File = io.md5File ?? ((file) => md5Of(fs.readFileSync(file)));

  /** 相对路径两种基准都试：先 plans/，再工作区根（模型两种写法都有）。 */
  function candidatesOf(file) {
    const raw = String(file ?? '').trim();
    if (!raw) return [];
    if (path.isAbsolute(raw)) return [raw];
    return [path.resolve(plansRoot, raw), path.resolve(egoRootPath, raw)];
  }

  function locate(file) {
    const list = candidatesOf(file);
    return list.find((one) => exists(one)) ?? list[0] ?? '';
  }

  function insidePlans(resolved) {
    const root = (() => {
      try {
        return realpath(plansRoot);
      } catch {
        return plansRoot;
      }
    })();
    const target = String(resolved ?? '');
    return target === root || target.startsWith(`${root}${path.sep}`);
  }

  /**
   * 一份方案的完整判定（读盘那一半）。
   * 返回 `status`：ok / missing / invalid / denied，gate 的 GA22 直接看这个字段。
   */
  function describe(file) {
    const wanted = String(file ?? '').trim();
    const target = locate(wanted);
    if (!target) return { status: 'invalid', code: 'empty', reason: '路径是空的', file: '', refs: null, text: '' };
    if (path.basename(target) === README_NAME) {
      return { status: 'invalid', code: 'readme', reason: 'README.md 永远不收', file: target, refs: null, text: '' };
    }
    if (!exists(target)) {
      return { status: 'missing', code: 'missing', reason: `文件不存在：${target}`, file: target, refs: null, text: '' };
    }
    let real = target;
    try {
      real = realpath(target);
    } catch {
      real = path.resolve(target);
    }
    if (!insidePlans(real)) {
      return { status: 'denied', code: 'outside', reason: `不在 ${plansRoot} 下`, file: real, refs: null, text: '' };
    }
    let text = '';
    try {
      text = read(real);
    } catch (error) {
      return { status: 'invalid', code: 'read-fail', reason: `读不了：${String(error?.message ?? error)}`, file: real, refs: null, text: '' };
    }
    const verdict = judgePlan({ name: path.basename(real), text, lookup });
    return {
      status: verdict.ok ? 'ok' : 'invalid',
      code: verdict.code || 'blocked',
      reason: verdict.reasons.join('；'),
      reasons: verdict.reasons,
      file: real,
      refs: verdict.refs,
      statusText: verdict.status,
      statusLine: verdict.statusLine,
      text,
    };
  }

  /**
   * 收一份：写备份副本 → 核对 md5 → 备份缺状态行就补 → 删原件。
   * md5 核对放在补行之前（核对的是「备份副本与原件一致」，不是补行后的样子）。
   */
  function closePlan(file, opts = {}) {
    const at = opts.now ?? now();
    const verdict = describe(file);
    if (verdict.status !== 'ok') {
      return {
        ok: false,
        code: verdict.code || verdict.status,
        reason: verdict.reason || '还不能收',
        file: verdict.file,
        refs: verdict.refs,
      };
    }
    const backupPath = plansDonePath(verdict.file, at, doneRootPath);
    mkdirp(path.dirname(backupPath));
    write(backupPath, verdict.text);
    const md5Before = md5File(verdict.file);
    const md5Copy = md5File(backupPath);
    if (md5Before !== md5Copy) {
      return {
        ok: false,
        code: 'backup-mismatch',
        reason: `备份副本 md5=${md5Copy} 与原件 md5=${md5Before} 不一致，原件不动`,
        file: verdict.file,
        backupPath,
      };
    }
    const statusAdded = !hasStatusLine(verdict.text);
    if (statusAdded) write(backupPath, withDoneStatus(verdict.text, at));
    const md5Backup = md5File(backupPath);
    unlink(verdict.file);
    return {
      ok: true,
      file: verdict.file,
      backupPath,
      md5Before,
      md5After: md5Backup,
      statusAdded,
      status: verdict.statusText,
      refs: verdict.refs,
    };
  }

  /** 扫一遍 plans/，返回逐份结论 + 原因分布（只读，不删）。 */
  function scanPlans() {
    const names = readdir(plansRoot)
      .filter((name) => String(name).endsWith('.md'))
      .sort();
    const items = names.map((name) => {
      const file = path.join(plansRoot, name);
      try {
        const verdict = describe(file);
        return {
          name,
          file,
          ok: verdict.status === 'ok',
          status: verdict.status,
          code: verdict.code || '',
          reason: verdict.reason || '',
          statusText: verdict.statusText || '',
          refs: verdict.refs,
        };
      } catch (error) {
        return { name, file, ok: false, status: 'error', code: 'read-fail', reason: String(error?.message ?? error), refs: null };
      }
    });
    const reasons = {};
    for (const item of items) {
      if (item.ok) continue;
      const key = item.code || 'other';
      reasons[key] = (reasons[key] ?? 0) + 1;
    }
    return {
      plansDir: plansRoot,
      doneRoot: doneRootPath,
      total: items.length,
      closable: items.filter((one) => one.ok).length,
      reasons,
      items,
    };
  }

  return { plansDir: plansRoot, doneRoot: doneRootPath, describe, closePlan, scanPlans };
}
